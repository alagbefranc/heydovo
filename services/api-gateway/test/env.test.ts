import { env, exports } from "cloudflare:workers";
import { describe, expect, inject, it, vi } from "vitest";

import { errorOf, makeWorld } from "./helpers";
import worker, { gatewayFromEnv } from "../src/index";
import { BINDINGS } from "../src/routes";

/**
 * The environment check (docs/ENV.md rule 8: fail closed) and the wiring from wrangler.jsonc.
 */

const secretish = ["sk", "live", "x9QbT4fL2mZ8rW1v"].join("_");

async function healthWith(overrides: Record<string, unknown>): Promise<Response> {
  const world = await makeWorld({ env: overrides });
  return world.post("/health", undefined, {}, { method: "GET" });
}

describe("a bad environment refuses every request, /health included (generic 503)", () => {
  it.each([
    ["ACCESS_TEAM_DOMAIN", undefined],
    ["ACCESS_TEAM_DOMAIN", "evil.example.com"],
    ["ACCESS_TEAM_DOMAIN", "https://heydovo.cloudflareaccess.com"],
    ["ACCESS_AUD", undefined],
    ["ACCESS_AUD", "not-hex"],
    ["ALLOWED_ORIGINS", undefined],
    ["ALLOWED_ORIGINS", ""],
    ["ALLOWED_ORIGINS", "https://heydovo.test"],
    ["ALLOWED_ORIGINS", "secure_pages=https://heydovo.test/path"],
    ["ALLOWED_ORIGINS", "secure_pages=*"],
    ["ALLOWED_ORIGINS", "secure_pages=heydovo.test"],
    ["ALLOWED_ORIGINS", "website=https://www.heydovo.test"],
    ["ALLOWED_ORIGINS", "__proto__=https://heydovo.test"],
    ["ALLOWED_ORIGINS", "secure_pages=https://a.test,vendor_portal=https://a.test"],
    ["TURNSTILE_SECRET_KEY", undefined],
    ["TURNSTILE_SECRET_KEY", ""],
    ["RATE_LIMIT_STANDARD", undefined],
    ["RATE_LIMIT_STRICT", {}],
    ["RATE_LIMIT_SIGNUP", undefined],
    ["AUTH_SECURITY_SECURE_PAGES", undefined],
    ["WALLET_PAYMENTS_VENDOR_PORTAL", undefined],
    ["ENVIRONMENT", "production"],
  ])("%s = %j", async (name, value) => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const response = await healthWith({ [name]: value });
    expect(response.status).toBe(503);
    const error = await errorOf(response);
    expect(error.code).toBe("UNAVAILABLE");
    expect(error.message).toBe("Service temporarily unavailable");
    const logged = spy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain(name);
  });

  it("http origins only in local development", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const staging = await healthWith({
      ENVIRONMENT: "staging",
      ALLOWED_ORIGINS: "vendor_portal=http://vendors-staging.heydovo.com",
    });
    expect(staging.status).toBe(503);
    expect(spy.mock.calls.map((call) => String(call[0])).join("\n")).toContain("ALLOWED_ORIGINS");
    const local = await healthWith({ ALLOWED_ORIGINS: "vendor_portal=http://localhost:3001" });
    expect(local.status).toBe(200);
  });

  it.each(["staging", "prod"])(
    "refuses Cloudflare's dummy Turnstile secrets in %s, never in a log line",
    async (environment) => {
      const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const dummy = `1x${"0".repeat(31)}AA`;
      const response = await healthWith({
        ENVIRONMENT: environment,
        ALLOWED_ORIGINS: "secure_pages=https://heydovo.com",
        TURNSTILE_SECRET_KEY: dummy,
      });
      expect(response.status).toBe(503);
      const logged = spy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(logged).toContain("TURNSTILE_SECRET_KEY");
      expect(logged).not.toContain(dummy);
    },
  );

  it("allows Cloudflare's dummy Turnstile secrets in local development only", async () => {
    const local = await healthWith({ TURNSTILE_SECRET_KEY: `1x${"0".repeat(31)}AA` });
    expect(local.status).toBe(200);
  });

  it("refuses a placeholder ACCESS_AUD outside local development", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const placeholder = "0".repeat(64);
    const staging = await healthWith({
      ENVIRONMENT: "staging",
      ALLOWED_ORIGINS: "secure_pages=https://heydovo.com",
      ACCESS_AUD: placeholder,
    });
    expect(staging.status).toBe(503);
    expect(spy.mock.calls.map((call) => String(call[0])).join("\n")).toContain("ACCESS_AUD");
    const local = await healthWith({ ACCESS_AUD: placeholder });
    expect(local.status).toBe(200);
  });

  it("never repeats a value in the answer or the log", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const response = await healthWith({ ACCESS_AUD: secretish, TURNSTILE_SECRET_KEY: 7 });
    expect(response.status).toBe(503);
    const body = await response.text();
    expect(body).not.toContain(secretish);
    expect(body).not.toContain("ACCESS_AUD");
    const logged = spy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(logged).toContain("ACCESS_AUD: invalid");
    expect(logged).not.toContain(secretish);
  });
});

