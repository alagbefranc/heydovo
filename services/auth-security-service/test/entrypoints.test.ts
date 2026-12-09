import {
  AUTH_AGENT_ENTRYPOINT,
  authSecurityMethods,
  MESSAGING_CODE_ENTRYPOINT,
  WEB_ENTRYPOINT,
} from "@heydovo/contracts";
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import allowListJson from "../../../infra/bindings/allow-list.json?raw";
import wranglerText from "../wrangler.jsonc?raw";
import worker, {
  AdminPortalApi,
  AgentApi,
  OrderBookingApi,
  SecurePagesApi,
  VendorPortalApi,
  WalletApi,
} from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { claimsFor, meta, newLinkToken, newSigningKey, signEs256 } from "./helpers";

/**
 * The entrypoints: the three api-gateway binds (packages/contracts WEB_ENTRYPOINT), and WalletApi and
 * OrderBookingApi for their one caller each (D-085 item 3), as infra/bindings/allow-list.json lists
 * them; each with only its own methods, and the Worker's real configuration failing closed.
 */

const CARD = uuidv7();

const EXPECTED: Record<string, readonly string[]> = {
  SecurePagesApi: [
    "addEmail",
    "cancelFactor",
    "confirmEmail",
    "finishEmailCode",
    "finishPasskeyCheck",
    "finishPasskeyRegistration",
    "freeze",
    "removeFactor",
    "resolveLink",
    "setPin",
    "startEmailCode",
    "startFactorAdd",
    "startOtp",
    "startPasskeyCheck",
    "startPasskeyRegistration",
    "unfreeze",
    "useVendorActionLink",
    "verifyOtp",
    "verifyPin",
    // D-156: the Vault page's PIN (the `vault` purpose).
    "verifyVaultPin",
  ],
  VendorPortalApi: ["verifyApplicantSession", "verifyVendorSession"],
  AdminPortalApi: ["approveStaffAction", "liftBlock", "listBlocks", "verifyStaffSession"],
  // createSecureLink has five callers (one entrypoint each); only these two rows exist (D-085
  // reading 3), so the other three callers' purposes are on no entrypoint yet.
  // D-156: the wallet redeems a Vault pass and asks whether the Vault may still change (item 12).
  WalletApi: [
    "createSecureLink",
    "getVaultChangeState",
    "redeemApproval",
    "redeemStaffApprovals",
    "redeemVaultPass",
  ],
  // Slice 5: order-booking's ready link joins its entrypoint (D-085 reading 3).
  // D-169 M2: order-booking uses up a booking's final_price links (consumeSecureLinks).
  OrderBookingApi: [
    "consumeSecureLinks",
    "createSecureLink",
    "createVendorActionLink",
    "getSpendAllowance",
  ],
  // D-128 item 2: agent-orchestrator's, exactly the contract's AUTH_AGENT_ENTRYPOINT.
  AgentApi: [...AUTH_AGENT_ENTRYPOINT.methods].sort(),
};
/** Who binds each internal entrypoint: the contract's single caller of its methods. */
const CALLERS: Record<string, string> = {
  WalletApi: "wallet-payments-service",
  OrderBookingApi: "order-booking-service",
  AgentApi: "agent-orchestrator",
};
const CLASSES = {
  SecurePagesApi,
  VendorPortalApi,
  AdminPortalApi,
  WalletApi,
  OrderBookingApi,
  AgentApi,
};
const ALL_METHODS = Object.keys(authSecurityMethods);
const SLICE_METHODS = Object.values(EXPECTED).flat();

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const stubs = exports as unknown as Record<string, Stub | undefined>;

