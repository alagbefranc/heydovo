import { ALL_EVENTS, EVENTS } from "@heydovo/contracts";
import { EVENT_FIXTURES } from "@heydovo/contracts/fixtures";
import { describe, expect, it, vi } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { DELIVERIES } from "../src/queue";
import { DAY, envelope, MINUTE, setup, START } from "./helpers";

/**
 * Vendor new-order alerts (§17, D-074, D-039): one message per on-duty recipient through
 * `message.send`, each with its own action record (the button token as `va:<token>`), the plain
 * form asking naturally and naming the ref, never a code or a keyword; a reminder at half the
 * accept time, ended by acceptance, decline or cancellation. Also the consent copy and erasure.
 */

const LOCATION = uuidv7();
const OWNER = { staffId: uuidv7(START), role: "owner" as const, phoneE164: "+12045550101" };
/** A later staff id than the owner's: people are taken in the order of their ids. */
const MANAGER = {
  staffId: uuidv7(START + 1),
  role: "manager" as const,
  phoneE164: "+15145550102",
  locale: "fr" as const,
};
const TOTALS = {
  itemsSubtotalCents: 2500,
  itemsTaxCents: 0,
  feesTaxCents: 33,
  taxCents: 33,
  deliveryFeeCents: 0,
  serviceFeeCents: 250,
  totalCents: 2783,
};

function confirmed(overrides: Record<string, unknown> = {}) {
  const orderId = uuidv7();
  return envelope(EVENTS["order.confirmed"], {
    orderId,
    ref: "D4821",
    userId: uuidv7(),
    vendorId: uuidv7(),
    locationId: LOCATION,
    fulfilment: "delivery",
    totals: TOTALS,
    acceptDeadline: new Date(START + 10 * MINUTE).toISOString(),
    itemsLine: "Garri 2 kg x2, Palm Oil 1 L",
    ...overrides,
  });
}

const cancelled = (orderId: string) =>
  envelope(EVENTS["order.cancelled"], {
    orderId,
    ref: "D4821",
    by: "user",
    reason: "changed their mind",
    refundCents: 0,
  });

const sends = (t: ReturnType<typeof setup>) =>
  t.state().events.filter((e) => e.type === "message.send");

