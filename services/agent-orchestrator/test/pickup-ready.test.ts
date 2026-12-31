import { orderBookingEvents, render, SETTINGS_DEFAULTS, TEMPLATES } from "@heydovo/contracts";
import { buildEnvelope, RpcError } from "@heydovo/sdk";
import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConversationDO } from "../src/conversation";
import handler from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { servicesFrom } from "../src/services";
import { keepPrice, newState } from "../src/state";
import type { ConversationState } from "../src/state";
import { rememberRef, runTool } from "../src/tools";
import type { ToolContext } from "../src/tools";
import type { UserProfile } from "../src/types";
import { holdLabel, parseUpdate, updateFor } from "../src/updates";
import type { StatusFacts, UpdateEvent } from "../src/updates";
import { silentLog } from "./helpers";
import wrangler from "../wrangler.jsonc?raw";

/**
 * "Your order is ready" for a pickup (D-250): one text per event with the store's address and the
 * pickup code, behind PICKUP_READY_ENABLED. The code goes in that text and nowhere else: never a
 * log, this object's storage, the model's history, or our dead-letter queue.
 */

/** Made up, in the contract's format; searched for in everything the service keeps or logs. */
const CODE = "K7Q2M9";
const ORDER = "0193a4b2-0000-7000-8000-0000000000d1";
const LOCATION = "0193a4b2-0000-7000-8000-0000000000f1";
const VENDOR = "0193a4b2-0000-7000-8000-0000000000f2";
const OWNER = "0193a4b2-0000-7000-8000-0000000000a1";
const HOLD_MS = SETTINGS_DEFAULTS.pickupHoldMinutes * 60_000;
/** 4 p.m. in Toronto. */
const NOW = Date.parse("2026-12-04T21:00:00Z");

const readyEvent = (data: Record<string, unknown> = {}, readyAt = Date.now()) =>
  buildEnvelope(orderBookingEvents["order.ready"], {
    data: {
      orderId: ORDER,
      ref: "P4821",
      readyAt: new Date(readyAt).toISOString(),
      fulfilment: "pickup",
      pickupCode: CODE,
      ...data,
    },
    actor: { kind: "system" },
    correlationId: uuidv7(),
    idempotencyKey: `${ORDER}:ready`,
  } as never);

const parsed = (body: unknown): UpdateEvent => {
  const event = parseUpdate(body);
  if (event === undefined || "invalid" in event) throw new Error("not an update");
  return event;
};

const FACTS: StatusFacts = {
  vendorName: "Real Store",
  status: "READY_FOR_PICKUP",
  fulfilment: "pickup",
};
const PLACE = {
  vendorId: VENDOR,
  locationId: LOCATION,
  displayName: "Real Store",
  address: {
    line1: "120 Osborne St",
    line2: "Unit 4",
    city: "Winnipeg",
    province: "MB",
    postalCode: "R3L 1Y5",
    country: "CA",
  },
};