describe("anything else that stops the gateway being built", () => {
  it("answers a generic 503 too, as a bad environment does", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const world = await makeWorld();
    // A binding that passes the env check, then breaks when the gateway reads it to build itself.
    const limiter = world.env["RATE_LIMIT_STANDARD"];
    let reads = 0;
    const env = { ...world.env };
    Object.defineProperty(env, "RATE_LIMIT_STANDARD", {
      enumerable: true,
      get() {
        reads += 1;
        if (reads > 1) throw new Error("binding went away");
        return limiter;
      },
    });
    const response = await gatewayFromEnv(env)(new Request("https://api.heydovo.test/health"));
    expect(response.status).toBe(503);
    expect((await errorOf(response)).code).toBe("UNAVAILABLE");
    expect(spy.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      "gateway could not be built",
    );
  });
});

describe("the Worker as wrangler.jsonc configures it", () => {
  it("declares exactly the bindings the route table needs, each on its web entrypoint", () => {
    const declared = inject("wranglerServices")
      .map((binding) => ({ ...binding }))
      .sort((a, b) => a.binding.localeCompare(b.binding));
    expect(declared).toEqual(
      BINDINGS.map((spec) => ({
        binding: spec.name,
        service: spec.worker,
        entrypoint: spec.entrypoint,
      })),
    );
  });

  it("binds the same on staging, to the -staging Workers, minus the targets not there yet", () => {
    // Each comes back once its Worker (and entrypoint) is on staging (CLAUDE.md, "Deploying").
    const NOT_ON_STAGING = new Set([
      "ADMIN_ADMIN_PORTAL",
      "MCP_CONNECTOR_SECURE_PAGES",
      "ORDER_BOOKING_VENDOR_PORTAL",
      "NOTIFICATION_VENDOR_PORTAL",
      "REVIEWS_DISPUTES_VENDOR_PORTAL",
    ]);
    const declared = inject("wranglerStagingServices")
      .map((binding) => ({ ...binding }))
      .sort((a, b) => a.binding.localeCompare(b.binding));
    expect(declared).toEqual(
      BINDINGS.filter((spec) => !NOT_ON_STAGING.has(spec.name)).map((spec) => ({
        binding: spec.name,
        service: `${spec.worker}-staging`,
        entrypoint: spec.entrypoint,
      })),
    );
  });

  it("serves /health with the test config's env", async () => {
    const response = await exports.default.fetch(new Request("https://api.heydovo.test/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ service: "api-gateway", environment: "local" });
  });

  it("fails closed when a service cannot be reached: 503, never a guess", async () => {
    const response = await exports.default.fetch(
      new Request("https://api.heydovo.test/api/order-booking-service/listVendorOrders", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer vendor.payload.signature",
          "cf-connecting-ip": "192.0.2.99",
        },
        body: "{}",
      }),
    );
    expect(response.status).toBe(503);
    expect((await errorOf(response)).code).toBe("UNAVAILABLE");
  });

  it("without its rate limiting bindings refuses to serve (fail closed)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const withoutLimiters = { ...env } as Record<string, unknown>;
    delete withoutLimiters["RATE_LIMIT_STANDARD"];
    delete withoutLimiters["RATE_LIMIT_STRICT"];
    delete withoutLimiters["RATE_LIMIT_SIGNUP"];
    const response = await worker.fetch(
      new Request("https://api.heydovo.test/health"),
      withoutLimiters as unknown as Env,
    );
    expect(response.status).toBe(503);
  });

  it("exposes no RPC entrypoint: the gateway is HTTP only", async () => {
    const module = await import("../src/index");
    expect(Object.keys(module).sort()).toEqual(["default", "gatewayFromEnv"]);
  });
});
