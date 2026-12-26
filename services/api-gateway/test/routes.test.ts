import { ALL_METHODS, RPC, WEB_ENTRYPOINT, inputFields } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { bodyFor, errorOf, makeWorld, routeOf, TURNSTILE_OK } from "./helpers";
import { BINDINGS, ROUTES, SESSION_CHECKS } from "../src/routes";

/**
 * The routing table (BUILD_PLAN step 5, "Done when": a test proves no internal method is
 * routable). The table is derived from packages/contracts at start-up; these tests pin it.
 */

const webFacing = ALL_METHODS.filter((def) => def.web !== undefined);
const internal = ALL_METHODS.filter((def) => def.web === undefined);

describe("the table holds exactly the web-facing methods", () => {
  it("one route per web-facing method, at /api/<service>/<method>", () => {
    expect(ROUTES.size).toBe(webFacing.length);
    // D-156: the Vault page's five wallet methods and auth-security's verifyVaultPin.
    // D-166: order-booking's getFinalQuote and answerFinalQuote (the final-price page).
    // Step 17 (D-125): notification-service's push subscriptions and push choices.
    // D-191: vendor-service.s getSetup and saveSetup (Get started step 2).
    // D-194: vendor-service's uploadDocument, uploadApplicationDocument and getDocumentFile.
    // D-221 (menu import; the owner, 2026-12-23): catalogue-quotes-service's startImport,
    // addImportRows, addImportPage, getImport, listImports, saveImportItem, publishImport and
    // discardImport.
    // D-256: the wallet's getPayoutSetup.
    expect(ROUTES.size).toBe(99);
    for (const def of webFacing) {
      const route = ROUTES.get(`/api/${def.service}/${def.name}`);
      expect(route?.id, def.id).toBe(def.id);
      expect(route?.web).toBe(def.web);
    }
  });

  it("no internal method has a route", () => {
    expect(internal.length).toBe(ALL_METHODS.length - 99);
    const routed = new Set([...ROUTES.values()].map((route) => route.id));
    for (const def of internal) expect(routed.has(def.id), def.id).toBe(false);
  });

  it("the money, approval, exposure and session methods are internal", () => {
    for (const id of [
      "wallet-payments-service.hold",
      "wallet-payments-service.capture",
      "wallet-payments-service.release",
      "wallet-payments-service.refund",
      "wallet-payments-service.runPayouts",
      "wallet-payments-service.getBalance",
      "auth-security-service.checkSecretExposure",
      "auth-security-service.redeemApproval",
      "auth-security-service.redeemStaffApprovals",
      "auth-security-service.verifyVendorSession",
      "auth-security-service.verifyStaffSession",
      "auth-security-service.createSecureLink",
      "messaging-gateway.lookupNumber",
    ]) {
      const [service, name] = id.split(".") as [string, string];
      expect(ROUTES.has(`/api/${service}/${name}`), id).toBe(false);
    }
  });
});

describe("no internal method is routable", () => {
  it("every internal method, with a valid body and every kind of credential, is 404 and reaches nothing", async () => {
    const world = await makeWorld();
    const access = await world.accessJwt();
    for (const def of internal) {
      const link = world.link();
      const response = await world.post(
        `/api/${def.service}/${def.name}`,
        {},
        {
          authorization: `Bearer ${world.staffJwt()}`,
          "x-link-token": link,
          "cf-access-jwt-assertion": access,
          "x-turnstile-token": TURNSTILE_OK,
        },
      );
      expect(response.status, def.id).toBe(404);
      expect((await errorOf(response)).code).toBe("NOT_FOUND");
    }
    expect(world.calls()).toHaveLength(0);
    expect(world.fetch).not.toHaveBeenCalled();
  });

  it("platform Workers' methods (r2-backup) have no route", async () => {
    const world = await makeWorld();
    for (const path of ["/api/r2-backup/eraseCopies", "/api/DocsCopiesApi/eraseCopies"]) {
      expect((await world.post(path, {})).status).toBe(404);
    }
  });

  it.each([
    "/api/auth-security-service/__proto__",
    "/api/auth-security-service/constructor",
    "/api/auth-security-service/toString",
    "/api/auth-security-service/hasOwnProperty",
    "/api/auth-security-service/resolveLink/",
    "/api/auth-security-service//resolveLink",
    "/api/Auth-Security-Service/resolveLink",
    "/api/auth-security-service/resolvelink",
    "/api/auth-security-service/resolve%4Cink",
    "/api/auth-security-service",
    "/api/",
    "/api",
    "/",
    "/API/auth-security-service/resolveLink",
    "/api/auth-security-service/resolveLink.json",
    "/api/./auth-security-service/resolveLink/..",
  ])("an odd path (%s) finds no route", async (path) => {
    const world = await makeWorld();
    const response = await world.post(path, {}, { "x-link-token": world.link() });
    expect(response.status).toBe(404);
    expect(world.calls()).toHaveLength(0);
  });

  it("only POST runs a route (OPTIONS is the preflight)", async () => {
    const world = await makeWorld();
    const route = routeOf("order-booking-service.getStatus");
    for (const method of ["GET", "PUT", "PATCH", "DELETE", "HEAD"]) {
      const response = await world.post(
        route,
        undefined,
        { "x-link-token": world.link() },
        {
          method,
        },
      );
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow")).toBe("POST, OPTIONS");
    }
    expect(world.calls()).toHaveLength(0);
  });
});