describe("order.confirmed: the vendor's new-order alert", () => {
  it("one message.send per recipient, each with its own button token, in the recipient's language", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER, MANAGER]);
    const event = confirmed();
    await expect(t.h.handleEvent(event)).resolves.toBe("processed");
    expect(t.issued.map((i) => i.staffId)).toEqual([OWNER.staffId, MANAGER.staffId]);
    expect(new Set(t.issued.map((i) => i.idempotencyKey)).size).toBe(2);
    const out = sends(t);
    expect(out.map((e) => (e.data as { toE164: string }).toE164)).toEqual([
      OWNER.phoneE164,
      MANAGER.phoneE164,
    ]);
    const [en, fr] = out.map((e) => e.data);
    expect(en?.["text"]).toBe(
      "New order D4821: Garri 2 kg x2, Palm Oil 1 L. $25.00, delivery. Can you take it, and when will it be ready? Please answer within 10 min.",
    );
    expect(en?.["buttons"]).toEqual([
      { id: "va:tok00000000000000000001:accept", label: "Accept" },
      { id: "va:tok00000000000000000001:decline", label: "Decline" },
    ]);
    expect(en?.["priority"]).toBe("high");
    expect(fr?.["text"]).toContain("Nouvelle commande D4821");
    expect(fr?.["buttons"]).toEqual([
      { id: "va:tok00000000000000000002:accept", label: "Accepter" },
      { id: "va:tok00000000000000000002:decline", label: "Refuser" },
    ]);
    expect(fr?.["locale"]).toBe("fr");
  });

  it("asks auth-security for one record bound to the order: refType with refId (§17)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    await t.h.handleEvent(event);
    expect(t.issued[0]).toMatchObject({
      refType: "order",
      refId: (event.data as { orderId: string }).orderId,
      actions: ["accept", "decline"],
    });
  });

  it("an order settled before its order.confirmed arrives is never alerted (events out of order)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    const { orderId, vendorId } = event.data as { orderId: string; vendorId: string };
    await t.h.handleEvent(envelope(EVENTS["order.accepted"], { orderId, ref: "D4821", vendorId }));
    await expect(t.h.handleEvent(event)).resolves.toBe("processed");
    expect(t.issued).toEqual([]);
    expect(sends(t)).toEqual([]);
    t.advance(6 * MINUTE);
    await t.h.sendDueReminders(uuidv7());
    expect(sends(t)).toEqual([]);
  });

  it("a second order.confirmed for an order already alerted sends nothing and issues no token", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    await t.h.handleEvent(event);
    await t.h.handleEvent(envelope(EVENTS["order.confirmed"], event.data as never, START + MINUTE));
    expect(t.issued).toHaveLength(1);
    expect(sends(t)).toHaveLength(1);
  });

  it("nobody reached (no recipient, or every phone frozen): a new_order_unseen warning", async () => {
    const t = setup();
    await expect(t.h.handleEvent(confirmed())).resolves.toBe("processed");
    t.recipients.set(LOCATION, [OWNER]);
    t.control.blockedPhones.add(OWNER.phoneE164);
    await t.h.handleEvent(confirmed());
    const warnings = t.lines.filter((l) => l.includes('"new_order_unseen"'));
    expect(warnings).toHaveLength(2);
    expect(warnings.join()).toContain('"level":"warn"');
    expect(sends(t)).toEqual([]);
  });

  it("an event stamped after its deadline still keeps the reminder before the deadline", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const base = confirmed({ acceptDeadline: new Date(START + 2 * MINUTE).toISOString() });
    await t.h.handleEvent(
      envelope(EVENTS["order.confirmed"], base.data as never, START + 4 * MINUTE),
    );
    const alerts = t.state().alerts;
    expect(alerts).toHaveLength(1);
    for (const alert of alerts) {
      expect(alert.remindAt.getTime()).toBeLessThanOrEqual(alert.acceptDeadline.getTime());
    }
  });

  it("asks naturally, names the ref, and never asks for a code or a keyword (D-039, D-074)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed());
    const text = (sends(t)[0]?.data as { text: string }).text;
    expect(text).toContain("D4821");
    expect(text).toMatch(/\?/);
    expect(text).not.toMatch(/\b(YES|OUI|STOP|ARRÊT|code|reply with|type)\b/i);
  });

  it("without the items line the alert points to the dashboard", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed({ itemsLine: undefined }));
    expect((sends(t)[0]?.data as { text: string }).text).toContain("items in your dashboard");
  });

  it("a recipient whose phone is frozen is skipped; the others still get it", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER, MANAGER]);
    t.control.blockedPhones.add(OWNER.phoneE164);
    await t.h.handleEvent(confirmed());
    expect(sends(t).map((e) => (e.data as { toE164: string }).toE164)).toEqual([MANAGER.phoneE164]);
  });

  it("two staff entries with one phone: one text to it, not two", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER, { ...MANAGER, phoneE164: OWNER.phoneE164 }]);
    await t.h.handleEvent(confirmed());
    expect(sends(t)).toHaveLength(1);
    expect(t.issued.map((i) => i.staffId)).toEqual([OWNER.staffId]);
  });

  it("two staff entries with one phone, listed the other way round by the next delivery: the same one is asked for again", async () => {
    const t = setup();
    const twin = { ...MANAGER, phoneE164: OWNER.phoneE164 };
    const event = confirmed();
    t.recipients.set(LOCATION, [OWNER, twin]);
    t.faults.add("insertAlert");
    await expect(t.h.handleEvent(event)).rejects.toThrow("db down");
    t.faults.clear();
    t.recipients.set(LOCATION, [twin, OWNER]);
    await expect(t.h.handleEvent(event)).resolves.toBe("processed");
    expect(t.issued.map((i) => i.staffId)).toEqual([OWNER.staffId, OWNER.staffId]);
    expect(new Set(t.issued.map((i) => i.idempotencyKey)).size).toBe(1);
  });

  it("a redelivered event sends nothing again and issues no new token (which would void the first)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    await t.h.handleEvent(event);
    await expect(t.h.handleEvent(event)).resolves.toBe("duplicate");
    expect(sends(t)).toHaveLength(1);
    expect(t.issued).toHaveLength(1);
  });

  it("two deliveries of one event at once ask auth-security once per recipient (a second token would void the first)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    await Promise.all([t.h.handleEvent(event), t.h.handleEvent(event)]);
    expect(t.issued).toHaveLength(1);
    expect(sends(t)).toHaveLength(1);
  });

  it("order.confirmed, its settling event and the reminder take the same per-order lock (no alert or reminder for a settled order)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    const { orderId, vendorId } = event.data as { orderId: string; vendorId: string };
    /** What a step locked; every transaction of it that writes takes the order's lock. */
    const locksOf = async (step: () => Promise<unknown>) => {
      const before = t.locks.length;
      await step();
      return t.locks.slice(before);
    };
    const lock = `order:${orderId}`;
    // The alert and the reminder: once to claim their texts, once to write them.
    expect(await locksOf(() => t.h.handleEvent(event))).toEqual([lock, lock]);
    t.advance(5 * MINUTE);
    expect(await locksOf(() => t.h.sendDueReminders(uuidv7()))).toEqual([lock, lock]);
    const accepted = envelope(EVENTS["order.accepted"], { orderId, ref: "D4821", vendorId });
    expect(await locksOf(() => t.h.handleEvent(accepted))).toEqual([lock]);
  });

  it("vendor-service failing: the event fails (the queue retries), nothing half-sent", async () => {
    const t = setup();
    t.control.recipientsFail = true;
    await expect(t.h.handleEvent(confirmed())).rejects.toThrow();
    expect(t.state().events).toEqual([]);
    expect(t.state().seen.size).toBe(0);
  });

  it("any failure is to be tried again before the order's accept deadline (src/queue.ts)", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    const until = START + 10 * MINUTE;
    t.control.recipientsFail = true;
    await expect(t.h.handleEvent(event)).rejects.toMatchObject({ until });
    t.control.recipientsFail = false;
    t.control.tokensFail = true;
    await expect(t.h.handleEvent(event)).rejects.toMatchObject({ until });
    t.control.tokensFail = false;
    t.faults.add("lockKey");
    await expect(t.h.handleEvent(event)).rejects.toMatchObject({ until });
  });

  it("an alert that is lost says new_order_unseen with the order's id, whichever way it was lost", async () => {
    const unseen = (t: ReturnType<typeof setup>) =>
      t.lines.filter((l) => l.includes('"new_order_unseen"'));
    const event = confirmed();
    const { orderId } = event.data as { orderId: string };

    // Too late after a failed try, the database up or down; not at a backlog's first delivery.
    for (const fault of [undefined, "alertFor"] as const) {
      const late = setup();
      if (fault !== undefined) late.faults.add(fault);
      late.advance(10 * MINUTE);
      await expect(late.h.handleEvent(event, 1)).resolves.toBe("stale");
      expect(unseen(late)).toEqual([]);
      await expect(late.h.handleEvent(event, 2)).resolves.toBe("stale");
      expect(unseen(late)).toEqual([expect.stringContaining(orderId)]);
    }

    // The last delivery failed (the queue dead-letters it), not one before it.
    const failing = setup();
    failing.control.recipientsFail = true;
    await expect(failing.h.handleEvent(event, DELIVERIES - 1)).rejects.toThrow();
    expect(unseen(failing)).toEqual([]);
    await expect(failing.h.handleEvent(event, DELIVERIES)).rejects.toThrow();
    expect(unseen(failing)).toEqual([expect.stringContaining(orderId)]);
  });

  it("an alert that went out is never called unseen, though its acknowledgement was lost", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    await t.h.handleEvent(event);
    t.advance(10 * MINUTE);
    await expect(t.h.handleEvent(event, 2)).resolves.toBe("stale");
    expect(t.lines.join()).not.toContain('"new_order_unseen"');
  });

  it("logs each send without the phone number or the text", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed());
    expect(t.state().log).toEqual([
      expect.objectContaining({
        recipientType: "vendor_staff",
        recipientId: OWNER.staffId,
        channel: "text",
        templateKey: "vendor.new_order",
        status: "queued",
        providerId: sends(t)[0]?.id,
      }),
    ]);
    const kept = JSON.stringify([t.state().log, t.lines]);
    expect(kept).not.toContain(OWNER.phoneE164);
    expect(kept).not.toContain("Garri");
  });

  it("an order already past its accept time alerts nobody", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed({ acceptDeadline: new Date(START - MINUTE).toISOString() }));
    expect(sends(t)).toEqual([]);
    expect(t.issued).toEqual([]);
  });
});

