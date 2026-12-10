import { EVENTS, vendorServiceMethods, WEB_ENTRYPOINT } from "@heydovo/contracts";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { r2Docs, supabaseMembership } from "../src/adapters";
import { Config } from "../src/config";
import worker, {
  AdminApi,
  AgentApi,
  CatalogueApi,
  NotificationApi,
  OrderBookingApi,
  VendorPortalApi,
  WalletApi,
} from "../src/index";
import { checkEnv } from "../src/lib/env";
import { notActedOn } from "../src/system";
import { uuidv7 } from "../src/lib/ids";
import adaptersSource from "../src/adapters.ts?raw";
import dbSource from "../src/db.ts?raw";
import depsSource from "../src/deps.ts?raw";
import handlersSource from "../src/handlers.ts?raw";
import indexSource from "../src/index.ts?raw";
import portalSource from "../src/portal.ts?raw";
import reviewSource from "../src/review.ts?raw";
import sharedSource from "../src/shared.ts?raw";
import storeSource from "../src/store.ts?raw";
import systemSource from "../src/system.ts?raw";
import wranglerJsonc from "../wrangler.jsonc?raw";
import portalWranglerJsonc from "../../../apps/vendor-portal/wrangler.jsonc?raw";
import keyWorkflow from "../../../.github/workflows/vendor-service-supabase-key-staging.yml?raw";
import { meta } from "./helpers";

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const stubs = exports as unknown as Record<string, Stub | undefined>;
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no stub for ${entrypoint}`);
  return await fn(input, meta());
}

/** Each entrypoint, the caller that binds it, and the methods it carries. */
const ENTRYPOINTS = {
  VendorPortalApi: { cls: VendorPortalApi, caller: "api-gateway" },
  CatalogueApi: { cls: CatalogueApi, caller: "catalogue-quotes-service" },
  OrderBookingApi: { cls: OrderBookingApi, caller: "order-booking-service" },
  AdminApi: { cls: AdminApi, caller: "admin-service" },
  AgentApi: { cls: AgentApi, caller: "agent-orchestrator" },
  WalletApi: { cls: WalletApi, caller: "wallet-payments-service" },
  NotificationApi: { cls: NotificationApi, caller: "notification-service" },
} as const;
type Name = keyof typeof vendorServiceMethods;

describe("entrypoints (docs/AUTH.md §6)", () => {
  it("each carries exactly the methods its caller may call, and every method is reachable", () => {
    expect(WEB_ENTRYPOINT["vendor-portal"]).toBe("VendorPortalApi");
    const reached = new Set<string>();
    for (const [name, { cls, caller }] of Object.entries(ENTRYPOINTS)) {
      const own = Object.getOwnPropertyNames(cls.prototype).filter((k) => k !== "constructor");
      const expected = (Object.keys(vendorServiceMethods) as Name[]).filter((m) => {
        const def = vendorServiceMethods[m];
        if (caller === "api-gateway") return def.web?.entrypoint === name;
        return (def.callers as readonly string[]).includes(caller);
      });
      expect(own.sort(), name).toEqual(expected.sort());
      for (const m of own) reached.add(m);
    }
    expect([...reached].sort()).toEqual(Object.keys(vendorServiceMethods).sort());
  });

  it("getDocumentFile takes only its own caller's actor kind: a vendor on the portal, staff on AdminApi (D-194)", async () => {
    const documentId = "01900000-0000-7000-8000-000000000060";
    const staff = { kind: "staff", id: documentId, role: "ops", via: "admin_portal" };
    const vendor = {
      kind: "vendor",
      id: documentId,
      vendorId: documentId,
      role: "owner",
      locationIds: [],
      vendorStatus: "approved",
      via: "portal",
    };
    for (const [entrypoint, actor] of [
      ["VendorPortalApi", staff],
      ["AdminApi", vendor],
    ] as const) {
      await expect(
        call(entrypoint, "getDocumentFile", { actor, documentId }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    // The right kind gets past validation (and fails closed here, with no database).
    await expect(
      call("AdminApi", "getDocumentFile", { actor: staff, documentId }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("the real configuration keeps the contract's codes over RPC and fails closed without a database", async () => {
    await expect(
      call("AgentApi", "getStaffByPhone", { phoneE164: "not-a-phone" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(
      call("AgentApi", "getStaffByPhone", { phoneE164: "+12045550100" }),
    ).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    await expect(
      call("WalletApi", "getStaffByPhone", { phoneE164: "+12045550100" }),
    ).rejects.toThrow(/does not implement/);
  });

  it("GET /health answers ok; anything else is refused", () => {
    const env = {
      SERVICE_NAME: "vendor-service",
      ENVIRONMENT: "local",
      LOG_LEVEL: "info",
    } as unknown as Env;
    const health = worker.fetch(new Request("https://vendor.internal/health"), env);
    expect(health.status).toBe(200);
    expect(worker.fetch(new Request("https://vendor.internal/x"), env).status).toBe(404);
    expect(
      worker.fetch(new Request("https://vendor.internal/health", { method: "POST" }), env).status,
    ).toBe(405);
  });

  it("the inbox: an unknown type, no type, a non-object, a type not sent here or a broken consumed one is retried; a type sent here but not acted on is acked", async () => {
    // Stand-in: a hand-built batch (no real Queue, retries or dead-letter queue are exercised).
    const outcomes: string[] = [];
    const message = (body: unknown) => ({
      id: uuidv7(),
      timestamp: new Date(),
      body,
      attempts: 1,
      ack: () => outcomes.push("ack"),
      retry: () => outcomes.push("retry"),
    });
    await worker.queue(
      {
        queue: "heydovo-local-vendor-service",
        messages: [
          message({ type: "booking.started", data: {} }),
          message({ type: "no.such_event" }),
          message("not an envelope"),
          message({ type: "booking.confirmed", data: { bookingId: "x" } }),
          message({ type: "settings.changed" }),
        ],
        ackAll: () => undefined,
        retryAll: () => outcomes.push("retryAll"),
      } as never,
      { SERVICE_NAME: "vendor-service", ENVIRONMENT: "local", LOG_LEVEL: "info" } as never,
    );
    expect(outcomes).toEqual(["retry", "retry", "retry", "retry", "ack"]);
  });

  it("only a contract event naming vendor-service that it does not act on is acked (user-service's notActedOn)", () => {
    const table = {
      ...EVENTS,
      "vendor.only_named": { ...EVENTS["review.created"], consumers: ["vendor-service"] },
    } as unknown as typeof EVENTS;
    expect(notActedOn({ type: "vendor.only_named" }, table)).toBe("vendor.only_named");
    expect(notActedOn({ type: "review.created" }, table)).toBeUndefined();
    expect(notActedOn({ type: "booking.started" }, table)).toBeUndefined();
    expect(notActedOn({ type: "no.such_event" }, table)).toBeUndefined();
    expect(notActedOn({ type: "__proto__" }, table)).toBeUndefined();
    expect(notActedOn("not an envelope", table)).toBeUndefined();
    // Today: admin-service's settings and flag events name every service; acted on later.
    expect(Object.keys(EVENTS).filter((type) => notActedOn({ type }) !== undefined)).toEqual([
      "settings.changed",
      "flag.changed",
    ]);
  });
});

describe("actor kind system is set by one module (docs/RLS_POLICIES.md)", () => {
  const SOURCES: Record<string, string> = {
    "adapters.ts": adaptersSource,
    "db.ts": dbSource,
    "deps.ts": depsSource,
    "handlers.ts": handlersSource,
    "index.ts": indexSource,
    "portal.ts": portalSource,
    "review.ts": reviewSource,
    "shared.ts": sharedSource,
    "store.ts": storeSource,
    "system.ts": systemSource,
  };

  it("only src/system.ts builds a system actor, and the portal module does not import it", () => {
    const builders = Object.entries(SOURCES)
      .filter(([, text]) => /kind:\s*"system"/.test(text))
      .map(([name]) => name);
    // store.ts declares the type; system.ts is the one value (SYSTEM).
    expect(builders.sort()).toEqual(["store.ts", "system.ts"]);
    expect(storeSource.match(/kind:\s*"system"/g)).toHaveLength(1);
    for (const name of ["portal.ts", "review.ts", "shared.ts", "deps.ts"]) {
      expect(SOURCES[name], name).not.toMatch(/from "\.\/system"/);
    }
  });
});

describe("adapters", () => {
  it("writes app_metadata (never user_metadata) with the server-side key, and throws on a refusal", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    let status = 200;
    const membership = supabaseMembership({
      url: "https://project.supabase.test",
      secretKey: "sb_secret_fake_not_real_0000",
      fetch: (url, init) => {
        seen.push({ url, init });
        return Promise.resolve(new Response("{}", { status }));
      },
    });
    const vendorId = uuidv7();
    const user = crypto.randomUUID();
    await membership.write(user, { vendorIds: [vendorId], vendorRole: "owner" });
    expect(seen[0]?.url).toBe(`https://project.supabase.test/auth/v1/admin/users/${user}`);
    expect(seen[0]?.init.method).toBe("PUT");
    expect(JSON.parse(seen[0]?.init.body as string)).toEqual({
      app_metadata: { vendor_ids: [vendorId], vendor_role: "owner" },
    });
    status = 500;
    await expect(
      membership.write(user, { vendorIds: [vendorId], vendorRole: "owner" }),
    ).rejects.toThrow("membership write answered 500");
    await expect(
      membership.write("../x", { vendorIds: [], vendorRole: "owner" }),
    ).rejects.toThrow();
  });

  it("deletes originals from R2 and asks r2-backup to erase the copies with the contract's shape", async () => {
    const deleted: string[][] = [];
    const asked: unknown[] = [];
    const docs = r2Docs(
      {
        delete: (keys: string[]) => (deleted.push(keys), Promise.resolve()),
      } as unknown as R2Bucket,
      { eraseCopies: (input) => (asked.push(input), Promise.resolve({ copiesDeleted: 1 })) },
    );
    await docs.deleteOriginals(["vendors/a/documents/b"]);
    await docs.eraseCopies(["vendors/a/documents/b"], "retention:abcdefgh");
    expect(deleted).toEqual([["vendors/a/documents/b"]]);
    expect(asked).toEqual([
      { keys: ["vendors/a/documents/b"], idempotencyKey: "retention:abcdefgh" },
    ]);
  });
});

