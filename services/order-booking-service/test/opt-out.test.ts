import { messagingGatewayEvents } from "@heydovo/contracts";
import type { Envelope } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import {
  bookingDraft,
  confirmed,
  draft,
  key,
  meta,
  MINUTE,
  must,
  OTHER_USER,
  preparing,
  ready,
  refusal,
  setup,
  staff,
  USER,
} from "./helpers";
import type { DraftOut, T } from "./helpers";

/**
 * An opt-out word from a customer with a choice open (D-112): the order is cancelled as their own
 * "cancel" would. The over-cap choice whatever NO_COURIER_OFFER_ENABLED says; the no-courier offer
 * (test/no-courier.test.ts) only with it.
 */

const SWEEP = "00000000-0000-7000-8000-000000000099";
const HOUR = 60 * MINUTE;
const TOTAL = 3197;
const PHONE = "+12045550123";
const OTHER_PHONE = "+12045550177";

async function sweeps(t: T, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    t.advance(MINUTE);
    await t.h.runDue(SWEEP);
  }
}

/** messaging-gateway's event: the customer's own word (`via` its channel), or a provider's refusal. */
const stop = (
  t: T,
  options: { phone?: string; keyword?: string; byProvider?: boolean; at?: number } = {},
): Envelope =>
  buildEnvelope(
    messagingGatewayEvents["messaging.opted_out"],
    {
      data: { phoneE164: options.phone ?? PHONE, keyword: options.keyword ?? "STOP" },
      actor: options.byProvider === true ? { kind: "system" } : { kind: "system", via: "sms" },
      correlationId: uuidv7(),
      idempotencyKey: key("evt"),
    },
    () => options.at ?? t.now(),
  );
const send = async (t: T, event: Envelope) =>
  (await t.deliver(messagingGatewayEvents["messaging.opted_out"], event.data as never, event))
    .outcome;

const overCapped = (t: T) => {
  const quoted = t.calls(t.fakes.delivery, "quote").length;
  t.control.quotes = [...Array<number>(quoted + 1).fill(800), 1500, 1500];
  return ready(t);
};
/** The no-courier offer open: the fifth refusal is at the sixth minute. */
async function offered(t: T): Promise<DraftOut> {
  t.deps.noCourierOffer = true;
  t.control.fails.book = "NO_COVERAGE";
  const d = await ready(t);
  await sweeps(t, 6);
  expect(t.events("delivery.no_courier")).toHaveLength(1);
  return d;
}

const releases = (t: T) => t.calls(t.fakes.wallet, "release");
const paid = (t: T) => t.calls(t.fakes.wallet, "compensateVendor");
const cancelled = (t: T) => t.events("order.cancelled").map((e) => e.data);
const lookups = (t: T) => t.calls(t.fakes.users, "getCourierContact").length;
const choose = (t: T, orderId: string, choice: "pickup" | "cancel") =>
  t.h.chooseOverCapOption(
    { orderId, userId: USER, choice, idempotencyKey: key() },
    meta(),
  ) as Promise<{ status: string }>;

/** What "cancel" sent for the same order, without the ids. */
const sent = (t: T, id: string) =>
  JSON.stringify([
    releases(t),
    paid(t),
    cancelled(t),
    t.order(id).settlements.map(({ kind, key: k, done }) => ({ kind, k, done })),
    t.memory.state.statusEvents
      .filter((e) => e.refId === id)
      .map(({ to, actorKind, reason }) => ({
        to,
        actorKind,
        reason,
      })),
  ])
    .replaceAll(id, "ID")
    .replaceAll(must(t.order(id).holdId), "HOLD")
    .replaceAll(t.order(id).ref, "REF");