/**
 * vendor-service and auth-security are asked with no transaction open (D-227; the fakes fail when
 * one is, test/helpers.ts). So each text is claimed first, in `notification_log`, and the claim is
 * what keeps "no alert twice, none missed".
 */
describe("asking other services outside the transaction", () => {
  const SECOND = 1000;
  const claims = (t: ReturnType<typeof setup>) =>
    t.state().log.filter((row) => row.status === "sending");

  /** A delivery that has claimed its text and waits for auth-security's token. */
  async function halfWay(t: ReturnType<typeof setup>, start: () => Promise<unknown>) {
    let answer = (_value: undefined) => undefined as unknown;
    t.control.tokensWait = new Promise<undefined>((resolve) => {
      answer = resolve;
    });
    const asked = t.issued.length;
    const work = start();
    await vi.waitFor(() => {
      expect(t.issued.length).toBeGreaterThan(asked);
    });
    t.control.tokensWait = undefined;
    return { answer, work };
  }

  it("while one delivery asks, another is busy: no second token, no second text", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    const first = await halfWay(t, () => t.h.handleEvent(event));
    await expect(t.h.handleEvent(event)).resolves.toBe("busy");
    expect(t.lines.join()).not.toContain('"new_order_unseen"');
    first.answer(undefined);
    await expect(first.work).resolves.toBe("processed");
    await expect(t.h.handleEvent(event)).resolves.toBe("duplicate");
    expect(t.issued).toHaveLength(1);
    expect(sends(t)).toHaveLength(1);
    expect(claims(t)).toEqual([]);
  });

  it("a second order.confirmed for the same order is busy too: its token would void the first", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    const first = await halfWay(t, () => t.h.handleEvent(event));
    const again = envelope(EVENTS["order.confirmed"], event.data as never);
    await expect(t.h.handleEvent(again)).resolves.toBe("busy");
    first.answer(undefined);
    await first.work;
    expect(t.issued).toHaveLength(1);
  });

  it("a Worker stopped half way: after a minute the next delivery takes over, and the alert goes out once", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER, MANAGER]);
    const event = confirmed();
    const stopped = await halfWay(t, () => t.h.handleEvent(event));
    t.advance(59 * SECOND);
    await expect(t.h.handleEvent(event)).resolves.toBe("busy");
    t.advance(SECOND);
    await expect(t.h.handleEvent(event)).resolves.toBe("processed");
    expect(sends(t)).toHaveLength(2);
    // Should the first one wake up after all, it finds its claims gone and writes nothing.
    stopped.answer(undefined);
    await expect(stopped.work).resolves.not.toBe("processed");
    expect(sends(t)).toHaveLength(2);
    expect(t.state().alerts).toHaveLength(1);
    expect(claims(t)).toEqual([]);
  });

  it("busy at its last delivery (the one that held the work was stopped): the lost alert is said", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    await halfWay(t, () => t.h.handleEvent(event, DELIVERIES - 1));
    await expect(t.h.handleEvent(event, DELIVERIES)).resolves.toBe("busy");
    expect(t.lines.filter((l) => l.includes('"new_order_unseen"'))).toHaveLength(1);
  });

  it("one that wakes up while another has taken over leaves the other's claims alone", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    const slow = await halfWay(t, () => t.h.handleEvent(event));
    t.advance(60 * SECOND);
    const next = await halfWay(t, () => t.h.handleEvent(event));
    slow.answer(undefined);
    await expect(slow.work).resolves.toBe("busy");
    expect(sends(t)).toEqual([]);
    expect(claims(t)).toHaveLength(1);
    next.answer(undefined);
    await expect(next.work).resolves.toBe("processed");
    expect(sends(t).map((e) => JSON.stringify(e.data["buttons"]))).toEqual([
      expect.stringContaining("va:tok00000000000000000002:accept"),
    ]);
  });

  it("auth-security failing for one person: nobody is texted, nothing stays claimed, the next try sends to all", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER, MANAGER]);
    const event = confirmed();
    t.control.tokensFail = true;
    await expect(t.h.handleEvent(event)).rejects.toThrow("auth-security down");
    expect(t.state()).toMatchObject({ log: [], events: [], alerts: [] });
    expect(t.state().seen.size).toBe(0);
    t.control.tokensFail = false;
    await expect(t.h.handleEvent(event)).resolves.toBe("processed");
    expect(sends(t)).toHaveLength(2);
  });

  it("the database failing at the last step: nothing sent, nothing stays claimed, the next try sends once", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    t.faults.add("insertAlert");
    await expect(t.h.handleEvent(event)).rejects.toThrow("db down");
    expect(sends(t)).toEqual([]);
    expect(claims(t)).toEqual([]);
    t.faults.clear();
    await expect(t.h.handleEvent(event)).resolves.toBe("processed");
    expect(sends(t)).toHaveLength(1);
  });

  it("an order cancelled while auth-security is asked is never alerted", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    const { orderId } = event.data as { orderId: string };
    const asking = await halfWay(t, () => t.h.handleEvent(event));
    await t.h.handleEvent(cancelled(orderId));
    asking.answer(undefined);
    await expect(asking.work).resolves.toBe("processed");
    expect(sends(t)).toEqual([]);
    expect(t.state().log).toEqual([]);
    expect(t.state().alerts).toEqual([]);
  });

  it("an order whose time runs out while auth-security is asked is never alerted", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const asking = await halfWay(t, () => t.h.handleEvent(confirmed()));
    t.advance(10 * MINUTE);
    asking.answer(undefined);
    await expect(asking.work).resolves.toBe("stale");
    expect(sends(t)).toEqual([]);
    expect(claims(t)).toEqual([]);
  });

  it("the reminder: a run stopped half way is taken over by a later one, and goes out once", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed());
    t.advance(5 * MINUTE);
    const stopped = await halfWay(t, () => t.h.sendDueReminders(uuidv7()));
    await expect(t.h.sendDueReminders(uuidv7())).resolves.toBe(0);
    t.advance(MINUTE);
    await expect(t.h.sendDueReminders(uuidv7())).resolves.toBe(1);
    stopped.answer(undefined);
    await expect(stopped.work).resolves.toBe(0);
    expect(sends(t)).toHaveLength(2);
    expect(t.lines.join()).not.toContain('"reminder failed"');
  });

  it("the reminder: an order accepted while auth-security is asked is not reminded", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    const { orderId, vendorId } = event.data as { orderId: string; vendorId: string };
    await t.h.handleEvent(event);
    t.advance(5 * MINUTE);
    const asking = await halfWay(t, () => t.h.sendDueReminders(uuidv7()));
    await t.h.handleEvent(envelope(EVENTS["order.accepted"], { orderId, ref: "D4821", vendorId }));
    asking.answer(undefined);
    await expect(asking.work).resolves.toBe(0);
    expect(sends(t)).toHaveLength(1);
  });
});