describe("order.ready as a text (src/updates.ts)", () => {
  const facts = {
    ...FACTS,
    pickup: { address: "120 Osborne St, Unit 4, Ottawa", zone: "America/Toronto" },
  };
  const at = (
    over: Partial<StatusFacts> = {},
    data = {},
    now = NOW,
    locale: "en" | "fr" = "en",
  ) => {
    const update = updateFor(
      parsed(readyEvent(data, NOW)),
      { ...facts, ...over },
      "P4821",
      now,
      locale,
    );
    return update === undefined
      ? undefined
      : render(TEMPLATES[update.key] as Parameters<typeof render>[0], locale, update.vars as never)
          .text;
  };

  it("names the store, its address, the code and when the hold ends, in English and French", () => {
    expect(at()).toBe(
      `Order P4821 is ready at Real Store, 120 Osborne St, Unit 4, Ottawa. Show this code at the counter: ${CODE}. Please pick it up by 6:00 pm.`,
    );
    expect(at({}, {}, NOW, "fr")).toBe(
      `La commande P4821 est prête chez Real Store, 120 Osborne St, Unit 4, Ottawa. Montrez ce code au comptoir : ${CODE}. Merci de la récupérer avant 18 h 00.`,
    );
  });

  it("a hold that ends after midnight names the day", () => {
    // 11:30 p.m. Friday in Toronto; the hold ends at 1:30 a.m. Saturday.
    const now = Date.parse("2026-12-05T04:30:00Z");
    const end = new Date(now + HOLD_MS).toISOString();
    expect(holdLabel(end, "America/Toronto", "en", now)).toBe("1:30 am tomorrow");
    expect(holdLabel(end, "America/Toronto", "fr", now)).toBe("demain, 1 h 30");
  });

  it("a delivery order gets nothing: its driver's pick-up is told instead (delivery.picked_up)", () => {
    expect(at({ status: "READY", fulfilment: "delivery" }, { fulfilment: "delivery" })).toBe(
      undefined,
    );
  });

  it("no code in the event: nothing, never a text that promises one", () => {
    expect(at({}, { pickupCode: undefined })).toBeUndefined();
  });

  it.each(["PICKED_UP_BY_CUSTOMER", "COMPLETED", "CANCELLED", "UNCLAIMED", "PREPARING", "READY"])(
    "an order that is %s now gets nothing",
    (status) => {
      expect(at({ status })).toBeUndefined();
    },
  );

  it("once the pickup hold has passed, nothing is sent", () => {
    expect(at({}, {}, NOW + HOLD_MS - 60_000)).toContain(CODE);
    expect(at({}, {}, NOW + HOLD_MS)).toBeUndefined();
  });

  it("without the store's address there is nothing to send", () => {
    expect(updateFor(parsed(readyEvent({}, NOW)), FACTS, "P4821", NOW, "en")).toBeUndefined();
  });
});

const holder: UserProfile = {
  userId: OWNER,
  language: "en",
  status: "active",
  onboardingStep: "ACTIVE",
  verifiedAt: new Date(NOW - 86_400_000).toISOString(),
  frozen: false,
};

/** A conversation that ordered from LOCATION, its sends read here and vendor-service a stand-in. */
async function conversation(phone: string, over: Partial<ConversationState> = {}) {
  const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
  const sent: { idempotencyKey: string; text: string }[] = [];
  const asked: string[] = [];
  const failures = { send: 0, vendor: [] as Error[], address: PLACE.address as object };
  await runInDurableObject(stub, async (instance: ConversationDO, ctx) => {
    const state: ConversationState = { ...newState(), userId: OWNER, ...over };
    rememberRef(state, ORDER, { refType: "order", ref: "P4821", locationId: LOCATION });
    if (over.refs !== undefined) state.refs = over.refs;
    await ctx.storage.put("phone", phone);
    await ctx.storage.put("state", state);
    const self = instance as unknown as { env: Env };
    self.env = {
      ...self.env,
      USER_SERVICE: { getByPhone: () => Promise.resolve(holder) },
      VENDOR_SERVICE: {
        getPickupLocation: (input: { locationId: string }) => {
          asked.push(input.locationId);
          const failure = failures.vendor.shift();
          return failure === undefined
            ? Promise.resolve({ ...PLACE, address: failures.address })
            : Promise.reject(failure);
        },
      },
      TO_MESSAGING_GATEWAY: {
        send: (m: { idempotencyKey: string; data: { text: string } }) => {
          if (failures.send > 0) {
            failures.send -= 1;
            return Promise.reject(new Error("queue down"));
          }
          sent.push({ idempotencyKey: m.idempotencyKey, text: m.data.text });
          return Promise.resolve();
        },
      },
    } as unknown as Env;
  });
  const everything = () =>
    runInDurableObject(stub, async (_i: ConversationDO, ctx) =>
      JSON.stringify([...(await ctx.storage.list()).entries()]),
    );
  const edit = (change: (state: ConversationState) => void) =>
    runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
      const state = await ctx.storage.get<ConversationState>("state");
      if (state === undefined) throw new Error("no state");
      change(state);
      await ctx.storage.put("state", state);
    });
  const notify = (body: unknown, facts: StatusFacts = FACTS, ownerId = OWNER) =>
    stub.notify({ event: parsed(body), ref: "P4821", facts, ownerId });
  return { stub, sent, asked, failures, everything, edit, notify };
}

afterEach(() => {
  vi.restoreAllMocks();
});

const logged = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map((call) => String(call[0])).join("\n");

