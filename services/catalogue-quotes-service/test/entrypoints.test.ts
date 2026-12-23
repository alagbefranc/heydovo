import { catalogueQuotesMethods, userServiceEvents, WEB_ENTRYPOINT } from "@heydovo/contracts";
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
import { uuidv7 } from "../src/lib/ids";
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
    "bulkUpload",
    "getProductImages",
    "getVendorProduct",
    "getVendorService",
    "listVendorProducts",
    "listVendorServices",
    "setProductStock",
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

  it("the queue handler: no database retries the event, a message breaking its contract goes to the DLQ", async () => {
    const outcomes: string[] = [];
    const message = (body: unknown) => ({
      id: uuidv7(),
      timestamp: new Date(),
      body,
      attempts: 1,
      ack: () => outcomes.push("ack"),
      retry: () => outcomes.push("retry"),
    });
    const event = JSON.parse(
      JSON.stringify(
        buildEnvelope(
          userServiceEvents["user.closed"],
          {
            data: {
              userId: uuidv7(),
              mode: "delete",
              closedAt: new Date().toISOString(),
              erasureDueAt: new Date().toISOString(),
            },
            actor: { kind: "system" },
            correlationId: uuidv7(),
            idempotencyKey: key(),
          },
          () => Date.now(),
        ),
      ),
    ) as unknown;
    const batch = {
      queue: "test",
      messages: [message(event), message({ type: "user.closed", data: {} })],
      ackAll: () => undefined,
      retryAll: () => undefined,
    };
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await worker.queue(batch as never, env);
    vi.restoreAllMocks();
    // No database in tests: the valid event waits; the broken one is retried into the DLQ too,
    // never acknowledged as done.
    expect(outcomes).toEqual(["retry", "retry"]);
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