describe("every route reaches its own method on its own web entrypoint", () => {
  it("with its proof, its body and the supplied fields, and nothing else", async () => {
    const world = await makeWorld();
    for (const route of ROUTES.values()) {
      const before = world.serviceCalls().length;
      const response = await world.send(route);
      expect(response.status, route.id).toBe(200);
      const made = world.serviceCalls().slice(before);
      if (route.id === "auth-security-service.resolveLink") {
        // The proof check is the call: the link is resolved once.
        expect(made, route.id).toHaveLength(0);
        continue;
      }
      expect(
        made.map((call) => `${call.service}.${call.method}`),
        route.id,
      ).toEqual([route.id]);
      const [call] = made;
      expect(call?.binding).toBe(route.binding);
      const body = bodyFor(route);
      // The forwarded input is the body (with its schema's defaults) plus supplied fields only.
      const parsed = route.body.parse(body) as Record<string, unknown>;
      const extra = Object.keys(call?.input as object).filter((key) => !Object.hasOwn(parsed, key));
      for (const key of extra) expect(route.web.supplied, `${route.id}: ${key}`).toContain(key);
      expect(call?.input).toMatchObject(body);
    }
  });

  it("each binding is one service's entrypoint for one web app, holding only what it may call", () => {
    expect(BINDINGS.length).toBe(14);
    for (const spec of BINDINGS) {
      expect(spec.entrypoint).toBe(WEB_ENTRYPOINT[spec.app]);
      expect(spec.worker).toBe(`heydovo-${spec.service}`);
      const methods = RPC[spec.service as keyof typeof RPC] as Record<
        string,
        (typeof ALL_METHODS)[number]
      >;
      for (const name of spec.methods) {
        const def = methods[name];
        expect(def, `${spec.name}.${name}`).toBeDefined();
        const sessionCheck = SESSION_CHECKS[spec.app]?.includes(name) ?? false;
        // Web-facing for this app, or a session check whose only caller is api-gateway.
        if (sessionCheck) expect(def?.callers).toEqual(["api-gateway"]);
        else expect(def?.web?.app, `${spec.name}.${name}`).toBe(spec.app);
      }
    }
  });

  it("the wallet's two bindings are exactly its SecurePagesApi and VendorPortalApi rows", () => {
    const wallet = BINDINGS.filter((spec) => spec.service === "wallet-payments-service");
    expect(Object.fromEntries(wallet.map((spec) => [spec.entrypoint, spec.methods]))).toEqual({
      SecurePagesApi: [
        "closeWallet",
        "createTopUpLink",
        "getCheckoutUrl",
        "getPaymentSession",
        // D-156: the Vault page (and listCards on the approve page); through the real Workers in
        // test/integration/vault.test.ts.
        "getVault",
        "listCards",
        "removeCard",
        "setDefaultCard",
        "startCardSetup",
      ],
      VendorPortalApi: [
        "createConnectOnboardingLink",
        "getPayoutSetup",
        "getVendorEarnings",
        "getVendorStatement",
        "listVendorPayouts",
      ],
    });
  });

  it("every supplied field is an input field the browser can never send", () => {
    for (const route of ROUTES.values()) {
      const fields = inputFields(route.def);
      const bodyShape = Object.keys((route.body as unknown as { shape: object }).shape);
      for (const field of route.web.supplied) {
        expect(fields, route.id).toContain(field);
        expect(bodyShape, route.id).not.toContain(field);
      }
    }
  });
});