describe("order.ready in the conversation (src/conversation.ts)", () => {
  it("texts the store's address with its unit line and the code, once per event, past `recent` too", async () => {
    const logs = vi.spyOn(console, "log");
    const c = await conversation("+16135550421");
    const event = readyEvent();
    expect(await c.notify(event)).toBe("sent");
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]?.idempotencyKey).toBe(`ao-ev-${event.id}:out0`);
    expect(c.sent[0]?.text).toContain("ready at Real Store, 120 Osborne St, Unit 4, Winnipeg.");
    expect(c.sent[0]?.text).toContain(`Show this code at the counter: ${CODE}.`);
    expect(c.asked).toEqual([LOCATION]);

    expect(await c.notify(event)).toBe("duplicate");
    // 50 other messages later the event is still known.
    await c.edit((s) => (s.recent = []));
    expect(await c.notify(event)).toBe("duplicate");
    expect(c.sent).toHaveLength(1);

    // The code is nowhere this object keeps, the model's history included, nor in a log.
    expect(await c.everything()).not.toContain(CODE);
    expect(logged(logs)).not.toContain(CODE);
  });

  it("one readiness is told once, whatever its events' ids; ready again later is told again", async () => {
    const c = await conversation("+16135550429");
    const readyAt = Date.now() - 60_000;
    expect(await c.notify(readyEvent({}, readyAt))).toBe("sent");
    expect(await c.notify(readyEvent({}, readyAt))).toBe("duplicate");
    await c.edit((s) => (s.recent = []));
    expect(await c.notify(readyEvent({}, readyAt))).toBe("duplicate");
    expect(c.sent).toHaveLength(1);
    // Ready once more, as after "I'll pick it up" (order-booking's new event): the code goes again.
    expect(await c.notify(readyEvent({}, readyAt + 1_000))).toBe("sent");
    expect(c.sent).toHaveLength(2);
    // Another order ready at that very moment has its own text.
    const second = "0193a4b2-0000-7000-8000-0000000000d9";
    await c.edit((s) => {
      s.refs = [{ refId: second, refType: "order", ref: "P4822", locationId: LOCATION }];
    });
    expect(await c.notify(readyEvent({ orderId: second }, readyAt))).toBe("sent");
    expect(c.sent).toHaveLength(3);
  });

  it("a store with no unit line reads as street and city", async () => {
    const c = await conversation("+16135550422");
    c.failures.address = { ...PLACE.address, line2: undefined };
    expect(await c.notify(readyEvent())).toBe("sent");
    expect(c.sent[0]?.text).toContain("ready at Real Store, 120 Osborne St, Winnipeg.");
  });

  it("a delivery order's event, and one whose order has moved on, ask nothing and text nothing", async () => {
    const c = await conversation("+16135550423");
    expect(
      await c.notify(readyEvent({ fulfilment: "delivery", pickupCode: undefined }), {
        ...FACTS,
        status: "READY",
        fulfilment: "delivery",
      }),
    ).toBe("nothing_to_send");
    for (const status of ["COMPLETED", "CANCELLED", "UNCLAIMED"]) {
      expect(await c.notify(readyEvent(), { ...FACTS, status })).toBe("nothing_to_send");
    }
    expect(await c.notify(readyEvent({}, Date.now() - HOLD_MS))).toBe("nothing_to_send");
    expect(c.asked).toEqual([]);
    expect(c.sent).toEqual([]);
  });

  it("someone else on the number now is told nothing", async () => {
    const c = await conversation("+16135550424");
    expect(await c.notify(readyEvent(), FACTS, "0193a4b2-0000-7000-8000-0000000000a9")).toBe(
      "not_owner",
    );
    expect(c.sent).toEqual([]);
  });

  it("no known store location, or one vendor-service does not find: nothing is sent, and ops is told which order, never the code", async () => {
    const logs = vi.spyOn(console, "log");
    const unknown = await conversation("+16135550425", {
      refs: [{ refId: ORDER, refType: "order", ref: "P4821" }],
    });
    expect(await unknown.notify(readyEvent())).toBe("nothing_to_send");
    expect(unknown.asked).toEqual([]);

    const missing = await conversation("+16135550426");
    missing.failures.vendor = [new RpcError("vendor-service.getPickupLocation", "NOT_FOUND", 404)];
    expect(await missing.notify(readyEvent())).toBe("nothing_to_send");
    expect([...unknown.sent, ...missing.sent]).toEqual([]);
    const lines = logged(logs)
      .split("\n")
      .filter((l) => l.includes("pickup_ready_no_address"));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toContain('"level":"error"');
      expect(line).toContain(ORDER);
    }
    expect(logged(logs)).not.toContain(CODE);
  });

  it("vendor-service or the send failing leaves the event unmarked, with no code kept; the retry texts it once under the same key", async () => {
    const c = await conversation("+16135550427");
    const event = readyEvent();
    c.failures.vendor = Array.from(
      { length: 5 },
      () => new RpcError("vendor-service.getPickupLocation", "UNAVAILABLE", 503),
    );
    await runInDurableObject(c.stub, async (instance: ConversationDO) => {
      await expect(
        instance.notify({ event: parsed(event), ref: "P4821", facts: FACTS, ownerId: OWNER }),
      ).rejects.toThrow();
    });
    c.failures.vendor = [];
    c.failures.send = 1;
    await runInDurableObject(c.stub, async (instance: ConversationDO) => {
      await expect(
        instance.notify({ event: parsed(event), ref: "P4821", facts: FACTS, ownerId: OWNER }),
      ).rejects.toThrow("queue down");
    });
    expect(await c.everything()).not.toContain(CODE);
    expect(await c.notify(event)).toBe("sent");
    expect(c.sent.map((m) => m.idempotencyKey)).toEqual([`ao-ev-${event.id}:out0`]);
  });

  it("goes while a person from our team has the conversation, and leaves the history alone", async () => {
    const c = await conversation("+16135550428", { handoff: true, handoffSince: Date.now() });
    expect(await c.notify(readyEvent())).toBe("sent");
    expect(await c.everything()).not.toContain("ready at Real Store");
  });
});