describe("messaging.opted_out during an open choice (D-112)", () => {
  for (const [name, open] of [
    ["over the cap, the flag off", overCapped],
    ["the no-courier offer", offered],
  ] as const) {
    it(`${name}: cancelled exactly as "cancel" does`, async () => {
      const t = setup();
      const d = await open(t);
      expect(await send(t, stop(t))).toBe("processed");
      expect(t.order(d.draftId).status).toBe("CANCELLED");
      expect(cancelled(t)).toMatchObject([{ by: "user", refundCents: TOTAL }]);
      const u = setup();
      const e = await open(u);
      await choose(u, e.draftId, "cancel");
      expect(sent(t, d.draftId)).toBe(sent(u, e.draftId));
      await sweeps(t, 150);
      expect([releases(t).length, paid(t).length, cancelled(t).length]).toEqual([1, 1, 1]);
    });

    it(`${name}: any opt-out word, on any channel; once however often it comes`, async () => {
      const t = setup();
      await open(t);
      const event = stop(t, { keyword: "ARRET" });
      expect(await send(t, event)).toBe("processed");
      expect(await send(t, event)).toBe("duplicate");
      expect(await send(t, stop(t))).toBe("processed");
      expect([releases(t).length, paid(t).length, cancelled(t).length]).toEqual([1, 1, 1]);
    });

    it(`${name}: the event twice at once, and with an answer at the same second: its money once`, async () => {
      for (const choice of [undefined, "cancel", "pickup"] as const) {
        const t = setup();
        const d = await open(t);
        const event = stop(t);
        await Promise.all([
          send(t, event),
          choice === undefined
            ? send(t, event)
            : choose(t, d.draftId, choice).catch(() => undefined),
        ]);
        await sweeps(t, 2);
        const over = t.order(d.draftId).status === "CANCELLED" ? 1 : 0;
        expect([releases(t).length, paid(t).length, cancelled(t).length]).toEqual([1, over, over]);
      }
    });

    it(`${name}: another person's opt-out, or a provider's refusal of our own text, changes nothing`, async () => {
      const t = setup();
      const d = await open(t);
      await send(t, stop(t, { phone: OTHER_PHONE }));
      const looked = lookups(t);
      // Refused for an earlier STOP: nobody answered the question, so the no-reply rule decides.
      await send(t, stop(t, { byProvider: true, keyword: "40300" }));
      await send(t, stop(t, { byProvider: true, keyword: "blooio_opted_out" }));
      expect(lookups(t)).toBe(looked);
      expect(t.order(d.draftId).status).toBe("READY");
      expect([releases(t), paid(t), cancelled(t)]).toEqual([[], [], []]);
    });

    it(`${name}: a choice opened after the word was sent is not the one it answers`, async () => {
      const t = setup();
      const before = t.now() - 1;
      const d = await open(t);
      await send(t, stop(t, { at: before }));
      expect(t.order(d.draftId).status).toBe("READY");
    });

    it(`${name}: user-service down: tried again by the queue, then cancelled once`, async () => {
      const t = setup();
      const d = await open(t);
      const event = stop(t);
      const stub = t.fakes.users.stub as unknown as Record<string, () => Promise<unknown>>;
      const real = must(stub["getCourierContact"]);
      stub["getCourierContact"] = () => Promise.reject(fakeError("UNAVAILABLE"));
      await expect(send(t, event)).rejects.toThrow();
      expect(t.order(d.draftId).status).toBe("READY");
      stub["getCourierContact"] = real;
      expect(await send(t, event)).toBe("processed");
      expect(t.order(d.draftId).status).toBe("CANCELLED");
      expect(releases(t)).toHaveLength(1);
    });
  }

  it("nothing else of theirs is touched, nor anyone else's open choice", async () => {
    const t = setup();
    const others = [
      await draft(t),
      await confirmed(t),
      await preparing(t),
      await ready(t, { fulfilment: "pickup" }),
      await ready(t), // its courier is booked
    ];
    const theirs = await overCapped(t);
    t.order(theirs.draftId).userId = OTHER_USER;
    const mine = await overCapped(t);
    const waiting = await preparing(t); // waits for its courier, nothing asked
    t.control.fails.quote = "UNAVAILABLE";
    await t.h.markReady({ ref: waiting.ref, actor: staff(), idempotencyKey: key() }, meta());
    delete t.control.fails.quote;
    others.push(await bookingDraft(t));
    // Each person has their own number.
    const stub = t.fakes.users.stub as unknown as Record<
      string,
      (input: { userId: string }) => Promise<unknown>
    >;
    stub["getCourierContact"] = ({ userId }) =>
      Promise.resolve({ firstName: "Ada", phoneE164: userId === USER ? PHONE : OTHER_PHONE });
    const rows = () =>
      JSON.stringify([
        ...t.memory.state.orders.filter((o) => o.id !== mine.draftId),
        ...t.memory.state.bookings,
      ]);
    const before = rows();
    await send(t, stop(t));
    expect(rows()).toBe(before);
    expect(t.order(mine.draftId).status).toBe("CANCELLED");
    expect(cancelled(t)).toHaveLength(1);
    expect(t.order(waiting.draftId)).toMatchObject({ status: "READY", courierPending: true });
    expect(others).toHaveLength(6);
  });

  it("two choices open: both cancelled", async () => {
    const t = setup();
    const [a, b] = [await overCapped(t), await overCapped(t)];
    await send(t, stop(t));
    for (const d of [a, b]) expect(t.order(d.draftId).status).toBe("CANCELLED");
    expect(cancelled(t)).toHaveLength(2);
  });

  it("stopped after the first of two: the next delivery of the event cancels the other", async () => {
    const t = setup();
    const [a, b] = [await overCapped(t), await overCapped(t)];
    const event = stop(t);
    t.control.fails.release = "UNAVAILABLE";
    const tx = t.deps.store.tx.bind(t.deps.store);
    // The database is lost once the first cancellation is committed.
    t.deps.store.tx = ((...args: Parameters<typeof tx>) =>
      cancelled(t).length > 0 ? Promise.reject(new Error("stopped")) : tx(...args)) as never;
    await expect(send(t, event)).rejects.toThrow();
    t.deps.store.tx = tx;
    delete t.control.fails.release;
    expect(cancelled(t)).toHaveLength(1);
    expect(await send(t, event)).toBe("processed");
    await sweeps(t, 1);
    for (const d of [a, b]) expect(t.order(d.draftId).status).toBe("CANCELLED");
    expect(new Set(releases(t).map((r) => r["idempotencyKey"])).size).toBe(2);
    expect(paid(t)).toHaveLength(2);
  });

  it("no choice open: nobody's number is read", async () => {
    const t = setup();
    await preparing(t);
    const looked = lookups(t);
    expect(await send(t, stop(t))).toBe("processed");
    expect(lookups(t)).toBe(looked);
  });

  it("an extra already agreed to and not yet paid is still an open choice; one paid is not", async () => {
    for (const isPaid of [false, true]) {
      const t = setup();
      const d = await overCapped(t);
      const oc = must(t.order(d.draftId).overCap);
      if (isPaid) oc.extraPaid = true;
      else oc.payBy = new Date(t.now() + HOUR);
      await send(t, stop(t));
      expect(t.order(d.draftId).status).toBe(isPaid ? "READY" : "CANCELLED");
    }
  });

  it("a customer with no number any more (closed): skipped, nothing to retry", async () => {
    const t = setup();
    const d = await overCapped(t);
    t.control.profile = {};
    expect(await send(t, stop(t))).toBe("processed");
    expect(t.order(d.draftId).status).toBe("READY");
  });

  it("the flag turned off with an offer open: that order is left as it is", async () => {
    const t = setup();
    const d = await offered(t);
    t.deps.noCourierOffer = false;
    await send(t, stop(t));
    expect(t.order(d.draftId).status).toBe("READY");
  });

  it("the number is in no log and in no row", async () => {
    const t = setup();
    await overCapped(t);
    t.control.fails.release = "UNAVAILABLE";
    await send(t, stop(t));
    const all = t.lines.join("\n") + JSON.stringify(t.memory.state);
    expect(all).not.toContain("2045550123");
  });

  it("an event off its contract is refused", async () => {
    const t = setup();
    const event = stop(t);
    const out = await refusal(t.h.handleEvent({ ...event, data: { phoneE164: "204" } }));
    expect(out.code).toBe("VALIDATION_FAILED");
  });
});
