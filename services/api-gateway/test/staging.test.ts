import { describe, expect, it, vi } from "vitest";

import { errorOf, makeWorld, routeOf, routesBy } from "./helpers";
import { STAGING_OPTIONAL } from "../src/config";

/**
 * D-143 item 1: on staging only, the gateway starts without the parts that are not on staging yet
 * (the listed bindings and the Access values); a route that needs one answers UNAVAILABLE, and so
 * does every admin route without Access. Anywhere else everything stays required.
 */

const ABSENT_BINDINGS = [
  "ADMIN_ADMIN_PORTAL",
  "MCP_CONNECTOR_SECURE_PAGES",
  "ORDER_BOOKING_SECURE_PAGES",
  "ORDER_BOOKING_VENDOR_PORTAL",
  "NOTIFICATION_VENDOR_PORTAL",
  "REVIEWS_DISPUTES_VENDOR_PORTAL",
];
const ABSENT = [...ABSENT_BINDINGS, "ACCESS_TEAM_DOMAIN", "ACCESS_AUD"];
const without = (names: readonly string[]) =>
  Object.fromEntries(names.map((name) => [name, undefined]));

/** Nothing was done for the request: no limiter counted, no outbound fetch, no service called. */
function expectUntouched(world: Awaited<ReturnType<typeof makeWorld>>): void {
  expect(world.calls()).toHaveLength(0);
  for (const limiter of Object.values(world.limiters)) expect(limiter.keys).toHaveLength(0);
  expect(world.fetch).not.toHaveBeenCalled();
}

async function healthWith(env: Record<string, unknown>): Promise<number> {
  const world = await makeWorld({ env });
  return (await world.post("/health", undefined, {}, { method: "GET" })).status;
}

describe("staging without the parts that are not there yet (D-143 item 1)", () => {
  it("may leave out exactly the listed names", () => {
    expect([...STAGING_OPTIONAL].sort()).toEqual([...ABSENT].sort());
  });

  it("starts, and routes whose parts are all there are served", async () => {
    const world = await makeWorld({ env: { ENVIRONMENT: "staging", ...without(ABSENT) } });
    expect((await world.post("/health", undefined, {}, { method: "GET" })).status).toBe(200);
    const served = routesBy(
      (route) => route.web.app !== "admin-portal" && !ABSENT_BINDINGS.includes(route.binding),
    );
    expect(served.length).toBeGreaterThan(0);
    const route = routeOf("user-service.recordConsent");
    expect(served).toContain(route);
    const response = await world.send(route);
    expect(response.status).toBe(200);
    expect(world.calls().some((call) => call.binding === "USER_SECURE_PAGES")).toBe(true);
  });

  it.each(ABSENT_BINDINGS)(
    "answers UNAVAILABLE on every route of %s, calling nothing",
    async (name) => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const world = await makeWorld({ env: { ENVIRONMENT: "staging", ...without(ABSENT) } });
      const routes = routesBy((route) => route.binding === name);
      expect(routes.length).toBeGreaterThan(0);
      for (const route of routes) {
        const response = await world.send(route);
        expect(response.status).toBe(503);
        expect((await errorOf(response)).code).toBe("UNAVAILABLE");
      }
      expectUntouched(world);
    },
  );

  it("answers UNAVAILABLE on every admin route without the Access values, calling nothing", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const world = await makeWorld({
      env: { ENVIRONMENT: "staging", ...without(["ACCESS_TEAM_DOMAIN", "ACCESS_AUD"]) },
    });
    const routes = routesBy((route) => route.web.app === "admin-portal");
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      const response = await world.send(route);
      expect(response.status).toBe(503);
      expect((await errorOf(response)).code).toBe("UNAVAILABLE");
    }
    expectUntouched(world);
  });

  it.each(["ACCESS_TEAM_DOMAIN", "ACCESS_AUD"])(
    "refuses to start with only one Access value (%s missing)",
    async (name) => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      expect(await healthWith({ ENVIRONMENT: "staging", [name]: undefined })).toBe(503);
    },
  );

  it.each([
    "AUTH_SECURITY_SECURE_PAGES",
    "AUTH_SECURITY_VENDOR_PORTAL",
    "AUTH_SECURITY_ADMIN_PORTAL",
    "USER_SECURE_PAGES",
    "WALLET_PAYMENTS_SECURE_PAGES",
    "RATE_LIMIT_STRICT",
    "TURNSTILE_SECRET_KEY",
    "ALLOWED_ORIGINS",
  ])("still refuses to start on staging without %s (not listed)", async (name) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(
      await healthWith({ ENVIRONMENT: "staging", ...without(ABSENT), [name]: undefined }),
    ).toBe(503);
  });
});

describe("production and local still require everything", () => {
  it("production starts with everything present (the control)", async () => {
    expect(await healthWith({ ENVIRONMENT: "prod" })).toBe(200);
  });

  it.each(["prod", "local"])(
    "%s refuses to start without both Access values",
    async (environment) => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      expect(
        await healthWith({
          ENVIRONMENT: environment,
          ...without(["ACCESS_TEAM_DOMAIN", "ACCESS_AUD"]),
        }),
      ).toBe(503);
    },
  );

  it.each(["prod", "local"])("%s refuses to start without any listed part", async (environment) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await healthWith({ ENVIRONMENT: environment, ...without(ABSENT) })).toBe(503);
  });

  it.each(ABSENT.flatMap((name) => [["prod", name] as const, ["local", name] as const]))(
    "%s refuses to start without %s",
    async (environment, name) => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      expect(await healthWith({ ENVIRONMENT: environment, [name]: undefined })).toBe(503);
    },
  );
});
