import { ErrorBody } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { bodyFor, errorOf, makeWorld, ORIGINS, routeOf } from "./helpers";
import { SECURITY_HEADERS } from "../src/lib/http";
import { isUuid } from "../src/lib/ids";

/** The standard error shape, the correlationId, CORS and the security headers. */

const route = routeOf("order-booking-service.listVendorOrders");

function expectSecurityHeaders(response: Response): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(response.headers.get(name), name).toBe(value);
  }
}

describe("the standard error shape", () => {
  it.each([
    ["an unknown path", 404, "NOT_FOUND"],
    ["a wrong method", 405, "METHOD_NOT_ALLOWED"],
    ["an invalid body", 400, "VALIDATION_FAILED"],
    ["no session", 401, "SESSION_INVALID"],
  ] as const)("%s: { error: { code, message, requestId } }", async (label, status, code) => {
    const world = await makeWorld();
    const response =
      label === "an unknown path"
        ? await world.post("/api/nope/nope", {})
        : label === "a wrong method"
          ? await world.post(route, undefined, {}, { method: "GET" })
          : label === "an invalid body"
            ? await world.send(route, { body: { nope: true } })
            : await world.post(route, bodyFor(route), {});
    expect(response.status).toBe(status);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const body: unknown = await response.json();
    expect(ErrorBody.safeParse(body).success).toBe(true);
    const error = (body as ErrorBody).error;
    expect(error.code).toBe(code);
    expect(error.requestId).toBe(response.headers.get("x-correlation-id"));
  });

  it("passes on a code the method declares, with our own status and message", async () => {
    const world = await makeWorld();
    const accept = routeOf("order-booking-service.accept");
    world.fakes["ORDER_BOOKING_VENDOR_PORTAL"]?.failNext("accept", {
      code: "INVALID_TRANSITION",
    });
    const response = await world.send(accept);
    expect(response.status).toBe(409);
    const error = await errorOf(response);
    expect(error.code).toBe("INVALID_TRANSITION");
    expect(error.message).toBe("Conflict with the current state");
    expect(error.message).not.toContain("order-booking");
  });

  it("hides a code the method does not declare behind a generic 500", async () => {
    const world = await makeWorld();
    // A code no method declares, as a service would leak it (a driver error, for example).
    const leaked = Object.assign(new Error("connection to replica-zulu refused"), {
      code: "PG_CONNECTION_REFUSED",
      status: 500,
    });
    const fake = world.fakes["ORDER_BOOKING_VENDOR_PORTAL"];
    const stub = fake?.stub as Record<string, unknown>;
    stub["listVendorOrders"] = () => Promise.reject(leaked);
    const response = await world.send(route);
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toContain("INTERNAL_ERROR");
    expect(text).not.toContain("PG_");
    expect(text).not.toContain("replica-zulu");
  });

  it("logs what fell through (method, code, failing field paths), never the input or the message", async () => {
    const world = await makeWorld();
    const stub = world.fakes["ORDER_BOOKING_VENDOR_PORTAL"]?.stub as Record<string, unknown>;
    stub["listVendorOrders"] = () =>
      Promise.reject(
        Object.assign(new Error("replica-zulu refused"), { code: "PG_REFUSED", status: 500 }),
      );
    expect((await world.send(route)).status).toBe(500);
    // An answer that breaks the contract: the sdk names the failing fields, never their values.
    stub["listVendorOrders"] = () => Promise.resolve({ items: "not-a-list" });
    expect((await world.send(route)).status).toBe(500);
    const failed = world.logLines.filter((line) => line["message"] === "upstream_failed");
    expect(failed).toMatchObject([
      { methodId: "order-booking-service.listVendorOrders", code: "PG_REFUSED" },
      {
        methodId: "order-booking-service.listVendorOrders",
        code: "INTERNAL_ERROR",
        fields: ["items"],
      },
    ]);
    // The markers use letters past "f", so a random hex id in the logs can never contain them.
    expect(JSON.stringify(world.logLines)).not.toContain("replica-zulu");
    expect(JSON.stringify(world.logLines)).not.toContain("not-a-list");
  });

  it("never passes on a service's error details (the sdk keeps only the code)", async () => {
    const world = await makeWorld();
    const withDetails = (code: string, status: number, details: unknown) =>
      Promise.reject(Object.assign(new Error(code), { code, status, details }));
    const vendorStub = world.fakes["ORDER_BOOKING_VENDOR_PORTAL"]?.stub as Record<string, unknown>;
    vendorStub["accept"] = () =>
      withDetails("INVALID_TRANSITION", 409, {
        current: "ACCEPTED",
        by: "Alice",
        phone: "+14165550121",
      });
    const accepted = await world.send(routeOf("order-booking-service.accept"));
    expect(accepted.status).toBe(409);
    const acceptError = await errorOf(accepted);
    expect(acceptError).not.toHaveProperty("details");

    const authStub = world.fakes["AUTH_SECURITY_SECURE_PAGES"]?.stub as Record<string, unknown>;
    authStub["verifyOtp"] = () => withDetails("OTP_INCORRECT", 400, { attemptsLeft: 2 });
    const otp = await (await world.send(routeOf("auth-security-service.verifyOtp"))).text();
    expect(otp).toContain("OTP_INCORRECT");
    expect(otp).not.toContain("attemptsLeft");
  });

  it("answers 503 when a write's outcome is unknown, so the page can retry with the same key", async () => {
    const world = await makeWorld();
    const accept = routeOf("order-booking-service.accept");
    const fake = world.fakes["ORDER_BOOKING_VENDOR_PORTAL"];
    fake?.failNext("accept", "transport");
    fake?.failNext("accept", "transport");
    const response = await world.send(accept);
    expect(response.status).toBe(503);
    expect((await errorOf(response)).code).toBe("UNAVAILABLE");
  });

  it("answers 503 when a read's service cannot be reached", async () => {
    const world = await makeWorld();
    const fake = world.fakes["ORDER_BOOKING_VENDOR_PORTAL"];
    for (let i = 0; i < 3; i++) fake?.failNext("listVendorOrders", "transport");
    const response = await world.send(route);
    expect(response.status).toBe(503);
  });
});

