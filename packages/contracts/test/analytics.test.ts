import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  ALL_EVENTS,
  ALL_METHODS,
  analyticsServiceMethods,
  orderBookingEvents,
  reviewsDisputesEvents,
} from "../src";
import { id, sample } from "./fixtures/sample";
import { schemaVocabulary } from "./support/describe-schema";

/** What analytics-service receives and answers (the owner, 2026-12-23, items 9 to 11). */
const received = ALL_EVENTS.filter((def) => def.consumers.includes("analytics-service"));
const order = { orderId: sample.orderId, ref: sample.orderRef };
const finalAmounts = {
  itemsSubtotalCents: 2547,
  commissionCents: 127,
  serviceFeeCents: 250,
  deliveryFeeShownCents: 650,
  deliveryExtraPaidCents: 0,
  courierFeeCents: 810,
};

describe("the events analytics-service receives", () => {
  it("bookings, disputes and completed orders, as the owner's list names", () => {
    const types = received.map((def) => def.type);
    for (const type of [
      "booking.confirmed",
      "booking.completed",
      "booking.cancelled",
      "dispute.opened",
      "dispute.resolved",
      "order.completed",
    ]) {
      expect(types, type).toContain(type);
    }
  });

  it("never a conversation's handoff or a PIN event: the owner's list does not name them", () => {
    const refused = received
      .map((def) => def.type)
      .filter((type) => /^(handoff|pin|auth|security)\./.test(type));
    expect(refused).toEqual([]);
  });

  it("never a pickup code: order.ready carries one, so the times come on order.completed", () => {
    const codes = received.filter((def) => def.sensitive.includes("pickupCode"));
    expect(codes.map((def) => def.type)).toEqual([]);
    expect(orderBookingEvents["order.ready"].consumers).toEqual([
      "agent-orchestrator",
      "auth-security-service",
    ]);
  });

  it("of orders, bookings and disputes, the one secret it is sent is approval ids, which it drops", () => {
    const secrets = received.filter(
      (def) => /^(order|booking|dispute)\./.test(def.type) && def.sensitive.length > 0,
    );
    expect(secrets.map((def) => [def.type, def.sensitive])).toEqual([
      ["dispute.resolved", ["approvalIds"]],
    ]);
  });

  it("each event keeps every consumer it had, analytics after them", () => {
    expect(orderBookingEvents["booking.confirmed"].consumers).toEqual([
      "agent-orchestrator",
      "notification-service",
      "reviews-disputes-service",
      "auth-security-service",
      "vendor-service",
      "analytics-service",
    ]);
    expect(orderBookingEvents["booking.completed"].consumers).toEqual([
      "agent-orchestrator",
      "notification-service",
      "reviews-disputes-service",
      "auth-security-service",
      "analytics-service",
    ]);
    expect(orderBookingEvents["booking.cancelled"].consumers).toEqual(
      orderBookingEvents["booking.confirmed"].consumers,
    );
    for (const type of ["dispute.opened", "dispute.resolved"] as const) {
      expect(reviewsDisputesEvents[type].consumers, type).toEqual([
        "order-booking-service",
        "admin-service",
        "notification-service",
        "analytics-service",
      ]);
    }
  });

  /**
   * An outbox publisher sends an event only when every consumer's queue is bound; one missing queue
   * holds it back for all of them. So a service that publishes an event analytics receives binds
   * analytics' inbox (the wallet: its private lane there, D-058) in both environments.
   *
   * `NO_PUBLISHER` writes its outbox and sends nothing yet. The day one of them can send (any sign
   * of it in its code or its queue bindings), its test fails until it leaves this list, and then
   * the binding is checked as for the others: it must bind TO_ANALYTICS before its publisher ships.
   *
   * Not checked here: that the publisher's own code maps analytics-service to that binding (each
   * service's test/publisher.test.ts), that the queue exists at Cloudflare or that a message
   * arrives (infra), nor production, which no service has an environment for yet.
   */
  const NO_PUBLISHER = [
    "admin-service",
    "catalogue-quotes-service",
    "reviews-disputes-service",
    "user-service",
  ];
  const producers = [...new Set(received.flatMap((def) => def.producers))].sort();
  const folder = (service: string) =>
    fileURLToPath(new URL(`../../../services/${service}/`, import.meta.url));
  /** Whether the service can put a message on a queue: a producer binding, or code that sends. */
  const canSend = (service: string): boolean => {
    const config = `${folder(service)}wrangler.jsonc`;
    const src = `${folder(service)}src/`;
    const code = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".ts"))
      .map((path) => readFileSync(`${src}${path}`, "utf8"));
    return (
      (existsSync(config) && readFileSync(config, "utf8").includes('"producers"')) ||
      code.some((text) => /flushOutbox|queueSender|sendBatch/.test(text))
    );
  };

  it.each(producers)("%s binds analytics' inbox, or cannot send anything yet", (service) => {
    expect(canSend(service)).toBe(!NO_PUBLISHER.includes(service));
    if (NO_PUBLISHER.includes(service)) return;
    const config = readFileSync(`${folder(service)}wrangler.jsonc`, "utf8");
    const lane = service === "wallet-payments-service" ? "-from-wallet" : "";
    for (const environment of ["local", "staging"])
      expect(config).toContain(`"queue": "heydovo-${environment}-analytics-service${lane}"`);
  });

  it("the services with no publisher are ones analytics waits for", () => {
    for (const service of NO_PUBLISHER) expect(producers).toContain(service);
  });
});