describe("where the order's store is comes from its draft (src/tools.ts)", () => {
  it("create_order_draft keeps the location with the summary; the ref keeps it once the link is texted; the summary's address has the unit line too", async () => {
    const state = newState();
    const product = "0193a4b2-0000-7000-8000-0000000000c1";
    keepPrice(state, product, { priceCents: 899, locationId: LOCATION, vendorId: VENDOR });
    state.handles = { store_1: VENDOR, item_1: product };
    const totals = {
      itemsSubtotalCents: 899,
      discountCents: 0,
      deliveryFeeCents: 0,
      serviceFeeCents: 250,
      feesTaxCents: 0,
      taxCents: 0,
      totalCents: 1149,
    };
    const ctx: ToolContext = {
      state,
      services: {
        ...servicesFrom({}),
        orders: {
          createDraft: () =>
            Promise.resolve({
              draftId: ORDER,
              ref: "P4821",
              vendorName: "Real Store",
              fulfilment: "pickup",
              lines: [{ name: "Garri", qty: 1, unitPriceCents: 899 }],
              totals,
              paymentPlan: { walletCents: 0, linkCents: 1149 },
              summaryHash: "a".repeat(64),
            }),
          markSummaryShown: () => Promise.resolve({ ok: true }),
        },
        vendor: { getPickupLocation: () => Promise.resolve(PLACE) },
      } as unknown as ToolContext["services"],
      now: NOW,
      correlationId: uuidv7(),
      keyBase: "ao-unit",
      bookings: true,
      message: { from: "customer", seq: 1, kind: "text", text: "garri please, I'll collect" },
      classify: () => Promise.reject(new Error("never classified")),
      profile: () => Promise.resolve(holder),
      outgoing: [],
      routes: [],
      log: silentLog,
    };
    const out = await runTool(
      "create_order_draft",
      JSON.stringify({
        vendorId: "store_1",
        items: [{ productId: "item_1", qty: 1 }],
        fulfilment: "pickup",
        addressId: null,
        deliveryQuoteId: null,
      }),
      ctx,
    );
    expect(out.result).toMatchObject({ ok: true });
    expect(ctx.outgoing[0]?.text).toContain("120 Osborne St, Unit 4, Winnipeg");
    expect(state.pending?.locationId).toBe(LOCATION);
    if (state.pending === undefined) throw new Error("no summary");
    rememberRef(state, ORDER, state.pending);
    expect(state.refs).toEqual([
      { refId: ORDER, refType: "order", ref: "P4821", locationId: LOCATION },
    ]);
  });
});