/** Awaited inside an async function, so a rejection is handled once (see the template's rpc test). */
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no stub for ${entrypoint}`);
  return await fn(input, meta());
}

describe("entrypoints", () => {
  it("are the three web entrypoints the contracts name, plus one per internal caller", () => {
    const web = Object.keys(EXPECTED).filter((name) => CALLERS[name] === undefined);
    expect(web.sort()).toEqual(Object.values(WEB_ENTRYPOINT).sort());
    for (const [name, caller] of Object.entries(CALLERS)) {
      for (const method of EXPECTED[name] ?? []) {
        const def = authSecurityMethods[method as keyof typeof authSecurityMethods];
        // A method with several callers (createSecureLink) sits on each caller's own entrypoint.
        expect(def.callers).toContain(caller);
        expect(def.web).toBeUndefined();
      }
    }
  });

  it("are exactly the rows of the binding allow-list, each bound by its one caller", () => {
    const allow = JSON.parse(allowListJson) as {
      guarded: Record<string, Record<string, string[]>>;
    };
    const rows = allow.guarded["auth-security-service"] ?? {};
    expect(Object.keys(rows).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const [name, caller] of Object.entries(CALLERS)) expect(rows[name]).toEqual([caller]);
  });

  it("each exposes exactly its own methods, and only methods of the contract", () => {
    for (const [name, cls] of Object.entries(CLASSES)) {
      const own = Object.getOwnPropertyNames(cls.prototype)
        .filter((key) => key !== "constructor")
        .sort();
      expect(own).toEqual(EXPECTED[name]);
      for (const method of own) expect(ALL_METHODS).toContain(method);
    }
  });

  it("puts each method where its contract's web route says", () => {
    for (const method of SLICE_METHODS) {
      const route = authSecurityMethods[method as keyof typeof authSecurityMethods].web;
      if (route === undefined) {
        // The session checks are not routes: the gateway calls them to verify a proof. The
        // internal methods sit on their caller's entrypoint (checked above).
        const internal = Object.keys(CALLERS).find((name) => EXPECTED[name]?.includes(method));
        const gatewayHome: Record<string, string> = {
          verifyStaffSession: "AdminPortalApi",
          verifyVendorSession: "VendorPortalApi",
          verifyApplicantSession: "VendorPortalApi",
          // The vendor action page's one POST: the gateway uses the link, then calls the service.
          useVendorActionLink: "SecurePagesApi",
        };
        const home = internal ?? gatewayHome[method] ?? "none";
        expect(EXPECTED[home]).toContain(method);
      } else {
        expect(EXPECTED[route.entrypoint]).toContain(method);
      }
    }
  });

  it("has no other contract method anywhere on its prototype chain", () => {
    for (const [name, cls] of Object.entries(CLASSES)) {
      for (const method of ALL_METHODS) {
        expect(method in cls.prototype).toBe(EXPECTED[name]?.includes(method) ?? false);
      }
    }
  });

  it("refuses over RPC each slice method on the entrypoints it does not belong to", async () => {
    for (const entrypoint of Object.keys(EXPECTED)) {
      for (const method of SLICE_METHODS) {
        if (EXPECTED[entrypoint]?.includes(method)) continue;
        await expect(call(entrypoint, method, {})).rejects.toThrow(/does not implement/);
      }
    }
  });

  it("binds user-service's AuthSecurityProfileApi as USER_SERVICE, locally and in staging (D-104 item 3)", () => {
    const rows = [
      ...wranglerText.matchAll(
        /"binding": "USER_SERVICE",\s*"service": "([^"]+)",\s*"entrypoint": "([^"]+)"/g,
      ),
    ].map((m) => [m[1], m[2]]);
    expect(rows).toEqual([
      ["heydovo-user-service", "AuthSecurityProfileApi"],
      ["heydovo-user-service-staging", "AuthSecurityProfileApi"],
    ]);
    expect("USER_SERVICE" in env).toBe(true);
  });

  it("binds messaging-gateway's AuthSecurityCodeApi as MESSAGING_CODE, locally and in staging (D-142 item 1)", () => {
    const rows = [
      ...wranglerText.matchAll(
        /"binding": "MESSAGING_CODE",\s*"service": "([^"]+)",\s*"entrypoint": "([^"]+)"/g,
      ),
    ].map((m) => [m[1], m[2]]);
    expect(rows).toEqual([
      ["heydovo-messaging-gateway", MESSAGING_CODE_ENTRYPOINT],
      ["heydovo-messaging-gateway-staging", MESSAGING_CODE_ENTRYPOINT],
    ]);
    expect("MESSAGING_CODE" in env).toBe(true);
  });

  it("the default export serves HTTP, the cron and its inbox only, with no RPC methods", async () => {
    // HTTP, the minute's cron that publishes the outbox (src/publisher.ts), and the inbox (D-197).
    expect(Object.keys(worker)).toEqual(["fetch", "scheduled", "queue"]);
    for (const method of SLICE_METHODS) {
      await expect(call("default", method, {})).rejects.toThrow();
    }
  });
});

describe("the real configuration over RPC", () => {
  it("keeps the contract's error code across the RPC boundary", async () => {
    await expect(call("SecurePagesApi", "resolveLink", { token: "short" })).rejects.toMatchObject({
      code: "LINK_INVALID",
      status: 404,
    });
    await expect(
      call("AdminPortalApi", "verifyStaffSession", { jwt: "not-a-jwt" }),
    ).rejects.toMatchObject({ code: "SESSION_INVALID", status: 401 });
  });

  it("fails closed when the database cannot be reached", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(
      call("SecurePagesApi", "resolveLink", { token: newLinkToken() }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
    await expect(
      call("SecurePagesApi", "verifyPin", { token: newLinkToken(), pin: "590417" }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
    await expect(
      call("SecurePagesApi", "setPin", {
        token: newLinkToken(),
        pin: "590417",
        pinConfirm: "590417",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
  });

  it("serves redeemApproval and getSpendAllowance on their entrypoints, failing closed without a database", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(
      call("WalletApi", "redeemApproval", {
        approvalId: "A".repeat(22),
        bound: { userId: uuidv7(), refType: "order", refId: uuidv7(), amountCents: 100 },
        idempotencyKey: "hold:entrypoint-test",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      call("OrderBookingApi", "getSpendAllowance", { userId: uuidv7() }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(call("WalletApi", "redeemApproval", {})).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });

  it("serves the Vault (D-156): the page's PIN, the wallet's pass and change read, failing closed without a database", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(
      call("SecurePagesApi", "verifyVaultPin", { token: newLinkToken(), pin: "590417", action: "open" }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
    await expect(
      call("WalletApi", "redeemVaultPass", {
        vaultPass: newLinkToken(),
        bound: { userId: uuidv7(), action: "remove_card", cardId: uuidv7() },
        idempotencyKey: "vault:entrypoint-test",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      call("WalletApi", "getVaultChangeState", {
        userId: uuidv7(),
        since: "2026-12-06T12:00:00.000Z",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    // A removal must name its card, before anything is asked.
    await expect(
      call("WalletApi", "redeemVaultPass", {
        vaultPass: newLinkToken(),
        bound: { userId: uuidv7(), action: "remove_card" },
        idempotencyKey: "vault:entrypoint-test",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  }); // prettier-ignore

  it("slice 5 over RPC: order-booking asks only for the ready link; the page's use fails closed without a database", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const link = {
      staffId: uuidv7(),
      vendorId: uuidv7(),
      locationId: uuidv7(),
      phoneE164: "+14165550167",
      storeName: "Main St",
      locale: "en",
      idempotencyKey: "vendor:entrypoint-test",
    };
    await expect(
      call("OrderBookingApi", "createVendorActionLink", { ...link, action: "pause" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      call("OrderBookingApi", "createVendorActionLink", {
        ...link,
        action: "ready",
        orderId: uuidv7(),
        orderRef: "D4821",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      call("SecurePagesApi", "useVendorActionLink", { token: newLinkToken() }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("AgentApi over RPC: only the agent's five link purposes; every other is refused before anything is asked (D-128 item 2)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const userId = uuidv7();
    const link = (purpose: string) =>
      call("AgentApi", "createSecureLink", {
        purpose,
        userId,
        idempotencyKey: `link:agent-${purpose}`,
      });
    // Allowed: reached the handler, which fails closed here (no link base URL in the test config).
    for (const purpose of AUTH_AGENT_ENTRYPOINT.linkPurposes) {
      await expect(link(purpose), purpose).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    // Everything else, money and the Vault first: FORBIDDEN, before the configuration is read.
    for (const purpose of [
      "pin_approve",
      "pay_link",
      "topup",
      "track",
      "muse_link",
      "privacy",
      "clients",
      "vendor_action",
      "passkey_register",
      "email_confirm",
      "factor_cancel",
      "factor_undo",
    ]) {
      await expect(link(purpose), purpose).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(
      call("AgentApi", "createSecureLink", {
        purpose: "pin_approve",
        userId,
        refType: "order",
        refId: uuidv7(),
        amountCents: 4250,
        summaryHash: "a".repeat(64),
        idempotencyKey: "link:agent-approve",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // The other four reach their handlers and fail closed without a database.
    const phoneE164 = "+14165550167";
    await expect(call("AgentApi", "getCommandPolicy", { phoneE164 })).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    await expect(
      call("AgentApi", "recordCommandSignal", {
        phoneE164,
        kind: "plain_decline",
        idempotencyKey: "signal:agent",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      call("AgentApi", "issueActionCode", {
        phoneE164,
        staffId: uuidv7(),
        actions: ["accept"],
        idempotencyKey: "action:agent",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      call("AgentApi", "verifyActionCode", {
        phoneE164,
        action: "accept",
        buttonToken: "A".repeat(22),
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("slice 3 over RPC: no code sender, no link base URL and no database all fail closed", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    // No OTP pepper in the test config, and MESSAGING_CODE is a stub that answers nothing.
    await expect(
      call("SecurePagesApi", "startOtp", {
        purpose: "setup",
        token: newLinkToken(),
        idempotencyKey: "otp:entrypoint-test",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    for (const entrypoint of ["WalletApi", "OrderBookingApi"]) {
      await expect(
        call(entrypoint, "createSecureLink", {
          purpose: entrypoint === "WalletApi" ? "topup" : "track",
          userId: uuidv7(),
          idempotencyKey: "link:entrypoint-test",
        }),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    // The caller is the entrypoint's: the wallet cannot ask for order-booking's purposes.
    await expect(
      call("WalletApi", "createSecureLink", {
        purpose: "track",
        userId: uuidv7(),
        idempotencyKey: "link:entrypoint-test",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      call("SecurePagesApi", "freeze", { linkToken: newLinkToken() }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      call("SecurePagesApi", "unfreeze", { token: newLinkToken(), pin: "590417" }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      call("AdminPortalApi", "liftBlock", {
        staffJwt: "not-a-jwt",
        blockId: uuidv7(),
        reason: "r",
        identityCheck: { passed: true, checks: ["c"] },
        idempotencyKey: "lift:entrypoint-test",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    // Each refusal names its cause in the log, never a value.
    const errors = lines.filter((line) => line.includes('"level":"error"')).join("\n");
    expect(errors).toContain("no OTP pepper configured");
    expect(errors).toContain("no secure link base URL configured");
  });

  it("slice 4 over RPC: staff approvals on their entrypoints, failing closed without a database", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(
      call("WalletApi", "redeemStaffApprovals", {
        approvalIds: ["A".repeat(22)],
        bound: { action: "refund", refType: "order", refId: uuidv7(), amountCents: 100 },
        idempotencyKey: "hold:entrypoint-test",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(call("WalletApi", "redeemStaffApprovals", {})).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    // A malformed staff session is refused before anything is asked.
    await expect(
      call("AdminPortalApi", "approveStaffAction", {
        staffJwt: "not-a-jwt",
        action: "refund",
        refType: "order",
        refId: uuidv7(),
        amountCents: 100,
        idempotencyKey: "approve:entrypoint-test",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("refuses a malformed PIN request before anything else", async () => {
    await expect(
      call("SecurePagesApi", "verifyPin", { token: newLinkToken(), pin: "12" }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("without a pepper: the PIN methods are UNAVAILABLE and the rest keeps working", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const noPepper = { ...env, PIN_PEPPER_V1: undefined } as unknown as Env;
    const ctx = createExecutionContext();
    const api = new SecurePagesApi(ctx, noPepper);
    await expect(
      api.verifyPin({ token: newLinkToken(), pin: "590417", savedCardId: CARD }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      api.setPin({ token: newLinkToken(), pin: "590417", pinConfirm: "590417" }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(api.resolveLink({ token: "short" }, meta())).rejects.toMatchObject({
      code: "LINK_INVALID",
    });
    expect(worker.fetch(new Request("https://worker.test/health"), noPepper).status).toBe(200);
    // Refused before the database was asked: the log names the pepper, never a value.
    const errors = lines.filter((line) => line.includes('"level":"error"'));
    expect(errors.some((line) => line.includes("no PIN pepper configured"))).toBe(true);
    expect(errors.every((line) => !line.includes("sqlState"))).toBe(true);
  });

  it("fails closed when the project's keys cannot be fetched", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const key = await newSigningKey();
    const jwt = await signEs256(key, claimsFor(crypto.randomUUID()));
    for (const [entrypoint, method] of [
      ["AdminPortalApi", "verifyStaffSession"],
      ["VendorPortalApi", "verifyVendorSession"],
      ["VendorPortalApi", "verifyApplicantSession"],
    ] as const) {
      await expect(call(entrypoint, method, { jwt })).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
    }
    await expect(
      call("AdminPortalApi", "listBlocks", {
        staffJwt: jwt,
        subject: { type: "user", userId: uuidv7() },
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });
});

describe("a Worker with a bad environment refuses to serve", () => {
  const badEnvs = [
    { ...env, ENVIRONMENT: "production" },
    { ...env, SUPABASE_URL: undefined },
    { ...env, ENVIRONMENT: "staging" },
    // A secret key where the publishable key goes refuses to serve at all.
    { ...env, SUPABASE_PUBLISHABLE_KEY: "sb_secret_made-up-for-tests" },
    // A pepper set but too short (a truncated secret) refuses to serve too.
    { ...env, PIN_PEPPER_V1: "too-short" },
  ] as unknown as Env[];

  it("refuses every RPC method with UNAVAILABLE", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const bad of badEnvs) {
      const ctx = createExecutionContext();
      await expect(
        new SecurePagesApi(ctx, bad).resolveLink({ token: newLinkToken() }, meta()),
      ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
      await expect(
        new VendorPortalApi(ctx, bad).verifyVendorSession({ jwt: "a.b.c" }, meta()),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      await expect(
        new VendorPortalApi(ctx, bad).verifyApplicantSession({ jwt: "a.b.c" }, meta()),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      await expect(
        new AdminPortalApi(ctx, bad).verifyStaffSession({ jwt: "a.b.c" }, meta()),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      await expect(new AdminPortalApi(ctx, bad).listBlocks({}, meta())).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
    }
  });

  it("answers /health with a generic 503", () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const bad of badEnvs) {
      const response = worker.fetch(new Request("https://worker.test/health"), bad);
      expect(response.status).toBe(503);
    }
  });
});