describe("the amounts and the two times are optional: today's events stay valid", () => {
  const completed = orderBookingEvents["order.completed"].data;
  const ready = orderBookingEvents["order.ready"].data;

  it("order.completed with only the order, as order-booking-service sends it today", () => {
    expect(completed.parse(order)).toEqual(order);
  });

  it("order.completed with the final amounts: all of them, or none", () => {
    expect(completed.parse({ ...order, finalAmounts })).toEqual({ ...order, finalAmounts });
    for (const field of Object.keys(finalAmounts)) {
      if (field === "courierFeeCents") continue;
      const missing = Object.fromEntries(
        Object.entries(finalAmounts).filter(([name]) => name !== field),
      );
      expect(completed.safeParse({ ...order, finalAmounts: missing }).success, field).toBe(false);
    }
  });

  it("a pickup order has no courier fee", () => {
    const pickup = {
      itemsSubtotalCents: 2547,
      commissionCents: 127,
      serviceFeeCents: 250,
      deliveryFeeShownCents: 0,
      deliveryExtraPaidCents: 0,
    };
    expect(completed.safeParse({ ...order, finalAmounts: pickup }).success).toBe(true);
  });

  it("order.completed with when it was ready and when it was promised, each if known", () => {
    const times = { readyAt: sample.later, promisedReadyAt: sample.time };
    expect(completed.parse({ ...order, ...times })).toEqual({ ...order, ...times });
    expect(completed.parse({ ...order, readyAt: sample.time })).toEqual({
      ...order,
      readyAt: sample.time,
    });
    expect(completed.safeParse({ ...order, promisedReadyAt: "in 20 minutes" }).success).toBe(false);
  });

  it("order.ready is as it was: no promised time in it", () => {
    const now = { ...order, readyAt: sample.time, fulfilment: "delivery" };
    expect(ready.parse({ ...now, promisedReadyAt: sample.later })).toEqual(now);
  });
});

describe("the reports", () => {
  const reports = ALL_METHODS.filter((def) => def.service === "analytics-service");

  it("seven of them, read only, for admin-service alone", () => {
    expect(reports).toHaveLength(7);
    for (const def of reports) {
      expect(def.kind, def.id).toBe("read");
      expect(def.callers, def.id).toEqual(["admin-service"]);
      expect(def.web, def.id).toBeUndefined();
      expect(def.errors, def.id).toEqual(["VALIDATION_FAILED"]);
    }
  });

  /** What a report is asked with, `bucket` only where it takes one. */
  const asks = (def: (typeof reports)[number], change: Record<string, unknown>) =>
    def.input.safeParse({
      actor: { ...sample.staffActor, role: "ops" },
      period: { from: "2026-11-01", to: "2026-11-30" },
      ...(def.name === "getOrderReport" ? { bucket: "day" } : {}),
      ...change,
    }).success;

  it("owner, finance and ops may ask for one; support is refused by the contract itself", () => {
    for (const def of reports) {
      const may = ["owner", "finance", "ops", "support"].filter((role) =>
        asks(def, { actor: { ...sample.staffActor, role } }),
      );
      expect(may, def.id).toEqual(["owner", "finance", "ops"]);
      expect(asks(def, { actor: { ...sample.staffActor, role: "ops", vendorId: id(1) } })).toBe(
        false,
      );
    }
  });

  it("covers at most 366 days, the first and the last counted", () => {
    for (const def of reports) {
      const over = (from: string, to: string) => asks(def, { period: { from, to } });
      expect(over("2026-11-30", "2026-11-30"), def.id).toBe(true);
      expect(over("2025-12-01", "2026-11-30"), def.id).toBe(true); // 365 days
      expect(over("2025-11-30", "2026-11-30"), def.id).toBe(true); // 366
      expect(over("2025-11-29", "2026-11-30"), def.id).toBe(false); // 367
      expect(over("2024-01-01", "2024-12-31"), def.id).toBe(true); // a leap year, 366
      expect(over("2026-11-30", "2026-11-29"), def.id).toBe(false);
    }
  });

  it("lists that cannot grow past their kinds: each refund reason and each outcome once", () => {
    const reason = { refType: "order", reasonKind: "goodwill", refunds: 1, amountCents: 100 };
    const refunds = (n: number) =>
      analyticsServiceMethods.getRefundReport.output.safeParse({
        byReason: Array.from({ length: n }, () => reason),
        completedOrders: 1,
        refundedOrders: 1,
        refundRateBps: 10_000,
      }).success;
    // 2 kinds of ref by 11 reasons.
    expect([refunds(22), refunds(23)]).toEqual([true, false]);
    const outcome = { outcome: "absorbed", cause: "no_reply", orders: 1, riseCents: 100 };
    const overCap = (n: number) =>
      analyticsServiceMethods.getOverCapReport.output.safeParse({
        outcomes: Array.from({ length: n }, () => outcome),
      }).success;
    // 2 outcomes by 3 causes.
    expect([overCap(6), overCap(7)]).toEqual([true, false]);
  });

  it("answer totals and rates, with no id, phone or place in them", () => {
    for (const def of reports) {
      const { named } = schemaVocabulary(def.output);
      for (const type of ["Uuid", "OrderRef", "E164", "AuthUserId", "Address", "Point"])
        expect(named.has(type), `${def.id} answers a ${type}`).toBe(false);
    }
  });

  it("leave no question open in the review table", () => {
    for (const def of reports) expect(def.note, def.id).not.toContain("[CONFIRM]");
  });
});