describe("an old event never texts anybody", () => {
  it("order.confirmed is too old once its accept time has passed: nobody is asked, nothing is read or kept", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    // Any database call or recipient lookup would fail here.
    t.control.recipientsFail = true;
    t.faults.add("lockKey").add("recordEvent").add("orderKnown");
    const event = confirmed();
    for (const age of [10 * MINUTE, 60 * MINUTE, 4 * DAY]) {
      t.advance(age);
      await expect(t.h.handleEvent(event)).resolves.toBe("stale");
    }
    expect(sends(t)).toEqual([]);
  });

  it("and an hour after it happened at the latest, whatever deadline it claims", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed({ acceptDeadline: new Date(START + 5 * DAY).toISOString() });
    t.advance(60 * MINUTE - 1);
    await expect(t.h.handleEvent(event)).resolves.toBe("processed");
    // Its reminder too: halfway to that hour, not to the deadline it claims.
    expect(t.state().alerts[0]?.acceptDeadline).toEqual(new Date(START + 60 * MINUTE));
    t.advance(1);
    const { data } = confirmed({ acceptDeadline: new Date(START + 5 * DAY).toISOString() });
    await expect(t.h.handleEvent(envelope(EVENTS["order.confirmed"], data as never))).resolves.toBe(
      "stale",
    );
    expect(sends(t)).toHaveLength(1);
  });
});

