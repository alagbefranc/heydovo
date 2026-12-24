import { ALL_EVENTS, orderBookingEvents, walletPaymentsEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import type { Connect } from "../src/db";
import { CONSUMED, handleEvent } from "../src/events";
import { uuidv7 } from "../src/lib/ids";
import { pseudonymiserFrom } from "../src/pseudonym";

/**
 * Which event is taken from which queue, before anything is stored. What is stored is tested on
 * the real database (test/integration).
 */

const INBOX = "heydovo-staging-analytics-service";
const LANE = "heydovo-staging-analytics-service-from-wallet";

const noDatabase: Connect = () => Promise.reject(new Error("no database here"));
const deps = {
  connect: noDatabase,
  pseudonymise: pseudonymiserFrom({ PSEUDONYM_KEY_V1: "unit-test-only-pseudonym-key-number-one" }),
  now: () => Date.now(),
};

const envelope = <Type extends string, Data extends z.ZodType>(
  def: EventDef<Type, Data>,
  data: z.input<Data>,
) =>
  buildEnvelope(def, {
    data,
    actor: { kind: "system" },
    correlationId: uuidv7(),
    idempotencyKey: `k-${uuidv7()}`,
  });

const completed = () =>
  envelope(orderBookingEvents["order.completed"], { orderId: uuidv7(), ref: "D48217" });
const refund = () =>
  envelope(walletPaymentsEvents["refund.issued"], {
    refundId: uuidv7(),
    userId: uuidv7(),
    refType: "order",
    refId: uuidv7(),
    amountCents: 100,
    destination: "card",
    reasonKind: "goodwill",
  });

describe("the events this service takes", () => {
  const listed = ALL_EVENTS.filter((def) =>
    (def.consumers as readonly string[]).includes("analytics-service"),
  ).map((def): string => def.type);

  it("acts only on events whose contract lists it", () => {
    for (const type of Object.keys(CONSUMED)) expect(listed).toContain(type);
  });

  it("knows every event the contracts send it: a new one must be given a metric or a reason", () => {
    const ignored = listed.filter((type) => !Object.hasOwn(CONSUMED, type)).sort();
    expect(ignored).toEqual([
      "booking.cancelled",
      "booking.completed",
      "booking.confirmed",
      "consent.changed",
      "dispute.opened",
      "dispute.resolved",
      "flag.changed",
      "hold.captured",
      "hold.created",
      "hold.released",
      "message.received",
      "order.collected",
      "order.delivered",
      "refund.review_required",
      "review.created",
      "review.hidden",
      "settings.changed",
      "stock.changed",
      "vendor.applied",
      "vendor.approved",
      "vendor.paused",
      "vendor.resumed",
      "vendor.status_changed",
      "vendor.updated",
      "wallet.topped_up",
    ]);
  });

  it.each(["message.received", "hold.captured", "vendor.updated"])(
    "takes %s and keeps nothing of it, without touching the database",
    async (type) => {
      expect(await handleEvent(deps, INBOX, { type, data: { phoneE164: "x" } })).toBe("ignored");
    },
  );

  it.each([
    ["booking.cancelled", { reason: "a customer's own words" }],
    ["dispute.resolved", { approvalIds: [uuidv7()] }],
  ])(
    "drops %s on arrival, with the part of it this service must never keep",
    async (type, data) => {
      expect(await handleEvent(deps, INBOX, { type, data })).toBe("ignored");
    },
  );

  it("refuses a type no contract sends it, a body with no type and one that breaks its contract", async () => {
    const broken = { ...completed(), data: { orderId: "not-an-id" } };
    for (const body of [{ type: "pin.locked" }, { type: "toString" }, {}, null, "text", broken]) {
      expect(await handleEvent(deps, INBOX, body)).toBe("invalid");
    }
  });
});

describe("the wallet's private lane (D-058)", () => {
  it("takes a refund only from the lane, where only the wallet can send", async () => {
    expect(await handleEvent(deps, INBOX, refund())).toBe("wrong_queue");
    await expect(handleEvent(deps, LANE, refund())).rejects.toThrow("no database here");
  });

  it("takes nothing else from the lane", async () => {
    expect(await handleEvent(deps, LANE, completed())).toBe("wrong_queue");
    await expect(handleEvent(deps, INBOX, completed())).rejects.toThrow("no database here");
  });
});
