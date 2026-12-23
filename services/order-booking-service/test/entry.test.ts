import {
  ORDER_BOOKING_MCP_ENTRYPOINT,
  orderBookingMcpMethods,
  orderBookingMethods,
} from "@heydovo/contracts";
import { MCP_DOOR_FIXTURES } from "@heydovo/contracts/fixtures";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import worker, {
  AdminApi,
  AgentApi,
  McpApi,
  SecurePagesApi,
  VendorPortalApi,
  WebApi,
} from "../src/index";
import { key, LOCATION, meta, must, refusal, staff } from "./helpers";

/** An entrypoint's own methods, sorted. */
const methodsOf = (door: { prototype: object }) =>
  Object.getOwnPropertyNames(door.prototype)
    .filter((n) => n !== "constructor")
    .sort();

/** The deployed Worker's minute cron: the sweep on the Postgres store, every minute. */
describe("the cron", () => {
  it("runs the sweep on the store; with the database unreachable it logs and returns", async () => {
    // No database listens at wrangler.jsonc's local address in this run (test/pg has a real one).
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const controller = { cron: "* * * * *", scheduledTime: Date.now(), noRetry: () => undefined };
    await expect(worker.scheduled(controller, env)).resolves.toBeUndefined();
    expect(logs.mock.calls.flat().join("\n")).toContain("sweep failed");
    logs.mockRestore();
  });
});

/** markSummaryShown is the agent's code's alone (D-128 item 2): never on Meta Muse's door. */
describe("the entrypoints", () => {
  it("markSummaryShown is on AgentApi only", () => {
    expect(typeof AgentApi.prototype.markSummaryShown).toBe("function");
    for (const door of [McpApi, AdminApi, WebApi]) {
      expect("markSummaryShown" in door.prototype).toBe(false);
    }
  });

  it("updateBookingStatus is on the vendor doors only: AgentApi (text) and WebApi (portal)", () => {
    for (const door of [AgentApi, WebApi]) {
      expect(typeof door.prototype.updateBookingStatus).toBe("function");
    }
    for (const door of [McpApi, AdminApi, SecurePagesApi]) {
      expect("updateBookingStatus" in door.prototype).toBe(false);
    }
  });

  it("the final price (order-booking C): the pro's on the vendor doors, the link on AgentApi, the page's on SecurePagesApi", () => {
    for (const door of [AgentApi, WebApi]) {
      expect(typeof door.prototype.submitFinalQuote).toBe("function");
    }
    for (const door of [McpApi, AdminApi, SecurePagesApi]) {
      expect("submitFinalQuote" in door.prototype).toBe(false);
    }
    expect(typeof AgentApi.prototype.getFinalQuoteLink).toBe("function");
    for (const door of [McpApi, AdminApi, WebApi, SecurePagesApi]) {
      expect("getFinalQuoteLink" in door.prototype).toBe(false);
    }
    for (const m of ["getFinalQuote", "answerFinalQuote"] as const) {
      expect(typeof SecurePagesApi.prototype[m]).toBe("function");
      for (const door of [AgentApi, McpApi, AdminApi, WebApi]) {
        expect(m in door.prototype).toBe(false);
      }
    }
  });

  it("VendorPortalApi has exactly the contract's vendor-portal methods (D-199)", () => {
    const portal = Object.values(orderBookingMethods)
      .filter((m) => m.web?.entrypoint === "VendorPortalApi")
      .map((m) => m.name)
      .sort();
    expect(portal.length).toBeGreaterThan(0);
    expect(methodsOf(VendorPortalApi)).toEqual(portal);
  });

  it("AgentApi and WebApi keep their methods (D-199 adds a door, changes none)", () => {
    expect(methodsOf(AgentApi)).toEqual(
      [
        "accept",
        "cancel",
        "createBookingDraft",
        "createDraft",
        "chooseOverCapOption",
        "decline",
        "getFinalQuoteLink",
        "getStatus",
        "getTrackLink",
        "markReady",
        "markSummaryShown",
        "proposeSubstitution",
        "requestBookingConfirmation",
        "requestConfirmation",
        "requestExtraConfirmation",
        "submitFinalQuote",
        "switchFulfilment",
        "updateBookingStatus",
        "updateDraft",
        "verifyPickupCode",
      ].sort(),
    );
    expect(methodsOf(WebApi)).toEqual(
      [
        "accept",
        "decline",
        "getStatus",
        "listVendorOrders",
        "markReady",
        "proposeSubstitution",
        "submitFinalQuote",
        "updateBookingStatus",
        "verifyPickupCode",
      ].sort(),
    );
  });

  it("getTrackLink is on AgentApi only (D-153: callers agent-orchestrator)", () => {
    expect(typeof AgentApi.prototype.getTrackLink).toBe("function");
    for (const door of [McpApi, AdminApi, WebApi, SecurePagesApi]) {
      expect("getTrackLink" in door.prototype).toBe(false);
    }
  });
});

/**
 * VendorPortalApi takes only a vendor actor through the portal (D-199), as api-gateway builds it
 * from a vendor session: any other actor is refused (VALIDATION_FAILED) before anything is read.
 */
