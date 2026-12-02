import { describe, expect, it, vi } from "vitest";

import {
  bodyFor,
  bodyText,
  CLIENT_IP,
  errorOf,
  makeWorld,
  routeOf,
  routesBy,
  SITEVERIFY_URL,
  TURNSTILE_OK,
  TURNSTILE_SECRET,
  TURNSTILE_VENDOR,
  urlOf,
} from "./helpers";
import {
  createTurnstileVerifier,
  siteverifyInit,
  TURNSTILE_DUMMY_HOSTNAME,
} from "../src/turnstile";
import type { World } from "./helpers";

/**
 * Turnstile on every route the contracts mark `turnstile` (docs/SECURITY.md rule 4, D-023):
 * Cloudflare's siteverify, the secret from TURNSTILE_SECRET_KEY, fail closed.
 */

const route = routeOf("auth-security-service.verifyPin");
const siteverifyCalls = (world: World) =>
  world.fetch.mock.calls.filter(([input]) => urlOf(input) === SITEVERIFY_URL);

describe("which routes need Turnstile", () => {
  it("every secure-page route and sign-up, and nothing else", () => {
    for (const candidate of routesBy(() => true)) {
      const expected =
        candidate.web.proof.kind === "link" || candidate.id === "vendor-service.apply";
      expect(candidate.web.turnstile, candidate.id).toBe(expected);
    }
  });

  it("a route without it never calls siteverify", async () => {
    const world = await makeWorld();
    const response = await world.send(routeOf("order-booking-service.listVendorOrders"));
    expect(response.status).toBe(200);
    expect(siteverifyCalls(world)).toHaveLength(0);
  });
});

describe("a route that needs it", () => {
  it("passes with a token siteverify accepts, sending the secret and the client IP", async () => {
    const world = await makeWorld();
    const response = await world.send(route);
    expect(response.status).toBe(200);
    const [call] = siteverifyCalls(world);
    expect(call?.[1]?.method).toBe("POST");
    expect(JSON.parse(bodyText(call?.[1]))).toEqual({
      secret: TURNSTILE_SECRET,
      response: TURNSTILE_OK,
      remoteip: CLIENT_IP,
    });
  });

  it("refuses a token siteverify rejects", async () => {
    const world = await makeWorld();
    const response = await world.send(route, { turnstile: "a-token-siteverify-rejects" });
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("TURNSTILE_FAILED");
    expect(world.calls()).toHaveLength(0);
  });

  it.each([
    ["missing", null],
    ["with a space", "has a space"],
    ["too long", "x".repeat(2049)],
  ])("refuses a token that is %s without calling siteverify", async (_label, token) => {
    const world = await makeWorld();
    const response = await world.send(route, { turnstile: token });
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("TURNSTILE_FAILED");
    expect(siteverifyCalls(world)).toHaveLength(0);
    expect(world.calls()).toHaveLength(0);
  });

  it.each(["down", "http_500", "not_json", "redirect"] as const)(
    "fails closed when siteverify is %s (503, nothing reaches a service)",
    async (mode) => {
      const world = await makeWorld();
      world.siteverify.mode = mode;
      const response = await world.send(route);
      expect(response.status).toBe(503);
      expect((await errorOf(response)).code).toBe("UNAVAILABLE");
      expect(world.calls()).toHaveLength(0);
    },
  );

  it("is checked before the proof, so a bot never reaches auth-security", async () => {
    const world = await makeWorld();
    await world.send(route, { turnstile: "a-token-siteverify-rejects" });
    expect(world.calls().filter((call) => call.method === "resolveLink")).toHaveLength(0);
  });

  it("is not spent on a request whose body is invalid", async () => {
    const world = await makeWorld();
    const response = await world.send(route, { body: { pin: "12" } });
    expect(response.status).toBe(400);
    expect(siteverifyCalls(world)).toHaveLength(0);
  });

  it("sign-up needs it too", async () => {
    const world = await makeWorld();
    const apply = routeOf("vendor-service.apply");
    const headers = await world.credentialsFor(apply, { turnstile: null });
    const response = await world.post(apply, bodyFor(apply), headers);
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("TURNSTILE_FAILED");
  });

  it("sends no remote IP when Cloudflare gave none", async () => {
    const world = await makeWorld();
    const response = await world.send(route, { ip: null });
    expect(response.status).toBe(200);
    const body = JSON.parse(bodyText(siteverifyCalls(world)[0]?.[1])) as object;
    expect(body).not.toHaveProperty("remoteip");
  });

  it("refuses a token solved on a host that is not one of the route's app origins", async () => {
    const world = await makeWorld();
    world.siteverify.hostname = "evil.example";
    const response = await world.send(route);
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("TURNSTILE_FAILED");
    expect(world.calls()).toHaveLength(0);
  });

  it("refuses a token siteverify reports without a hostname", async () => {
    const world = await makeWorld();
    world.siteverify.hostname = null;
    const response = await world.send(route);
    expect(response.status).toBe(403);
    expect(world.calls()).toHaveLength(0);
  });

  it("refuses a token solved on another of our apps (the vendor portal's, on a secure page)", async () => {
    const world = await makeWorld();
    const response = await world.send(route, { turnstile: TURNSTILE_VENDOR });
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("TURNSTILE_FAILED");
    const apply = routeOf("vendor-service.apply");
    const onVendorHost = await world.send(apply);
    expect(onVendorHost.status).toBe(200);
  });

  it("sends the client IP only when Cloudflare's edge vouches for it", async () => {
    const world = await makeWorld();
    const headers = await world.credentialsFor(route);
    // A CF-Connecting-IP header on a request that did not come through the edge.
    const response = await world.post(route, bodyFor(route), headers, { edge: false });
    expect(response.status).toBe(200);
    const body = JSON.parse(bodyText(siteverifyCalls(world)[0]?.[1])) as object;
    expect(body).not.toHaveProperty("remoteip");
  });
});