/**
 * An event dated ahead of our clock would pass every age limit above. A few minutes are two clocks
 * that differ; more is a wrong or a forged date.
 */
describe("an event from the future never reaches anybody", () => {
  const AHEAD = START + 5 * MINUTE;

  it("order.confirmed and pin.reset: invalid from more than 5 minutes ahead, flag on or off", async () => {
    for (const on of [true, false]) {
      const t = setup({ newOrderAlerts: on });
      t.flags.pinResetEmail = on;
      t.recipients.set(LOCATION, [OWNER]);
      const { data } = confirmed();
      const order = (at: number) => envelope(EVENTS["order.confirmed"], data as never, at);
      const reset = (at: number) => envelope(EVENTS["pin.reset"], { userId: uuidv7() }, at);
      await expect(t.h.handleEvent(order(AHEAD + 1))).resolves.toBe("invalid");
      await expect(t.h.handleEvent(reset(AHEAD + 1))).resolves.toBe("invalid");
      expect([t.state().events, t.issued, t.addressReads]).toEqual([[], [], []]);
      await expect(t.h.handleEvent(order(AHEAD))).resolves.toBe(on ? "processed" : "ignored");
      await expect(t.h.handleEvent(reset(AHEAD))).resolves.toBe(on ? "processed" : "ignored");
    }
  });

  it("the end of an order is recorded all the same, without the ready prompt", async () => {
    const t = setup();
    t.flags.readyPrompts = true;
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed({ fulfilment: "pickup" });
    const { orderId, vendorId } = event.data as { orderId: string; vendorId: string };
    await t.h.handleEvent(event);
    const data = { orderId, ref: "D4821", vendorId };
    const accepted = envelope(EVENTS["order.accepted"], data, AHEAD + 1);
    await expect(t.h.handleEvent(accepted)).resolves.toBe("processed");
    expect(t.state().alerts[0]?.settledAt).toBeDefined();
    expect(sends(t)).toHaveLength(1);
    expect(t.lines.filter((l) => l.includes('"ready_prompt_skipped"')).join()).toContain("future");
  });

  it("a closing is applied; a consent too, as if given now, so it never outlasts a later choice", async () => {
    const t = setup();
    const userId = uuidv7();
    const consent = (granted: boolean, at: number) =>
      envelope(
        EVENTS["consent.changed"],
        { userId, kind: "marketing_casl", granted, version: "v1" },
        at,
      );
    await expect(t.h.handleEvent(consent(true, START + 100 * DAY))).resolves.toBe("processed");
    expect(t.state().consents.get(userId)).toEqual({ granted: true, at: new Date(START) });
    t.advance(MINUTE);
    await t.h.handleEvent(consent(false, START + MINUTE));
    expect(t.state().consents.get(userId)?.granted).toBe(false);
    const closed = envelope(
      EVENTS["user.closed"],
      {
        userId,
        mode: "delete",
        closedAt: new Date(START).toISOString(),
        erasureDueAt: new Date(START + 30 * DAY).toISOString(),
      },
      START + 100 * DAY,
    );
    await expect(t.h.handleEvent(closed)).resolves.toBe("processed");
    expect(t.state().consents.has(userId)).toBe(false);
  });
});

