import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import {
  bodyFor,
  errorOf,
  makeWorld,
  routeOf,
  routesBy,
  TURNSTILE_OK,
  TURNSTILE_VENDOR,
  uid,
  VENDOR_A,
  VENDOR_B,
} from "./helpers";
import { gatewayFromEnv } from "../src/index";
import { emailKey } from "../src/ratelimit";

/**
 * Rate limits by the route's class (docs/SYSTEM_DESIGN.md point 4; services/api-gateway/CLAUDE.md):
 * per IP, per verified subject, per route; strict on auth, PIN, OTP and payment routes; signup
 * strict per IP and per email (D-023).
 */

describe("each route's class", () => {
  it("auth-security and wallet writes, and every secure-page route but tracking, are strict", () => {
    for (const route of routesBy(() => true)) {
      const strictService =
        route.def.kind === "write" &&
        (route.service === "auth-security-service" || route.service === "wallet-payments-service");
      if (strictService) expect(route.web.rateLimit, route.id).toBe("strict");
      if (route.web.proof.kind === "link" && route.id !== "order-booking-service.getStatus") {
        expect(route.web.rateLimit, route.id).toBe("strict");
      }
    }
    expect(routeOf("vendor-service.apply").web.rateLimit).toBe("signup");
  });

  it("goes to the limiter binding of that class", async () => {
    const world = await makeWorld();
    await world.send(routeOf("auth-security-service.verifyPin"));
    await world.send(routeOf("order-booking-service.listVendorOrders"));
    await world.send(routeOf("vendor-service.apply"));
    expect(
      world.limiters.strict.keys.some((key) => key.startsWith("auth-security-service.verifyPin|")),
    ).toBe(true);
    expect(
      world.limiters.standard.keys.some((key) =>
        key.startsWith("order-booking-service.listVendorOrders|"),
      ),
    ).toBe(true);
    expect(world.limiters.signup.keys.some((key) => key.startsWith("vendor-service.apply|"))).toBe(
      true,
    );
  });
});