describe("VendorPortalApi's actor", () => {
  const door = () => new VendorPortalApi(createExecutionContext(), env);
  const customer = { kind: "user", id: "00000000-0000-7000-8000-0000000000a1", via: "sms" };
  const agent = { kind: "agent", service: "agent-orchestrator" };
  const staffMember = {
    kind: "staff",
    id: "00000000-0000-7000-8000-0000000000a9",
    role: "owner",
    via: "admin_portal",
  };
  const byText = staff(undefined, "sms");
  const ref = "D123456";

  /**
   * One well-formed call of each method, so only the actor can make it invalid; each refusal caught
   * at once (never an unhandled rejection while another is awaited).
   */
  const everyMethod = (actor: unknown) => {
    const d = door();
    return [
      d.listVendorOrders({ actor, page: {} }, meta()),
      d.listVendorBookings({ actor, page: {} }, meta()),
      d.accept({ ref, actor, idempotencyKey: key() }, meta()),
      d.decline({ ref, reason: "closing_soon", actor, idempotencyKey: key() }, meta()),
      d.proposeSubstitution(
        { ref, productId: LOCATION, substituteProductId: null, actor, idempotencyKey: key() },
        meta(),
      ),
      d.markReady({ ref, actor, idempotencyKey: key() }, meta()),
      d.verifyPickupCode({ ref, pickupCode: "AB23CD", actor, idempotencyKey: key() }, meta()),
      d.updateBookingStatus(
        { ref: "B123456", status: "STARTED", actor, idempotencyKey: key() },
        meta(),
      ),
      d.submitFinalQuote(
        { ref: "B123456", finalAmountCents: 5000, actor, idempotencyKey: key() },
        meta(),
      ),
    ].map((call) => refusal(call));
  };

  it("lets a portal vendor through on every method (no database here: never VALIDATION_FAILED)", async () => {
    const owner = { ...staff(), role: "owner", locationIds: [] };
    for (const call of everyMethod(owner)) {
      expect((await call).code).not.toBe("VALIDATION_FAILED");
    }
  });

  for (const [label, actor] of [
    ["a customer", customer],
    ["the agent", agent],
    ["Hey Dovo staff", staffMember],
    ["a vendor by text", byText],
    ["no actor", undefined],
  ] as const) {
    it(`refuses ${label} on every method`, async () => {
      const calls = everyMethod(actor);
      for (const call of calls) expect((await call).code).toBe("VALIDATION_FAILED");
    });
  }

  it("listVendorBookings, not built yet, answers UNAVAILABLE to a portal vendor", async () => {
    const owner = { ...staff(), role: "owner", locationIds: [] };
    expect(
      (await refusal(door().listVendorBookings({ actor: owner, page: {} }, meta()))).code,
    ).toBe("UNAVAILABLE");
  });
});

/**
 * Meta Muse's door is not built (docs/ALGORITHMS.md §24): the code behind the plain methods never
 * checks whose order a call names, so the door reaches none of it. It is closed, not missing: each
 * method the contract gives the connector answers UNAVAILABLE.
 */
describe("McpApi, Meta Muse's door, is closed until it is built", () => {
  /** The door over an env and a context that note every use of them. */
  function watched() {
    const used: string[] = [];
    const note = <T extends object>(target: T, label: string): T =>
      new Proxy(target, {
        get(of, name) {
          used.push(`${label}.${String(name)}`);
          return Reflect.get(of, name) as unknown;
        },
      });
    const ctx = createExecutionContext();
    const waits = vi.spyOn(ctx, "waitUntil");
    const door = new McpApi(ctx, note(env, "env")) as unknown as Record<
      string,
      (input: unknown, meta: unknown) => Promise<unknown>
    >;
    used.length = 0; // whatever the runtime reads to build the class
    return { door, used, waits };
  }
  const examples = MCP_DOOR_FIXTURES["order-booking-service"] ?? {};
  afterEach(() => vi.restoreAllMocks());

  it("has exactly the connector's methods: no over-cap choice, no extra payment", () => {
    expect(methodsOf(McpApi)).toEqual([...ORDER_BOOKING_MCP_ENTRYPOINT.methods].sort());
  });

  for (const name of ORDER_BOOKING_MCP_ENTRYPOINT.methods) {
    it(`${name}: a valid call is UNAVAILABLE; no setting, binding or database is read`, async () => {
      const { door, used, waits } = watched();
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const valid = examples[name]?.input.valid ?? [];
      expect(valid.length).toBeGreaterThan(0);
      for (const input of valid) {
        expect(orderBookingMcpMethods[name].input.safeParse(input).success).toBe(true);
        expect((await refusal(must(door[name])(input, meta()))).code).toBe("UNAVAILABLE");
      }
      for (const input of examples[name]?.input.invalid ?? [])
        expect((await refusal(must(door[name])(input, meta()))).code).toBe("VALIDATION_FAILED");
      expect((await refusal(must(door[name])(valid[0], {}))).code).toBe("VALIDATION_FAILED");
      expect(used).toEqual([]);
      expect(waits).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    });
  }
});