describe("an old pin.reset never emails anybody (PIN_RESET_EMAIL)", () => {
  it("from 30 minutes after the reset: the address is not even asked for", async () => {
    const t = setup();
    t.flags.pinResetEmail = true;
    const event = envelope(EVENTS["pin.reset"], { userId: uuidv7() });
    t.advance(30 * MINUTE - 1);
    await expect(t.h.handleEvent(event)).resolves.toBe("processed");
    expect(t.addressReads).toHaveLength(1);
    t.advance(1);
    await expect(t.h.handleEvent(event)).resolves.toBe("stale");
    expect(t.addressReads).toHaveLength(1);
  });
});

/** "D4821 accepted. When it's ready, just tell me." (READY_PROMPTS; real Postgres: test/integration). */
describe("the ready prompt on order.accepted (READY_PROMPTS)", () => {
  async function alerted(fulfilment = "pickup") {
    const t = setup();
    t.flags.readyPrompts = true;
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed({ fulfilment });
    await t.h.handleEvent(event);
    const { orderId, vendorId } = event.data as { orderId: string; vendorId: string };
    const accepted = envelope(EVENTS["order.accepted"], { orderId, ref: "D4821", vendorId });
    const prompts = () =>
      sends(t).filter((e) => e.data["templateKey"] === "vendor.accepted_ready_prompt");
    return { t, orderId, accepted, prompts };
  }

  it("goes to each person once, however often the event comes", async () => {
    const { t, accepted, prompts } = await alerted();
    await expect(t.h.handleEvent(accepted)).resolves.toBe("processed");
    await expect(t.h.handleEvent(accepted)).resolves.toBe("duplicate");
    expect(prompts()).toHaveLength(1);
  });

  it("not more than 30 minutes after the vendor accepted; the order is settled all the same", async () => {
    const { t, accepted, prompts } = await alerted();
    t.advance(30 * MINUTE);
    await expect(t.h.handleEvent(accepted)).resolves.toBe("processed");
    expect(prompts()).toEqual([]);
    expect(t.state().alerts[0]?.settledAt).toEqual(new Date(t.now()));
    expect(t.issued).toHaveLength(1);
  });

  it("never for an order cancelled first: the acceptance came late", async () => {
    const { t, orderId, accepted, prompts } = await alerted();
    await t.h.handleEvent(cancelled(orderId));
    await expect(t.h.handleEvent(accepted)).resolves.toBe("processed");
    expect(prompts()).toEqual([]);
    expect(t.issued).toHaveLength(1);
  });

  it("a failure retries the event for the prompt alone", async () => {
    const { t, accepted, prompts } = await alerted();
    t.control.tokensFail = true;
    await expect(t.h.handleEvent(accepted)).rejects.toThrow("auth-security down");
    expect(t.state().alerts[0]?.settledAt).toBeDefined();
    t.control.tokensFail = false;
    // Processed, not a duplicate: the prompt just written goes out now (src/index.ts), not later.
    await expect(t.h.handleEvent(accepted)).resolves.toBe("processed");
    expect(prompts()).toHaveLength(1);
  });

  it("a delivery order gets none", async () => {
    const { t, accepted, prompts } = await alerted("delivery");
    await expect(t.h.handleEvent(accepted)).resolves.toBe("processed");
    expect(prompts()).toEqual([]);
  });
});

describe("with every flag off, as on staging", () => {
  it("no event of any kind makes anything go out to a person, and nobody is asked who to text", async () => {
    const t = setup({ newOrderAlerts: false });
    t.control.recipientsFail = true;
    for (const def of ALL_EVENTS.filter((d) => d.consumers.includes("notification-service"))) {
      for (const data of EVENT_FIXTURES[def.type]?.valid ?? []) {
        const outcome = await t.h.handleEvent(envelope(def, data as never));
        expect(["processed", "ignored"], def.type).toContain(outcome);
      }
    }
    expect(new Set(t.state().events.map((e) => e.type))).toEqual(
      new Set(["privacy.erasure_completed"]),
    );
    expect([t.sent, t.issued, t.addressReads, t.state().log]).toEqual([[], [], [], []]);
  });
});