describe("counting per IP and per subject", () => {
  const route = routeOf("auth-security-service.verifyPin");

  it("refuses with 429 and Retry-After once the IP's limit is reached, before any proof check", async () => {
    const world = await makeWorld({ limits: { strict: 3 } });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await world.send(route)).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    const refused = await world.send(route);
    expect(refused.headers.get("retry-after")).toBe("60");
    expect((await errorOf(refused)).code).toBe("RATE_LIMITED");
    // The refused requests never asked auth-security anything.
    expect(world.calls().filter((call) => call.method === "resolveLink")).toHaveLength(3);
  });

  it("counts a user across IPs, and an IP across users", async () => {
    const world = await makeWorld({ limits: { strict: 2 } });
    const token = world.link({ purpose: "pin_approve" });
    const same = (ip: string) =>
      world.post(route, bodyFor(route), {
        "x-link-token": token,
        "x-turnstile-token": TURNSTILE_OK,
        "cf-connecting-ip": ip,
      });
    // One user (the link's), three IPs: the third request hits the user's limit.
    expect((await same("198.51.100.1")).status).toBe(200);
    expect((await same("198.51.100.2")).status).toBe(200);
    expect((await same("198.51.100.3")).status).toBe(429);
    expect(world.limiters.strict.keys).toContain(
      "auth-security-service.verifyPin|sub|user:0193a5b0-7c3e-7d2a-9f41-000000001001",
    );
    expect(world.limiters.strict.keys).toContain("auth-security-service.verifyPin|ip|198.51.100.3");
  });

  it("keeps routes apart: one route's limit does not block another", async () => {
    const world = await makeWorld({ limits: { strict: 1 } });
    expect((await world.send(route)).status).toBe(200);
    expect((await world.send(route)).status).toBe(429);
    expect((await world.send(routeOf("auth-security-service.verifyOtp"))).status).toBe(200);
  });

  it("does not count per IP a request that did not come through Cloudflare's edge", async () => {
    const world = await makeWorld({ limits: { strict: 2 } });
    // An app's server over a service binding: no `cf`, no CF-Connecting-IP. Two different users:
    // neither shares a bucket with the other, and each is still counted per subject.
    const first = world.link({ purpose: "pin_approve", userId: VENDOR_A });
    const second = world.link({ purpose: "pin_approve", userId: VENDOR_B });
    const send = (token: string, headers: Record<string, string> = {}) =>
      world.post(
        route,
        bodyFor(route),
        { "x-link-token": token, "x-turnstile-token": TURNSTILE_OK, ...headers },
        { edge: false },
      );
    expect((await send(first)).status).toBe(200);
    expect((await send(second)).status).toBe(200);
    expect((await send(first)).status).toBe(200);
    expect((await send(first)).status).toBe(429);
    expect((await send(second)).status).toBe(200);
    // A CF-Connecting-IP header without the edge's `cf` is not believed.
    expect((await send(second, { "cf-connecting-ip": "198.51.100.9" })).status).toBe(429);
    expect(world.limiters.strict.keys.filter((key) => key.includes("|ip|"))).toEqual([]);
  });

  it("never counts an edge request without a valid IP in a shared bucket (no per-IP count)", async () => {
    const world = await makeWorld({ limits: { strict: 5 } });
    const response = await world.post(
      route,
      bodyFor(route),
      {
        "x-link-token": world.link(),
        "x-turnstile-token": TURNSTILE_OK,
        "cf-connecting-ip": "nope",
      },
      { edge: true },
    );
    expect(response.status).toBe(200);
    expect(world.limiters.strict.keys.filter((key) => key.includes("|ip|"))).toEqual([]);
  });

  it("counts an IPv6 client as its /64", async () => {
    const world = await makeWorld({ limits: { strict: 2 } });
    let user = 0x9000;
    const send = (ip: string) =>
      world.post(route, bodyFor(route), {
        "x-link-token": world.link({ userId: uid((user += 1)) }),
        "x-turnstile-token": TURNSTILE_OK,
        "cf-connecting-ip": ip,
      });
    expect((await send("2001:db8:abcd:12:1:2:3:4")).status).toBe(200);
    expect((await send("2001:0DB8:abcd:0012:ffff::1")).status).toBe(200);
    expect((await send("2001:db8:abcd:12::99")).status).toBe(429);
    expect((await send("2001:db8:abcd:13::1")).status).toBe(200);
    expect(world.limiters.strict.keys).toContain(
      "auth-security-service.verifyPin|ip|2001:db8:abcd:12::/64",
    );
  });

  it("counts an IPv4-mapped IPv6 client as its IPv4 address", async () => {
    const world = await makeWorld({ limits: { strict: 1 } });
    let user = 0x9100;
    const send = (ip: string) =>
      world.post(route, bodyFor(route), {
        "x-link-token": world.link({ userId: uid((user += 1)) }),
        "x-turnstile-token": TURNSTILE_OK,
        "cf-connecting-ip": ip,
      });
    expect((await send("::ffff:198.51.100.7")).status).toBe(200);
    expect((await send("198.51.100.7")).status).toBe(429);
    expect(world.limiters.strict.keys).toContain("auth-security-service.verifyPin|ip|198.51.100.7");
  });

  it("signs up strictly per IP and per email (D-023)", async () => {
    const world = await makeWorld({ limits: { signup: 1 } });
    const apply = routeOf("vendor-service.apply");
    const send = (email: string, ip: string) =>
      world.post(apply, bodyFor(apply), {
        authorization: `Bearer ${world.applicantJwt({ email })}`,
        "x-turnstile-token": TURNSTILE_VENDOR,
        "cf-connecting-ip": ip,
      });
    expect((await send("Owner@Shop.test", "198.51.100.1")).status).toBe(200);
    // Same email (any case), another IP and another account: refused by the email limit.
    expect((await send("owner@shop.test", "198.51.100.2")).status).toBe(429);
    // Another email from the first IP: refused by the IP limit.
    expect((await send("other@shop.test", "198.51.100.1")).status).toBe(429);
    // The key is a hash of the address, never the address itself.
    const hashed = await emailKey("owner@shop.test");
    expect(world.limiters.signup.keys).toContain(`vendor-service.apply|sub|email:${hashed}`);
    expect(world.limiters.signup.keys.join("\n")).not.toContain("shop.test");
  });

  it("fails closed when the limiter itself fails", async () => {
    const world = await makeWorld();
    world.limiters.strict.fail = true;
    const response = await world.send(route);
    expect(response.status).toBe(503);
    expect(world.calls()).toHaveLength(0);
  });
});

describe("the real Workers rate limiting binding", () => {
  it("refuses once the strict limit (10 a minute in the test config) is reached", async () => {
    // The test config's env, with the miniflare limiters. Without a Turnstile token each request is
    // refused (403) after the per-IP count, until the limiter refuses it first (429). No network.
    const gateway = gatewayFromEnv(env, {
      fetch: () => Promise.reject(new Error("no network in tests")),
    });
    // The limiter counts in fixed 60 s windows aligned to the wall clock (miniflare's
    // RateLimiterObject: epoch = floor(now / period)), so a run that crosses a minute starts
    // counting from zero mid-run and proves nothing either way. Such a run is discarded and run
    // again with a fresh IP. A run takes well under a second; workerd's clock moves only on I/O, so
    // the first reading can be stale and discard a run needlessly, never accept a crossing one.
    const minute = () => Math.floor(Date.now() / 60_000);
    // A fresh IP each run, so a re-run within the limiter's minute starts from zero.
    const firstIp = 1 + Math.floor(Math.random() * 240);
    let statuses: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const ip = `192.0.2.${String(firstIp + attempt)}`;
      const startedIn = minute();
      statuses = [];
      for (let i = 0; i < 12; i++) {
        const response = await gateway(
          new Request("https://api.heydovo.test/api/auth-security-service/verifyPin", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": ip,
            },
            body: JSON.stringify({ pin: "4821" }),
            // As Cloudflare's edge sets it, so the IP is trusted and counted.
            cf: { country: "CA" },
          }),
        );
        statuses.push(response.status);
      }
      if (minute() === startedIn) break;
      statuses = [];
    }
    expect(statuses, "every attempt crossed a minute boundary").not.toHaveLength(0);
    expect(statuses).toEqual([...Array<number>(10).fill(403), 429, 429]);
  });
});