describe("Cloudflare's dummy secrets: local development only", () => {
  // `1x…AA` built here, so no scanner reads a literal secret.
  const dummySecret = `1x${"0".repeat(31)}AA`;

  it("local: a dummy secret's fixed hostname is accepted", async () => {
    const world = await makeWorld({ env: { TURNSTILE_SECRET_KEY: dummySecret } });
    world.siteverify.hostname = TURNSTILE_DUMMY_HOSTNAME;
    expect((await world.send(route)).status).toBe(200);
  });

  it.each(["staging", "prod"])(
    "%s: a dummy secret is refused at start-up (the gateway does not serve)",
    async (environment) => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const world = await makeWorld({
        env: { ENVIRONMENT: environment, TURNSTILE_SECRET_KEY: dummySecret },
      });
      world.siteverify.hostname = TURNSTILE_DUMMY_HOSTNAME;
      const response = await world.send(route);
      expect(response.status).toBe(503);
      expect(world.calls()).toHaveLength(0);
    },
  );

  it.each(["staging", "prod"] as const)(
    "%s: the verifier itself refuses the dummy hostname, even if the config check were bypassed",
    async (environment) => {
      const world = await makeWorld();
      world.siteverify.hostname = TURNSTILE_DUMMY_HOSTNAME;
      const verify = createTurnstileVerifier({
        secret: dummySecret,
        environment,
        fetch: world.fetch,
      });
      await expect(
        verify(TURNSTILE_OK, undefined, new Set(["heydovo.test"])),
      ).rejects.toMatchObject({ code: "TURNSTILE_FAILED" });
      const local = createTurnstileVerifier({
        secret: dummySecret,
        environment: "local",
        fetch: world.fetch,
      });
      await expect(
        local(TURNSTILE_OK, undefined, new Set(["heydovo.test"])),
      ).resolves.toBeUndefined();
    },
  );

  it("with a real secret, the dummy hostname is refused like any other foreign host", async () => {
    const world = await makeWorld();
    world.siteverify.hostname = TURNSTILE_DUMMY_HOSTNAME;
    const response = await world.send(route);
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("TURNSTILE_FAILED");
  });

  it("with a dummy secret, any other foreign host is still refused", async () => {
    const world = await makeWorld({ env: { TURNSTILE_SECRET_KEY: dummySecret } });
    world.siteverify.hostname = "evil.example";
    expect((await world.send(route)).status).toBe(403);
  });
});

describe("the siteverify request", () => {
  it("is one the Workers runtime accepts (redirect manual, never error)", () => {
    const init = siteverifyInit("secret", "token", "203.0.113.7");
    expect(init.redirect).toBe("manual");
    expect(() => new Request(SITEVERIFY_URL, init)).not.toThrow();
  });
});