describe("the new-order alerts feature flag (NEW_ORDER_ALERTS)", () => {
  it("off: order.confirmed is acknowledged, nobody is asked, nothing is sent, no reminder is set", async () => {
    const t = setup({ newOrderAlerts: false });
    t.recipients.set(LOCATION, [OWNER]);
    await expect(t.h.handleEvent(confirmed())).resolves.toBe("ignored");
    expect(t.issued).toEqual([]);
    expect(sends(t)).toEqual([]);
    t.advance(6 * MINUTE);
    await expect(t.h.sendDueReminders(uuidv7())).resolves.toBe(0);
    expect(t.issued).toEqual([]);
  });

  it("off: a malformed order.confirmed is still invalid (dead-lettered)", async () => {
    const t = setup({ newOrderAlerts: false });
    await expect(t.h.handleEvent({ ...confirmed(), data: {} })).resolves.toBe("invalid");
  });

  it("off after an alert was sent: its reminder is not sent while off", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed());
    t.flags.newOrderAlerts = false;
    t.advance(6 * MINUTE);
    await expect(t.h.sendDueReminders(uuidv7())).resolves.toBe(0);
    expect(t.issued).toHaveLength(1);
  });
});

describe("the reminder at half the accept time (§17)", () => {
  it("goes to the same list at half the time, with fresh tokens and the minutes left, once", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER, MANAGER]);
    await t.h.handleEvent(confirmed());
    t.advance(4 * MINUTE);
    await t.h.sendDueReminders(uuidv7());
    expect(sends(t)).toHaveLength(2);
    t.advance(MINUTE);
    await t.h.sendDueReminders(uuidv7());
    const reminders = sends(t).slice(2);
    expect(reminders.map((e) => (e.data as { text: string }).text)).toEqual([
      "Reminder: D4821 is still waiting, with 5 min left to accept. Can you take it?",
      "Rappel : D4821 attend toujours, il reste 5 min pour l'accepter. Pouvez-vous la prendre?",
    ]);
    expect((reminders[0]?.data as { buttons: { id: string }[] }).buttons[0]?.id).toBe(
      "va:tok00000000000000000003:accept",
    );
    t.advance(MINUTE);
    await t.h.sendDueReminders(uuidv7());
    expect(sends(t)).toHaveLength(4);
  });

  it("after an alert that went out late: at half of what was left then, never right behind it", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    const event = confirmed();
    t.advance(6 * MINUTE);
    await t.h.handleEvent(event, 4);
    await expect(t.h.sendDueReminders(uuidv7())).resolves.toBe(0);
    t.advance(MINUTE);
    await expect(t.h.sendDueReminders(uuidv7())).resolves.toBe(0);
    t.advance(MINUTE);
    await expect(t.h.sendDueReminders(uuidv7())).resolves.toBe(1);
  });

  it("two reminder runs at once issue one set of fresh tokens", async () => {
    const t = setup();
    t.recipients.set(LOCATION, [OWNER]);
    await t.h.handleEvent(confirmed());
    t.advance(5 * MINUTE);
    await Promise.all([t.h.sendDueReminders(uuidv7()), t.h.sendDueReminders(uuidv7())]);
    expect(t.issued).toHaveLength(2);
    expect(sends(t)).toHaveLength(2);
  });

  for (const type of ["order.accepted", "order.declined", "order.cancelled"] as const) {
    it(`${type} ends it`, async () => {
      const t = setup();
      t.recipients.set(LOCATION, [OWNER]);
      const event = confirmed();
      await t.h.handleEvent(event);
      const { orderId, vendorId } = event.data as { orderId: string; vendorId: string };
      const data =
        type === "order.cancelled"
          ? { orderId, ref: "D4821", by: "system", reason: "not accepted", refundCents: 0 }
          : { orderId, ref: "D4821", vendorId };
      await expect(t.h.handleEvent(envelope(EVENTS[type] as never, data as never))).resolves.toBe(
        "processed",
      );
      t.advance(6 * MINUTE);
      await t.h.sendDueReminders(uuidv7());
      expect(sends(t)).toHaveLength(1);
    });
  }
});