const worker = handler as ExportedHandler<Env>;
const INBOX = "heydovo-local-agent-orchestrator";

/** Events through the Worker's queue handler: what each message was told, in order. */
async function deliver(
  bodies: unknown[],
  {
    attempts = 1,
    queue = INBOX,
    over = {},
  }: { attempts?: number; queue?: string; over?: object } = {},
) {
  const told: string[] = [];
  const settled = new Set<number>();
  const settle = (i: number, how: string) => {
    if (!settled.has(i)) told[i] = how;
    settled.add(i);
  };
  const messages = bodies.map((body, i) => ({
    id: String(i),
    timestamp: new Date(),
    attempts,
    body: JSON.parse(JSON.stringify(body)) as unknown,
    ack: () => {
      settle(i, "ack");
    },
    retry: () => {
      settle(i, "retry");
    },
  }));
  const batch = {
    queue,
    messages,
    ackAll: () => {
      messages.forEach((m) => {
        m.ack();
      });
    },
    // As the platform: a message already acked by itself is not retried with the batch.
    retryAll: () => {
      messages.forEach((m) => {
        m.retry();
      });
    },
  };
  const ctx = createExecutionContext();
  await worker.queue?.(batch as unknown as MessageBatch, { ...env, ...over }, ctx);
  await waitOnExecutionContext(ctx);
  return told;
}

describe("order.ready on the queue (src/index.ts)", () => {
  const on = { PICKUP_READY_ENABLED: "true" };

  it("PICKUP_READY_ENABLED off (the default): acked, nothing looked up or sent", async () => {
    // The database is a closed port here: any lookup would be a retry.
    expect(await deliver([readyEvent()])).toEqual(["ack"]);
    expect(await deliver([readyEvent()], { over: { PICKUP_READY_ENABLED: "false" } })).toEqual([
      "ack",
    ]);
  });

  it("on: a pickup goes on to find its conversation; a delivery order's is acked", async () => {
    expect(await deliver([readyEvent()], { over: on })).toEqual(["retry"]);
    expect(
      await deliver([readyEvent({ fulfilment: "delivery", pickupCode: undefined })], { over: on }),
    ).toEqual(["ack"]);
    expect(await deliver([readyEvent()], { over: { ...on, AGENT_ENABLED: "false" } })).toEqual([
      "ack",
    ]);
  });

  it("the last try never puts the code in our dead-letter queue: dropped with an error naming the order, never the code", async () => {
    const logs = vi.spyOn(console, "log");
    expect(await deliver([readyEvent()], { over: on, attempts: 4 })).toEqual(["retry"]);
    expect(await deliver([readyEvent()], { over: on, attempts: 5 })).toEqual(["ack"]);
    const dropped = logged(logs)
      .split("\n")
      .filter((l) => l.includes("pickup_ready_dropped"));
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toContain('"level":"error"');
    expect(dropped[0]).toContain(ORDER);
    expect(logged(logs)).not.toContain(CODE);
  });

  it("nor from the wrong queue, nor when the Worker's own settings are broken; other events are retried as before", async () => {
    const logs = vi.spyOn(console, "log");
    expect(await deliver([readyEvent()], { over: on, queue: `${INBOX}-from-wallet` })).toEqual([
      "ack",
    ]);
    const broken = { over: { ...on, AGENT_ENABLED: "maybe" } };
    const other = { type: "order.accepted", data: {} };
    expect(await deliver([readyEvent(), other], { ...broken, attempts: 4 })).toEqual([
      "retry",
      "retry",
    ]);
    expect(await deliver([readyEvent(), other], { ...broken, attempts: 5 })).toEqual([
      "ack",
      "retry",
    ]);
    expect(logged(logs)).not.toContain(CODE);
  });

  it("wrangler.jsonc: off by default, on for staging", () => {
    expect(wrangler.match(/"PICKUP_READY_ENABLED": "(true|false)"/g)).toEqual([
      '"PICKUP_READY_ENABLED": "false"',
      '"PICKUP_READY_ENABLED": "true"',
    ]);
  });
});