describe("the pages added in the 2026-11-27 design: not_me, muse_link, clients", () => {
  const routesFor = (purpose: string) =>
    [...ROUTES.values()]
      .filter((route) => route.web.proof.kind === "link")
      .filter((route) =>
        (route.web.proof as { purposes: readonly string[] }).purposes.includes(purpose),
      )
      .map((route) => route.id)
      .sort();

  it("come from their contracts' web routes", () => {
    expect(routesFor("not_me")).toEqual([
      "auth-security-service.freeze",
      "auth-security-service.resolveLink",
    ]);
    expect(routesFor("muse_link")).toEqual([
      "auth-security-service.resolveLink",
      "auth-security-service.startOtp",
      "auth-security-service.verifyOtp",
      "auth-security-service.verifyPin",
    ]);
    expect(routesFor("clients")).toEqual([
      "auth-security-service.resolveLink",
      "mcp-connector-service.listClients",
      "mcp-connector-service.unlinkClient",
    ]);
  });

  it("a not_me link freezes through auth-security with the link token only", async () => {
    const world = await makeWorld();
    const route = routeOf("auth-security-service.freeze");
    const token = world.link({ purpose: "not_me" });
    const response = await world.post(
      route,
      {},
      {
        "x-link-token": token,
        "x-turnstile-token": TURNSTILE_OK,
      },
    );
    expect(response.status).toBe(200);
    const freeze = world.serviceCalls().find((call) => call.method === "freeze");
    expect(freeze?.input).toEqual({ linkToken: token });
  });

  it("the clients page lists and unlinks the link's own user's clients", async () => {
    const world = await makeWorld();
    for (const id of ["mcp-connector-service.listClients", "mcp-connector-service.unlinkClient"]) {
      const response = await world.send(routeOf(id), { purpose: "clients" });
      expect(response.status, id).toBe(200);
    }
    const calls = world.serviceCalls();
    expect(calls.map((call) => (call.input as { userId: string }).userId)).toEqual([
      "0193a5b0-7c3e-7d2a-9f41-000000001001",
      "0193a5b0-7c3e-7d2a-9f41-000000001001",
    ]);
  });
});

describe("the resolveLink page answer", () => {
  it("gives the page only the LinkView fields, never the user, link id, ref or OTP state", async () => {
    const world = await makeWorld();
    const response = await world.send(routeOf("auth-security-service.resolveLink"), {
      purpose: "pin_approve",
    });
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect(Object.keys(body).sort()).toEqual([
      "amountCents",
      "expiresAt",
      "firstName",
      "locale",
      "pinState",
      "purpose",
    ]);
  });
});

describe("supplied fields the proof cannot give stay empty", () => {
  it("startPinReset gets the token, never also the user (exactly one of the two)", async () => {
    const world = await makeWorld();
    const route = routeOf("auth-security-service.startPinReset");
    const response = await world.send(route, { purpose: "pin_approve" });
    expect(response.status).toBe(200);
    const [call] = world.serviceCalls();
    expect(Object.keys(call?.input as object).sort()).toEqual(["idempotencyKey", "token"]);
    // The page gets only the expiry: the reset link is texted, never handed to a browser (D-080).
    expect(await response.json()).toEqual({ expiresAt: expect.any(String) as string });
  });

  it("startOtp names the link, never a phone number", async () => {
    const world = await makeWorld();
    const response = await world.send(routeOf("auth-security-service.startOtp"), {
      purpose: "setup",
    });
    expect(response.status).toBe(200);
    expect(world.serviceCalls()[0]?.input).not.toHaveProperty("phoneE164");
  });

  it("getStatus takes the order from the link, never a typed ref", async () => {
    const world = await makeWorld();
    const response = await world.send(routeOf("order-booking-service.getStatus"), {
      purpose: "track",
    });
    expect(response.status).toBe(200);
    expect(world.serviceCalls()[0]?.input).toEqual({
      refId: "0193a5b0-7c3e-7d2a-9f41-000000005001",
      userId: "0193a5b0-7c3e-7d2a-9f41-000000001001",
    });
  });

  it("recordConsent records that consent was given on the web", async () => {
    const world = await makeWorld();
    const response = await world.send(routeOf("user-service.recordConsent"), { purpose: "setup" });
    expect(response.status).toBe(200);
    expect(world.serviceCalls()[0]?.input).toMatchObject({ method: "web" });
  });

  it.each([
    ["wallet-payments-service.getCheckoutUrl", "pay_link"],
    ["order-booking-service.getStatus", "track"],
  ] as const)(
    "%s with a %s link that has no order bound to it is LINK_INVALID, never the browser's fault",
    async (id, purpose) => {
      const world = await makeWorld();
      const route = routeOf(id);
      const token = world.link({ purpose, noRef: true });
      const response = await world.post(route, bodyFor(route), {
        "x-link-token": token,
        "x-turnstile-token": TURNSTILE_OK,
      });
      expect(response.status).toBe(404);
      expect((await errorOf(response)).code).toBe("LINK_INVALID");
      expect(world.serviceCalls()).toHaveLength(0);
    },
  );
});