describe("Config (docs/ENV.md)", () => {
  const BASE = { SERVICE_NAME: "vendor-service", ENVIRONMENT: "staging", LOG_LEVEL: "info" };
  const URL_ = "https://project.supabase.test";
  const KEY = "sb_secret_fake_not_real_0000";

  it("serves without Supabase (apply unavailable) and with both", () => {
    expect(checkEnv(Config, BASE).SUPABASE_URL).toBeUndefined();
    expect(
      checkEnv(Config, { ...BASE, SUPABASE_URL: URL_, SUPABASE_SECRET_KEY: KEY }).SUPABASE_URL,
    ).toBe(URL_);
  });

  // D-206. The owner signs in at the portal, so `app_metadata` must be written on that project.
  it("staging's block names the project the portal signs in on; no key is a var; local has neither", () => {
    const at = wranglerJsonc.indexOf('"env"');
    const url = /"SUPABASE_URL"\s*:\s*"([^"]+)"/.exec(wranglerJsonc.slice(at))?.[1];
    expect(url).toBeDefined();
    expect(url).toBe(/"SUPABASE_URL"\s*:\s*"(https:[^"]+)"/.exec(portalWranglerJsonc)?.[1]);
    expect(
      checkEnv(Config, { ...BASE, SUPABASE_URL: url, SUPABASE_SECRET_KEY: KEY }).SUPABASE_URL,
    ).toBe(url);
    expect(wranglerJsonc.slice(0, at)).not.toMatch(/"SUPABASE_URL"\s*:/);
    expect(wranglerJsonc).not.toMatch(/"SUPABASE_SECRET_KEY"\s*:/);
    // The workflow that sets the secret (D-206) names this project and this Worker.
    const ref = /^https:\/\/([a-z]{20})\.supabase\.co$/.exec(url ?? "")?.[1];
    expect(ref).toBeDefined();
    expect(keyWorkflow).toContain(`SUPABASE_PROJECT_REF: ${String(ref)}\n`);
    expect(keyWorkflow).toContain("WORKER_NAME: heydovo-vendor-service-staging\n");
    expect(wranglerJsonc.slice(at)).toContain('"name": "heydovo-vendor-service-staging"');
    expect(keyWorkflow).toContain("wrangler secret put SUPABASE_SECRET_KEY --env staging");
  });

  it("refuses one without the other, a publishable key, plain http outside local, or a path", () => {
    const bad = [
      { SUPABASE_URL: URL_ },
      { SUPABASE_URL: URL_, SUPABASE_SECRET_KEY: "sb_publishable_abcdefgh" },
      { SUPABASE_URL: "http://project.supabase.test", SUPABASE_SECRET_KEY: KEY },
      { SUPABASE_URL: `${URL_}/rest`, SUPABASE_SECRET_KEY: KEY },
    ];
    for (const extra of bad) {
      expect(() => checkEnv(Config, { ...BASE, ...extra })).toThrow(/SUPABASE_(URL|SECRET_KEY)/);
    }
    for (const extra of bad) {
      try {
        checkEnv(Config, { ...BASE, ...extra });
      } catch (error) {
        expect((error as Error).message).not.toContain("sb_");
      }
    }
  });
});
