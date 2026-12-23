import {
  catalogueQuotesMethods,
  EVENTS,
  userServiceEvents,
  vendorServiceEvents,
  WEB_ENTRYPOINT,
} from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import worker, {
  AdminApi,
  AgentOrchestratorApi,
  McpConnectorApi,
  OrderBookingApi,
  VendorPortalApi,
} from "../src/index";
import { CONSUMED, notActedOn, sentHere } from "../src/events";
import { uuidv7 } from "../src/lib/ids";
import wranglerText from "../wrangler.jsonc?raw";
import { HOME, key, meta } from "./helpers";

/**
 * One entrypoint per calling Worker, each exposing exactly the methods the contract lets that
 * caller use; the Worker's real configuration (no database, no vendor-service in tests) failing
 * closed.
 */
const EXPECTED: Record<string, readonly string[]> = {
  AgentOrchestratorApi: ["acceptQuote", "createQuoteRequest", "searchProducts", "searchServices"],
  McpConnectorApi: ["searchProducts", "searchServices"],
  OrderBookingApi: ["getProducts", "getService"],
  AdminApi: ["getRankingWeights"],
  VendorPortalApi: [
    "addImportPage",
    "addImportRows",
    "bulkUpload",
    "discardImport",
    "getImport",
    "getProductImages",
    "getVendorProduct",
    "getVendorService",
    "listImports",
    "listVendorProducts",
    "listVendorServices",
    "publishImport",
    "saveImportItem",
    "setProductStock",
    "startImport",
    "submitQuote",
    "uploadProductImage",
    "upsertProduct",
    "upsertService",
  ],
};
const CALLERS: Record<string, string> = {
  AgentOrchestratorApi: "agent-orchestrator",
  McpConnectorApi: "mcp-connector-service",
  OrderBookingApi: "order-booking-service",
  AdminApi: "admin-service",
};
const CLASSES = {
  AgentOrchestratorApi,
  McpConnectorApi,
  OrderBookingApi,
  AdminApi,
  VendorPortalApi,
};
type Name = keyof typeof catalogueQuotesMethods;
const ALL = Object.keys(catalogueQuotesMethods) as Name[];

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const stubs = exports as unknown as Record<string, Stub | undefined>;
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no stub for ${entrypoint}`);
  return await fn(input, meta());
}

describe("entrypoints", () => {
  it("each exposes exactly its own methods, each one its caller may call", () => {
    for (const [name, cls] of Object.entries(CLASSES)) {
      const own = Object.getOwnPropertyNames(cls.prototype)
        .filter((k) => k !== "constructor")
        .sort();
      expect(own).toEqual(EXPECTED[name]);
      for (const method of own) {
        const def = catalogueQuotesMethods[method as Name];
        if (name === "VendorPortalApi")
          expect(def.web?.entrypoint).toBe(WEB_ENTRYPOINT["vendor-portal"]);
        else expect(def.callers).toContain(CALLERS[name]);
      }
    }
  });

  it("every method is on some entrypoint, and every caller's methods are on its own", () => {
    const placed = new Set(Object.values(EXPECTED).flat());
    expect([...placed].sort()).toEqual([...ALL].sort());
    for (const method of ALL) {
      const def = catalogueQuotesMethods[method];
      for (const caller of def.callers) {
        const entry = Object.entries(CALLERS).find(([, c]) => c === caller)?.[0];
        expect(EXPECTED[entry ?? ""]).toContain(method);
      }
    }
  });

  it("refuses over RPC a method on an entrypoint it does not belong to", async () => {
    for (const entrypoint of Object.keys(EXPECTED)) {
      for (const method of ALL) {
        if (EXPECTED[entrypoint]?.includes(method)) continue;
        await expect(call(entrypoint, method, {})).rejects.toThrow(/does not implement/);
      }
    }
  });

  /** One hand-built batch through the queue handler (Cloudflare's own retries and dead-lettering are not run here). */
  async function take(messages: { body: unknown; attempts?: number }[], on: unknown = env) {
    const outcomes: string[] = [];
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void lines.push(String(line)));
    try {
      await worker.queue(
        {
          queue: "test",
          messages: messages.map(({ body, attempts = 1 }) => ({
            id: uuidv7(),
            timestamp: new Date(),
            body,
            attempts,
            ack: () => outcomes.push("ack"),
            retry: (o?: { delaySeconds?: number }) =>
              outcomes.push(`retry ${String(o?.delaySeconds)}`),
          })),
          ackAll: () => outcomes.push("ackAll"),
          retryAll: () => outcomes.push("retryAll"),
        } as never,
        on as never,
      );
    } finally {
      vi.restoreAllMocks();
    }
    return { outcomes, logs: lines.join("\n") };
  }
  const about = () => ({
    actor: { kind: "system" as const },
    correlationId: uuidv7(),
    idempotencyKey: key(),
  });
  const wire = (event: unknown) => JSON.parse(JSON.stringify(event)) as Record<string, unknown>;
  const approved = () =>
    wire(
      buildEnvelope(
        vendorServiceEvents["vendor.approved"],
        { data: { vendorId: uuidv7(), kind: "product", status: "approved" }, ...about() },
        () => Date.now(),
      ),
    );

  it("the queue handler: with no database an event waits longer each time; one that breaks its contract does not", async () => {
    // No database in tests, so a valid event fails: its four retries span over an hour, so an
    // outage of some minutes loses no store's status.
    const event = approved();
    const { outcomes, logs } = await take([
      ...[1, 2, 3, 4, 5].map((attempts) => ({ body: event, attempts })),
      { body: { type: "vendor.approved", data: {} }, attempts: 4 },
    ]);
    expect(outcomes).toEqual([
      "retry 30",
      "retry 150",
      "retry 750",
      "retry 3600",
      "retry 3600",
      "retry 30",
    ]);
    // Enough to find the event again in the dead-letter queue, and nothing of what it says.
    expect(logs).toContain("vendor.approved");
    expect(logs).toContain(String(event["id"]));
    expect(logs).not.toContain((event["data"] as { vendorId: string }).vendorId);
  });

  it("the queue handler: a bad configuration retries every message and says so", async () => {
    const { outcomes, logs } = await take([{ body: approved() }, { body: approved() }], {
      SERVICE_NAME: "catalogue-quotes-service",
      ENVIRONMENT: "nowhere",
      LOG_LEVEL: "info",
    });
    expect(outcomes).toEqual(["retry 30", "retry 30"]);
    expect(logs).toContain("event_failed");
  });

  it("the queue handler: an event sent here that changes nothing is acknowledged, an unknown one or one not sent here is not", async () => {
    const { outcomes } = await take([
      { body: { type: "settings.changed", data: {} } },
      { body: { type: "review.created", data: {} } },
      { body: { type: "order.confirmed", data: {} } },
      { body: { type: "no.such_event" } },
      { body: "not an envelope" },
    ]);
    expect(outcomes).toEqual(["ack", "ack", "retry 30", "retry 30", "retry 30"]);
  });

  it("the queue handler: user.closed is refused while the contract does not send it here", async () => {
    // It erases for good, so nothing but a listed sender's route may reach it. Once the contract
    // lists this service (docs/PENDING.md "Step 11") it is taken, and this test changes with it.
    expect(userServiceEvents["user.closed"].consumers).not.toContain("catalogue-quotes-service");
    const event = wire(
      buildEnvelope(
        userServiceEvents["user.closed"],
        {
          data: {
            userId: uuidv7(),
            mode: "delete",
            closedAt: new Date().toISOString(),
            erasureDueAt: new Date().toISOString(),
          },
          ...about(),
        },
        () => Date.now(),
      ),
    );
    const { outcomes, logs } = await take([{ body: event }]);
    expect(outcomes).toEqual(["retry 30"]);
    expect(logs).toContain("event_not_sent_here");
  });

  it("every event the contract sends here is handled or knowingly passed over", () => {
    const here = Object.values(EVENTS)
      .filter((def) => (def.consumers as readonly string[]).includes("catalogue-quotes-service"))
      .map((def) => def.type);
    const passed = here.filter((type) => notActedOn({ type }) !== undefined);
    expect([...passed].sort()).toEqual([
      "flag.changed",
      "review.created",
      "review.hidden",
      "settings.changed",
    ]);
    for (const type of here) {
      expect(sentHere({ type }), type).toBe(true);
      expect(passed.includes(type) !== (CONSUMED as readonly string[]).includes(type), type).toBe(
        true,
      );
    }
    for (const body of [{ type: "__proto__" }, { type: "user.closed" }, {}, "x", null]) {
      expect(sentHere(body)).toBe(false);
      expect(notActedOn(body)).toBeUndefined();
    }
  });

  it("reads its own inbox, local and staging, and gives up into its own dead-letter queue", () => {
    // The sender's half is vendor-service's test/publisher.test.ts: the same queue names.
    const json = wranglerText.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1");
    const config = JSON.parse(json) as { queues: unknown; env: { staging: { queues: unknown } } };
    for (const [at, queues] of [
      ["local", config.queues],
      ["staging", config.env.staging.queues],
    ] as const) {
      const inbox = `heydovo-${at}-catalogue-quotes-service`;
      expect(queues, at).toEqual({
        consumers: [
          {
            queue: inbox,
            max_batch_size: 10,
            max_retries: 4,
            dead_letter_queue: `${inbox}-dlq`,
          },
        ],
      });
    }
  });

  it("the default export serves health and the scheduled jobs, with no RPC methods", async () => {
    expect(Object.keys(worker).sort()).toEqual(["fetch", "queue", "scheduled"]);
    const health = await exports.default.fetch("https://catalogue.test/health");
    expect(await health.json()).toMatchObject({
      status: "ok",
      service: "catalogue-quotes-service",
    });
    expect((await exports.default.fetch("https://catalogue.test/other")).status).toBe(404);
  });
});

describe("the real configuration over RPC", () => {
  it("keeps the contract's error code across the RPC boundary", async () => {
    await expect(call("OrderBookingApi", "getProducts", { ids: ["nope"] })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      status: 400,
    });
  });

  it("the menu import, not built, answers UNAVAILABLE to the vendor portal", async () => {
    const actor = {
      kind: "vendor",
      id: uuidv7(),
      vendorId: uuidv7(),
      role: "owner",
      locationIds: [],
      vendorStatus: "approved",
      via: "portal",
    };
    await expect(
      call("VendorPortalApi", "getImport", { actor, importId: uuidv7() }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
  });

  it("fails closed without vendor-service or a database, logging no input", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    await expect(
      call("AgentOrchestratorApi", "searchProducts", {
        query: "secret stockfish",
        userPoint: HOME,
        fulfilment: "delivery",
        limit: 3,
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
    await expect(
      call("AgentOrchestratorApi", "createQuoteRequest", {
        userId: uuidv7(),
        vendorId: uuidv7(),
        description: "leaking under the sink",
        photoKeys: [],
        idempotencyKey: key(),
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(lines.join("\n")).not.toMatch(/stockfish|sink|49\.89/);
    vi.restoreAllMocks();
  });
});