describe("consent and erasure", () => {
  const closing = (userId: string) =>
    envelope(EVENTS["user.closed"], {
      userId,
      mode: "delete",
      closedAt: new Date(START).toISOString(),
      erasureDueAt: new Date(START + 30 * DAY).toISOString(),
    });

  it("keeps the newest marketing consent per person, and nothing for other kinds", async () => {
    const t = setup();
    const userId = uuidv7();
    const at = (ms: number, granted: boolean, kind = "marketing_casl") =>
      envelope(EVENTS["consent.changed"], { userId, kind, granted, version: "v1" } as never, ms);
    await t.h.handleEvent(at(START + 2 * MINUTE, true));
    await t.h.handleEvent(at(START + MINUTE, false));
    expect(t.state().consents.get(userId)?.granted).toBe(true);
    await t.h.handleEvent(at(START + 3 * MINUTE, false, "terms"));
    expect(t.state().consents.get(userId)?.granted).toBe(true);
  });

  it("a consent.changed delivered after user.closed does not bring the person back (§22)", async () => {
    const t = setup();
    const userId = uuidv7();
    await t.h.handleEvent(
      envelope(EVENTS["user.closed"], {
        userId,
        mode: "delete",
        closedAt: new Date(START).toISOString(),
        erasureDueAt: new Date(START + 30 * 86_400_000).toISOString(),
      }),
    );
    await t.h.handleEvent(
      envelope(
        EVENTS["consent.changed"],
        { userId, kind: "marketing_casl", granted: true, version: "v1" },
        START - MINUTE,
      ),
    );
    expect(t.state().consents.has(userId)).toBe(false);
  });

  it("a consent and a closing of the same person take turns, so neither misses the other (§22)", async () => {
    const t = setup();
    const userId = uuidv7();
    const consent = { userId, kind: "marketing_casl" as const, granted: true, version: "v1" };
    await t.h.handleEvent(envelope(EVENTS["consent.changed"], consent));
    await t.h.handleEvent(closing(userId));
    expect(t.locks).toEqual([`user:${userId}`, `user:${userId}`]);
  });

  it("a consent and an erasure are applied whatever their age", async () => {
    const t = setup();
    const userId = uuidv7();
    const consent = { userId, kind: "marketing_casl" as const, granted: false, version: "v1" };
    const [first, last] = [envelope(EVENTS["consent.changed"], consent), closing(userId)];
    t.advance(100 * DAY);
    await expect(t.h.handleEvent(first)).resolves.toBe("processed");
    expect(t.state().consents.get(userId)).toEqual({ granted: false, at: new Date(START) });
    await expect(t.h.handleEvent(last)).resolves.toBe("processed");
    expect(t.state().consents.has(userId)).toBe(false);
    expect(t.state().events.map((e) => e.type)).toEqual(["privacy.erasure_completed"]);
  });

  it("user.closed erases the person's log and consent copy and answers privacy.erasure_completed (§22)", async () => {
    const t = setup();
    const userId = uuidv7();
    t.state().log.push({
      id: uuidv7(),
      recipientType: "user",
      recipientId: userId,
      channel: "email",
      templateKey: "email.security_code",
      status: "sent",
      createdAt: new Date(START),
    });
    await t.h.handleEvent(
      envelope(EVENTS["consent.changed"], {
        userId,
        kind: "marketing_casl",
        granted: true,
        version: "v1",
      }),
    );
    await t.h.handleEvent(
      envelope(EVENTS["user.closed"], {
        userId,
        mode: "delete",
        closedAt: new Date(START).toISOString(),
        erasureDueAt: new Date(START + 30 * 86_400_000).toISOString(),
      }),
    );
    expect(t.state().log).toEqual([]);
    expect(t.state().consents.has(userId)).toBe(false);
    const answer = t.state().events.find((e) => e.type === "privacy.erasure_completed");
    expect(answer?.data).toEqual({ userId, service: "notification-service" });
    // The queue is not signed (docs/THREAT_MODEL.md), so an erasure leaves a line to trace it by.
    expect(t.lines.filter((l) => l.includes('"user_erased"'))).toHaveLength(1);
    expect(t.lines.join()).not.toContain(userId);
  });

  it("a message that breaks its contract is invalid (dead-letter it); a consumed type not built yet is acknowledged", async () => {
    const t = setup();
    await expect(t.h.handleEvent({ type: "order.confirmed", data: {} })).resolves.toBe("invalid");
    await expect(t.h.handleEvent("nonsense")).resolves.toBe("invalid");
    const later = envelope(EVENTS["vendor.document_expiring"], {
      vendorId: uuidv7(),
      documentId: uuidv7(),
      docKind: "business_reg",
      expiresAt: "2027-01-01",
      daysLeft: 30,
    } as never);
    await expect(t.h.handleEvent(later)).resolves.toBe("ignored");
  });
});

describe("retention (§22)", () => {
  it("the daily job deletes log entries older than 12 months and keeps newer ones", async () => {
    const t = setup();
    const row = (ageDays: number) => ({
      id: uuidv7(),
      recipientType: "user" as const,
      recipientId: uuidv7(),
      channel: "email" as const,
      templateKey: "email.security_code",
      status: "sent" as const,
      createdAt: new Date(START - ageDays * 86_400_000),
    });
    t.state().log.push(row(400), row(10));
    await t.h.runDaily(uuidv7());
    expect(t.state().log).toHaveLength(1);
  });

  it("the daily job forgets processed event ids older than 12 months, never newer ones", async () => {
    const t = setup();
    const old = envelope(EVENTS["consent.changed"], {
      userId: uuidv7(),
      kind: "terms",
      granted: true,
      version: "v1",
    });
    await t.h.handleEvent(old);
    t.advance(366 * 86_400_000);
    const recent = envelope(EVENTS["consent.changed"], {
      userId: uuidv7(),
      kind: "terms",
      granted: true,
      version: "v1",
    });
    await t.h.handleEvent(recent);
    await t.h.runDaily(uuidv7());
    expect([...t.state().seen.keys()]).toEqual([recent.id]);
  });
});
