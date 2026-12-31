import {
  authSecurityEvents,
  WALLET_ENTRYPOINTS,
  WALLET_MONEY_METHODS,
  walletPaymentsMethods,
} from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import allowListJson from "../../../infra/bindings/allow-list.json?raw";
import wranglerText from "../wrangler.jsonc?raw";
import worker, {
  AdminApi,
  AgentApi,
  AgentReadApi,
  OrderBookingApi,
  SecurePagesApi,
  UserServiceApi,
  VendorPortalApi,
} from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { approvalId as newApprovalId, key, meta } from "./helpers";

/**
 * The allowed-caller table (services/wallet-payments-service/CLAUDE.md, docs/AUTH.md §6): each
 * entrypoint is a row of infra/bindings/allow-list.json and of WALLET_ENTRYPOINTS, exposes exactly
 * its own methods and nothing inherited, none the agent or the MCP connector binds moves money,
 * and the default export has no RPC methods. Then the real configuration failing closed.
 */
const CLASSES = {
  OrderBookingApi,
  AdminApi,
  AgentReadApi,
  AgentApi,
  UserServiceApi,
  SecurePagesApi,
  VendorPortalApi,
};
type Name = keyof typeof WALLET_ENTRYPOINTS;
const NAMES = Object.keys(WALLET_ENTRYPOINTS) as Name[];
const ALL_METHODS = Object.keys(walletPaymentsMethods);

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const stubs = exports as unknown as Record<string, Stub | undefined>;
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no stub for ${entrypoint}`);
  return await fn(input, meta());
}

describe("entrypoints (the allowed-caller table)", () => {
  it("are exactly the allow-list's rows, each bound by the contract's callers", () => {
    const allow = JSON.parse(allowListJson) as {
      guarded: Record<string, Record<string, string[]>>;
    };
    const rows = allow.guarded["wallet-payments-service"] ?? {};
    expect(Object.keys(rows).sort()).toEqual([...NAMES].sort());
    expect(Object.keys(CLASSES).sort()).toEqual([...NAMES].sort());
    for (const name of NAMES) expect(rows[name]).toEqual([...WALLET_ENTRYPOINTS[name].boundBy]);
  });

  it("each exposes exactly its own methods, nothing inherited, each one its callers may call", () => {
    for (const name of NAMES) {
      const cls = CLASSES[name];
      const own = Object.getOwnPropertyNames(cls.prototype)
        .filter((k) => k !== "constructor")
        .sort();
      expect(own, name).toEqual([...WALLET_ENTRYPOINTS[name].methods].sort());
      // Composition, not inheritance: the parent is the runtime's WorkerEntrypoint, nothing of ours.
      const parent = Object.getPrototypeOf(cls.prototype) as object;
      expect(Object.getOwnPropertyNames(parent).filter((k) => ALL_METHODS.includes(k))).toEqual([]);
      for (const method of ALL_METHODS) {
        expect(method in cls.prototype, `${name}.${method}`).toBe(
          (WALLET_ENTRYPOINTS[name].methods as readonly string[]).includes(method),
        );
      }
      for (const method of own) {
        const callers = walletPaymentsMethods[method as keyof typeof walletPaymentsMethods]
          .callers as readonly string[];
        // api-gateway calls on behalf of the web apps; the contract names it or the web route.
        for (const caller of WALLET_ENTRYPOINTS[name].boundBy) {
          if (caller === "api-gateway") continue;
          expect(callers, `${name}.${method}`).toContain(caller);
        }
      }
    }
  });

  it("nothing the agent or the MCP connector binds moves money", () => {
    for (const name of NAMES) {
      const bound = WALLET_ENTRYPOINTS[name].boundBy as readonly string[];
      if (!bound.includes("agent-orchestrator") && !bound.includes("mcp-connector-service"))
        continue;
      for (const method of WALLET_ENTRYPOINTS[name].methods) {
        expect((WALLET_MONEY_METHODS as readonly string[]).includes(method), method).toBe(false);
      }
    }
  });

  it("refuses over RPC a method on an entrypoint it does not belong to", async () => {
    for (const name of NAMES) {
      for (const method of ALL_METHODS) {
        if ((WALLET_ENTRYPOINTS[name].methods as readonly string[]).includes(method)) continue;
        await expect(call(name, method, {})).rejects.toThrow(/does not implement/);
      }
    }
  });

  it("the default export serves HTTP and the daily job, with no RPC methods", async () => {
    expect(Object.keys(worker).sort()).toEqual(["fetch", "queue", "scheduled"]);
    await expect(call("default", "hold", {})).rejects.toThrow();
    const health = await exports.default.fetch("https://wallet.test/health");
    expect(await health.json()).toMatchObject({ status: "ok", service: "wallet-payments-service" });
    expect((await exports.default.fetch("https://wallet.test/other")).status).toBe(404);
    expect((await exports.default.fetch("https://wallet.test/webhooks/stripe")).status).toBe(405);
  });

  it("the queue takes only security.block_set from auth-security's lane; anything else is retried (D-152)", async () => {
    const outcomes: string[] = [];
    const message = (body: unknown) => ({
      id: uuidv7(),
      timestamp: new Date(),
      attempts: 1,
      body,
      ack: () => outcomes.push("ack"),
      retry: () => outcomes.push("retry"),
    });
    const lane = "heydovo-local-wallet-payments-service-from-auth-security";
    const batch = (queue: string, bodies: unknown[]) =>
      ({
        queue,
        messages: bodies.map(message),
        retryAll: () => undefined,
        ackAll: () => undefined,
      }) as unknown as MessageBatch;
    await worker.queue(
      batch("heydovo-local-wallet-payments-service", [{ type: "security.block_set" }]),
      env,
    );
    await worker.queue(batch(lane, [{ type: "user.closed" }, null]), env);
    expect(outcomes).toEqual(["retry", "retry", "retry"]);
  });

  it("on staging's queue names too: the freeze lane's event is handled; on any other queue it is retried (D-152, D-164)", async () => {
    const outcomes: string[] = [];
    // A block the wallet ignores (a SIM-change block, not a freeze), so the handler answers
    // without the database: ack means it reached the handler, retry that the lane rule refused it.
    const event = buildEnvelope(
      authSecurityEvents["security.block_set"],
      {
        data: { subjectType: "user", subjectId: uuidv7(), kind: "sim_change" },
        correlationId: uuidv7(),
        idempotencyKey: uuidv7(),
        actor: { kind: "system" },
      },
      () => Date.now(),
    );
    const deliver = (queue: string) =>
      worker.queue(
        {
          queue,
          messages: [
            {
              id: uuidv7(),
              timestamp: new Date(),
              attempts: 1,
              body: event,
              ack: () => outcomes.push(`ack ${queue}`),
              retry: () => outcomes.push(`retry ${queue}`),
            },
          ],
          retryAll: () => undefined,
          ackAll: () => undefined,
        } as unknown as MessageBatch,
        env,
      );
    const queues = [
      "heydovo-staging-wallet-payments-service-from-auth-security",
      // The wallet's inbox, another receiver's lane from auth-security, a lane from the wallet.
      "heydovo-staging-wallet-payments-service",
      "heydovo-staging-user-service-from-auth-security",
      "heydovo-staging-user-service-from-wallet",
    ];
    for (const queue of queues) await deliver(queue);
    expect(outcomes).toEqual([
      `ack ${queues[0]}`,
      `retry ${queues[1]}`,
      `retry ${queues[2]}`,
      `retry ${queues[3]}`,
    ]);
  });

  it("wrangler.jsonc consumes auth-security's lane locally and on staging, into the wallet's own dead-letter queue, and no other queue (D-058, D-152)", () => {
    const consumed = [...wranglerText.matchAll(/"queue": "([^"]+)",\s*"max_batch_size"/g)].map(
      (m) => m[1],
    );
    expect(consumed).toEqual([
      "heydovo-local-wallet-payments-service-from-auth-security",
      "heydovo-staging-wallet-payments-service-from-auth-security",
    ]);
    for (const envName of ["local", "staging"]) {
      expect(wranglerText).toMatch(
        new RegExp(
          `"queue": "heydovo-${envName}-wallet-payments-service-from-auth-security",\\s*"max_batch_size": 10,\\s*"max_retries": 4,\\s*"dead_letter_queue": "heydovo-${envName}-wallet-payments-service-dlq",\\s*\\}`,
        ),
      );
    }
    // Each environment's `queues` block has exactly one consumer list.
    expect([...wranglerText.matchAll(/"consumers": \[/g)]).toHaveLength(2);
  });
});

describe("the real configuration over RPC", () => {
  it("keeps the contract's error code across the RPC boundary", async () => {
    await expect(call("OrderBookingApi", "hold", { userId: "not-a-uuid" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      status: 400,
    });
  });

  it("an unsigned webhook is refused before anything is read", async () => {
    const res = await exports.default.fetch("https://wallet.test/webhooks/stripe", {
      method: "POST",
      body: JSON.stringify({ id: "evt_1", type: "charge.refunded" }),
    });
    expect(res.status).toBe(400);
  });

  it("the vendor's reads over RPC: a manager refused the statement, the payouts and the payout set-up; no zone without vendor-service", async () => {
    const actor = {
      kind: "vendor",
      id: uuidv7(),
      vendorId: uuidv7(),
      role: "manager",
      locationIds: [],
      vendorStatus: "approved",
      via: "portal",
    };
    const period = { from: "2026-12-01", to: "2026-12-31" };
    for (const [method, input] of [
      ["getVendorStatement", { actor, period, format: "json" }],
      ["listVendorPayouts", { actor }],
      ["getPayoutSetup", { actor }],
    ] as const) {
      await expect(call("VendorPortalApi", method, input)).rejects.toMatchObject({
        code: "FORBIDDEN",
        status: 403,
      });
    }
    await expect(
      call("VendorPortalApi", "getVendorEarnings", { actor, period }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
  });

  it("wrangler.jsonc binds vendor-service's WalletApi, and only that, locally and on staging", () => {
    expect(
      [
        ...wranglerText.matchAll(
          /"service": "heydovo-vendor-service([^"]*)",\s*"entrypoint": "([^"]+)"/g,
        ),
      ].map((m) => [m[1], m[2]]),
    ).toEqual([
      ["", "WalletApi"],
      ["-staging", "WalletApi"],
    ]);
  });

  it("fails closed when auth-security cannot answer: no hold, nothing logged of the input", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const approvalId = newApprovalId();
    const refId = uuidv7();
    await expect(
      call("OrderBookingApi", "hold", {
        userId: uuidv7(),
        refType: "order",
        refId,
        amountCents: 4321,
        approvalId,
        idempotencyKey: key(),
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(lines.join("\n")).not.toContain(approvalId);
    expect(lines.join("\n")).not.toContain(refId);
    vi.restoreAllMocks();
  });
});
