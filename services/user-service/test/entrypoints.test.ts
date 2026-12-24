import {
  USER_AGENT_ENTRYPOINT,
  USER_MESSAGING_ENTRYPOINT,
  USER_NOTIFICATION_ENTRYPOINT,
  USER_ORDER_BOOKING_ENTRYPOINT,
  USER_SECURITY_ENTRYPOINT,
  userServiceMethods,
  WEB_ENTRYPOINT,
} from "@heydovo/contracts";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import allowListJson from "../../../infra/bindings/allow-list.json?raw";
import worker, {
  AgentApi,
  AuthSecurityProfileApi,
  MessagingErasureApi,
  NotificationEmailApi,
  OrderBookingApi,
  SecurePagesApi,
} from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { key, meta } from "./helpers";

/**
 * The entrypoints infra/bindings/allow-list.json lists for user-service, each bound by its one
 * caller and exposing only methods the contract lets that caller use; the Worker's real
 * configuration (no database in tests) failing closed.
 */
const EXPECTED: Record<string, readonly string[]> = {
  // D-128 item 2: exactly what agent-orchestrator needs for onboarding and the profile.
  AgentApi: [
    "addAddress",
    "createPending",
    "getByBsuid",
    "getByPhone",
    "getOnboarding",
    "listAddresses",
    "setDefaultAddress",
    "setOnboardingStep",
    "updateProfile",
  ],
  AuthSecurityProfileApi: [
    "confirmEmailAddress",
    "getByBsuid",
    "getById",
    "getByPhone",
    "removeEmailAddress",
    "saveEmailAddress",
  ],
  // D-119 item 2: the number a closed account's open delete request holds, and nothing else.
  MessagingErasureApi: ["getErasureTarget"],
  NotificationEmailApi: ["getSecurityEmail"],
  // D-131 item 1, D-133: the courier's contact (name and phone only) and the order's one address.
  OrderBookingApi: ["getCourierContact", "getDeliveryAddress"],
  SecurePagesApi: ["closeAccount", "exportData", "recordConsent"],
};
const CALLERS: Record<string, string> = {
  AgentApi: "agent-orchestrator",
  AuthSecurityProfileApi: "auth-security-service",
  MessagingErasureApi: "messaging-gateway",
  NotificationEmailApi: "notification-service",
  OrderBookingApi: "order-booking-service",
  SecurePagesApi: "api-gateway",
};
const CLASSES = {
  AgentApi,
  AuthSecurityProfileApi,
  MessagingErasureApi,
  NotificationEmailApi,
  OrderBookingApi,
  SecurePagesApi,
};
const ALL_METHODS = Object.keys(userServiceMethods);
type Name = keyof typeof userServiceMethods;

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const stubs = exports as unknown as Record<string, Stub | undefined>;
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no stub for ${entrypoint}`);
  return await fn(input, meta());
}

describe("entrypoints", () => {
  it("are the contract's names and exactly the allow-list's rows, each bound by its one caller", () => {
    expect(USER_SECURITY_ENTRYPOINT).toBe("AuthSecurityProfileApi");
    expect(USER_AGENT_ENTRYPOINT.name).toBe("AgentApi");
    expect([...USER_AGENT_ENTRYPOINT.methods].sort()).toEqual(EXPECTED["AgentApi"]);
    expect(USER_ORDER_BOOKING_ENTRYPOINT.name).toBe("OrderBookingApi");
    expect([...USER_ORDER_BOOKING_ENTRYPOINT.methods]).toEqual(EXPECTED["OrderBookingApi"]);
    expect(USER_NOTIFICATION_ENTRYPOINT).toBe("NotificationEmailApi");
    expect(USER_MESSAGING_ENTRYPOINT.name).toBe("MessagingErasureApi");
    expect([...USER_MESSAGING_ENTRYPOINT.methods]).toEqual(EXPECTED["MessagingErasureApi"]);
    expect(WEB_ENTRYPOINT["secure-pages"]).toBe("SecurePagesApi");
    const allow = JSON.parse(allowListJson) as {
      guarded: Record<string, Record<string, string[]>>;
    };
    const rows = allow.guarded["user-service"] ?? {};
    expect(Object.keys(rows).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const [name, caller] of Object.entries(CALLERS)) expect(rows[name]).toEqual([caller]);
  });

  it("each exposes exactly its own methods, each one its caller may call", () => {
    for (const [name, cls] of Object.entries(CLASSES)) {
      const own = Object.getOwnPropertyNames(cls.prototype)
        .filter((k) => k !== "constructor")
        .sort();
      expect(own).toEqual(EXPECTED[name]);
      for (const method of own) {
        const def = userServiceMethods[method as Name];
        if (name === "SecurePagesApi") expect(def.web?.entrypoint).toBe("SecurePagesApi");
        else expect(def.callers).toContain(CALLERS[name]);
      }
      for (const method of ALL_METHODS) {
        expect(method in cls.prototype).toBe(EXPECTED[name]?.includes(method));
      }
    }
  });

  it("every web-facing method is on SecurePagesApi", () => {
    const web = ALL_METHODS.filter((m) => userServiceMethods[m as Name].web !== undefined).sort();
    expect(web).toEqual(EXPECTED["SecurePagesApi"]);
  });

  it("refuses over RPC a method on an entrypoint it does not belong to", async () => {
    for (const entrypoint of Object.keys(EXPECTED)) {
      for (const method of ALL_METHODS) {
        if (EXPECTED[entrypoint]?.includes(method)) continue;
        await expect(call(entrypoint, method, {})).rejects.toThrow(/does not implement/);
      }
    }
  });

  it("the default export serves HTTP, the queues and the daily job, with no RPC methods", async () => {
    expect(Object.keys(worker).sort()).toEqual(["fetch", "queue", "scheduled"]);
    await expect(call("default", "getById", { userId: uuidv7() })).rejects.toThrow();
    const health = await exports.default.fetch("https://user-service.test/health");
    expect(await health.json()).toMatchObject({ status: "ok", service: "user-service" });
    expect((await exports.default.fetch("https://user-service.test/other")).status).toBe(404);
  });
});

describe("the real configuration over RPC", () => {
  it("keeps the contract's error code across the RPC boundary", async () => {
    await expect(
      call("AuthSecurityProfileApi", "getById", { userId: "not-a-uuid" }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      status: 400,
    });
  });

  it("a daily job that fails fails the cron run too, so Cloudflare shows it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    // No database in these tests: every step fails.
    await expect(
      worker.scheduled(
        { scheduledTime: Date.now(), cron: "41 4 * * *", noRetry: () => undefined },
        env,
      ),
    ).rejects.toThrow("daily job failed: erase_own, overdue, purge_emails");
    vi.restoreAllMocks();
  });

  it("fails closed when the database cannot be reached, logging no input", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    await expect(
      call("AuthSecurityProfileApi", "getByPhone", { phoneE164: "+12045550142" }),
    ).rejects.toMatchObject({
      code: "UNAVAILABLE",
      status: 503,
    });
    await expect(
      call("AuthSecurityProfileApi", "saveEmailAddress", {
        userId: uuidv7(),
        pendingId: uuidv7(),
        email: "ada@example.com",
        idempotencyKey: key(),
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(lines.join("\n")).not.toMatch(/5550142|example\.com/);
    vi.restoreAllMocks();
  });
});