describe("the correlationId", () => {
  it("is created when none comes in, returned in a header and passed beside the input", async () => {
    const world = await makeWorld();
    const response = await world.send(route);
    const id = response.headers.get("x-correlation-id") ?? "";
    expect(isUuid(id)).toBe(true);
    expect(world.calls().map((call) => call.correlationId)).toEqual([id, id]);
    // Beside the input, never inside it (RpcMeta).
    for (const call of world.calls()) expect(call.input).not.toHaveProperty("correlationId");
  });

  it("keeps a well-formed incoming id, and replaces anything else", async () => {
    const world = await makeWorld();
    const id = "0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b";
    const kept = await world.send(route, { headers: { "x-correlation-id": id } });
    expect(kept.headers.get("x-correlation-id")).toBe(id);
    expect(world.calls().at(-1)?.correlationId).toBe(id);
    const replaced = await world.send(route, {
      headers: { "x-correlation-id": 'x"}; DROP TABLE logs; --' },
    });
    const returned = replaced.headers.get("x-correlation-id") ?? "";
    expect(isUuid(returned)).toBe(true);
    expect(returned).not.toContain("DROP");
  });
});

describe("CORS: our app origins only, each for its own app's routes", () => {
  const vendorOrigin = ORIGINS["vendor-portal"];

  it("each app's origin gets its own origin back on its own routes, never credentials", async () => {
    const world = await makeWorld();
    for (const id of [
      "order-booking-service.listVendorOrders",
      "wallet-payments-service.getCheckoutUrl",
      "admin-service.listReviewItems",
    ]) {
      const appRoute = routeOf(id);
      const origin = ORIGINS[appRoute.web.app];
      const response = await world.send(appRoute, { origin });
      expect(response.status, id).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe(origin);
      expect(response.headers.get("vary")).toContain("Origin");
      expect(response.headers.get("access-control-expose-headers")).toBe("x-correlation-id");
      expect(response.headers.has("access-control-allow-credentials")).toBe(false);
    }
  });

  it("another app's origin is refused: a browser on one app reaches only that app's routes", async () => {
    const world = await makeWorld();
    for (const [id, origin] of [
      ["order-booking-service.listVendorOrders", ORIGINS["secure-pages"]],
      ["order-booking-service.listVendorOrders", ORIGINS["admin-portal"]],
      ["wallet-payments-service.getCheckoutUrl", ORIGINS["vendor-portal"]],
      ["admin-service.listReviewItems", ORIGINS["vendor-portal"]],
    ] as const) {
      const response = await world.send(routeOf(id), { origin });
      expect(response.status, `${id} from ${origin}`).toBe(403);
      expect(response.headers.has("access-control-allow-origin")).toBe(false);
    }
    expect(world.calls()).toHaveLength(0);
  });

  it.each([
    "https://evil.example",
    "https://heydovo.test.evil.example",
    "http://heydovo.test",
    "https://heydovo.test:8443",
    "https://HEYDOVO.test",
    "null",
    "https://vendors.heydovo.test/",
  ])("another origin (%s) is refused before anything runs", async (origin) => {
    const world = await makeWorld();
    const response = await world.send(route, { origin });
    expect(response.status).toBe(403);
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
    expect(world.calls()).toHaveLength(0);
  });

  it("a request without an Origin (an app's server) gets no CORS headers", async () => {
    const world = await makeWorld();
    const response = await world.send(route);
    expect(response.status).toBe(200);
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
  });

  it("errors to an allowed origin carry CORS headers so the page can read them", async () => {
    const world = await makeWorld();
    const response = await world.post(route, bodyFor(route), { origin: vendorOrigin });
    expect(response.status).toBe(401);
    expect(response.headers.get("access-control-allow-origin")).toBe(vendorOrigin);
  });

  describe("preflight", () => {
    const preflight = (
      world: Awaited<ReturnType<typeof makeWorld>>,
      headers: Record<string, string>,
    ) => world.post(route, undefined, headers, { method: "OPTIONS" });

    it("allows POST and the API's headers for an allowed origin", async () => {
      const world = await makeWorld();
      const response = await preflight(world, {
        origin: vendorOrigin,
        "access-control-request-method": "POST",
        "access-control-request-headers":
          "Content-Type, Authorization, X-Link-Token, X-Turnstile-Token",
      });
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe(vendorOrigin);
      expect(response.headers.get("access-control-allow-methods")).toBe("POST");
      expect(response.headers.get("access-control-allow-headers")).toContain("x-link-token");
      expect(response.headers.get("access-control-max-age")).toBe("600");
      expect(response.headers.has("access-control-allow-credentials")).toBe(false);
      expectSecurityHeaders(response);
      expect(world.calls()).toHaveLength(0);
    });

    it.each([
      [
        "another origin",
        { origin: "https://evil.example", "access-control-request-method": "POST" },
      ],
      ["no origin", { "access-control-request-method": "POST" }],
      ["another method", { origin: vendorOrigin, "access-control-request-method": "DELETE" }],
      [
        "another app's origin",
        { origin: ORIGINS["secure-pages"], "access-control-request-method": "POST" },
      ],
      [
        "a header the API does not take",
        {
          origin: vendorOrigin,
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type, cf-access-jwt-assertion",
        },
      ],
    ])("refuses %s", async (_label, headers) => {
      const world = await makeWorld();
      const response = await preflight(world, headers);
      expect(response.status).toBe(403);
      expect(response.headers.has("access-control-allow-origin")).toBe(false);
    });

    it("on an unknown path is a 404", async () => {
      const world = await makeWorld();
      const response = await world.post(
        "/api/nope/nope",
        undefined,
        {
          origin: vendorOrigin,
          "access-control-request-method": "POST",
        },
        { method: "OPTIONS" },
      );
      expect(response.status).toBe(404);
    });
  });
});

describe("security headers on every response", () => {
  it("success, errors, preflight and /health", async () => {
    const world = await makeWorld();
    const responses = [
      await world.send(route),
      await world.post(route, bodyFor(route), {}),
      await world.post("/nope", {}),
      await world.post(route, undefined, {}, { method: "GET" }),
      await world.post("/health", undefined, {}, { method: "GET" }),
      await world.send(route, { origin: "https://evil.example" }),
    ];
    for (const response of responses) expectSecurityHeaders(response);
  });
});

describe("GET /health", () => {
  it("reports ok with the service name and environment, and nothing else runs", async () => {
    const world = await makeWorld();
    const response = await world.post("/health", undefined, {}, { method: "GET" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      service: "api-gateway",
      environment: "local",
    });
    expect(world.calls()).toHaveLength(0);
  });

  it("answers another method with 405", async () => {
    const world = await makeWorld();
    const response = await world.post("/health", {});
    expect(response.status).toBe(405);
  });
});
