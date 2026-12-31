import { messagingGatewayEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { bookCourier, courierTries } from "../../src/courier";
import { uuidv7 } from "../../src/lib/ids";
import {
  keepingAnswers,
  key,
  meta,
  MINUTE,
  must,
  OTHER_USER,
  preparing,
  refusal,
  STAFF_A,
  staff,
  USER,
} from "../helpers";
import { pgSetup, URL } from "./real";
import type { PgT } from "./real";

/**
 * The no-courier offer and the opt-out on the real store (svc_orders_app, scripts/test-pg.sh; D-241,
 * D-264): what the row and the outbox keep, the constraints of a delivery turned into a pickup, the
 * customer's own rights (RLS), a stop at the commit, and callers at the same moment, each on its own
 * connection. The rules themselves: test/no-courier.test.ts and test/opt-out.test.ts.
 */
const pg = describe.skipIf(URL === undefined);
const SWEEP = "00000000-0000-7000-8000-000000000099";
const TOTAL = 3197;

/** Ready, refused five times: the offer made. The sweep takes every test's orders, so not used here. */
async function offered(t: PgT): Promise<string> {
  t.deps.noCourierOffer = true;
  t.control.fails.book = "NO_COVERAGE";
  const d = await preparing(t);
  await t.h.markReady({ ref: d.ref, actor: staff(STAFF_A), idempotencyKey: key("ready") }, meta());
  for (let i = 0; i < 4; i++) await bookCourier(t.deps, d.draftId, SWEEP).catch(() => 0);
  expect(await offers(t, d.draftId)).toHaveLength(1);
  return d.draftId;
}

const offers = (t: PgT, id: string) => t.outbox(id, "delivery.no_courier");
const offerOf = async (t: PgT, id: string) => courierTries(await t.row(id))?.offer;
/** This order's calls at the wallet, by its keys. */
const keysOf = (t: PgT, method: "release" | "compensateVendor", id: string) =>
  t
    .calls(t.fakes.wallet, method)
    .map((c) => c["idempotencyKey"] as string)
    .filter((k) => k.startsWith(id));
const releases = (t: PgT, id: string) => new Set(keysOf(t, "release", id));
const paid = (t: PgT, id: string) => new Set(keysOf(t, "compensateVendor", id));

const choose = (t: PgT, orderId: string, choice: "pickup" | "cancel", k = key(), userId = USER) =>
  t.h.chooseOverCapOption({ orderId, userId, choice, idempotencyKey: k }, meta());
const staffCancel = (t: PgT, refId: string) =>
  t.h.cancel(
    {
      refId,
      by: "staff",
      cause: "no_courier",
      reason: "no courier",
      confirm: true,
      idempotencyKey: key(),
    },
    meta(),
  );
const stop = (t: PgT) =>
  buildEnvelope(
    messagingGatewayEvents["messaging.opted_out"],
    {
      data: { phoneE164: "+12045550123", keyword: "STOP" },
      actor: { kind: "system", via: "sms" },
      correlationId: uuidv7(),
      idempotencyKey: key("evt"),
    },
    t.now,
  );
const pastTheEnd = async (t: PgT, id: string) => {
  t.advance(Date.parse(must(await offerOf(t, id)).replyBy) + 1 - t.now());
};

/** The process dies at the next commit that saves an order once `id`'s booking was refused; once. */
function dyingAfterTheRefusal(t: PgT, id: string) {
  const stub = t.fakes.delivery.stub as unknown as Record<
    string,
    (input: unknown, m: unknown) => Promise<unknown>
  >;
  const real = must(stub["book"]);
  stub["book"] = (input, m) => {
    if ((input as { orderId: string }).orderId === id) {
      stub["book"] = real;
      t.crash.arm();
    }
    return real(input, m);
  };
}

/** Exactly one outcome, its money and its news once, and every step taken. */
async function once(t: PgT, id: string, end: "CANCELLED" | "READY_FOR_PICKUP") {
  const row = await t.row(id);
  expect(row.status).toBe(end);
  expect(row.settlements.every((s) => s.done === true)).toBe(true);
  expect((await t.statuses(id)).filter((s) => s === end)).toHaveLength(1);
  const gone = end === "CANCELLED";
  expect(releases(t, id).size).toBe(1);
  expect(paid(t, id).size).toBe(gone ? 1 : 0);
  expect(await t.outbox(id, "order.cancelled")).toHaveLength(gone ? 1 : 0);
  expect(await t.outbox(id, "order.ready")).toHaveLength(gone ? 1 : 2);
  expect(await offers(t, id)).toHaveLength(1);
}

pg("the no-courier offer (real database)", () => {
  it("made once with its event, kept with the order's tries; two refusals at once make one", async () => {
    const t = pgSetup();
    const id = await offered(t);
    const replyBy = new Date(t.now() + 120 * MINUTE).toISOString();
    expect(await offerOf(t, id)).toEqual({ replyBy });
    expect(await offers(t, id)).toMatchObject([
      { data: { orderId: id, cancelRefundCents: TOTAL, replyBy }, actor: { kind: "system" } },
    ]);
    await Promise.all([1, 2, 3].map(() => bookCourier(t.deps, id, SWEEP).catch(() => 0)));
    expect(await offers(t, id)).toHaveLength(1);
    expect(await offerOf(t, id)).toEqual({ replyBy });
  });

  it("stopped at the commit that makes it: made and sent together, or neither", async () => {
    for (const when of ["before", "after"] as const) {
      const t = pgSetup(when);
      t.deps.noCourierOffer = true;
      t.control.fails.book = "NO_COVERAGE";
      const d = await preparing(t);
      await t.h.markReady(
        { ref: d.ref, actor: staff(STAFF_A), idempotencyKey: key("ready") },
        meta(),
      );
      const id = d.draftId;
      for (let i = 0; i < 3; i++) await bookCourier(t.deps, id, SWEEP).catch(() => 0);
      // Dies at the commit that counts the fifth refusal, not at the booking's own claim before it.
      dyingAfterTheRefusal(t, id);
      await bookCourier(t.deps, id, SWEEP).catch(() => 0);
      const made = when === "after" ? 1 : 0;
      expect(await offers(t, id)).toHaveLength(made);
      expect(await offerOf(t, id)).toEqual(made === 1 ? expect.anything() : undefined);
      await bookCourier(t.deps, id, SWEEP).catch(() => 0);
      expect(await offers(t, id)).toHaveLength(1);
    }
  });

  it("pickup and cancel as the customer: their own status event, the columns and the outbox", async () => {
    const t = pgSetup();
    const id = await offered(t);
    expect((await refusal(choose(t, id, "cancel", key(), OTHER_USER))).code).toBe("NOT_FOUND");
    const again = key();
    const out = await choose(t, id, "pickup", again);
    expect(await choose(t, id, "pickup", again)).toEqual(out);
    expect(await t.row(id)).toMatchObject({
      fulfilment: "pickup",
      courierPending: false,
      deliveryFeeTaxCents: 0,
      totals: { deliveryFeeCents: 0 },
      readyAt: new Date(t.now()),
    });
    const row = await t.row(id);
    expect(row.pickupCodeHash).toBeDefined();
    expect(row.bookingQuoteId).toBeUndefined();
    await once(t, id, "READY_FOR_PICKUP");

    const other = await offered(t);
    await choose(t, other, "cancel");
    expect((await t.row(other)).settlements).toMatchObject([
      { kind: "release" },
      { kind: "compensate", reasonKind: "no_courier" },
      { kind: "cancel_delivery" },
    ]);
    await once(t, other, "CANCELLED");
  });

  it("an extra given back keeps its mark, so the same payment reported again moves nothing", async () => {
    const t = pgSetup();
    const id = await offered(t);
    await t.store.tx(
      { kind: "system" },
      async (tx) => {
        const order = must(await tx.order(id, true));
        order.overCap = {
          quoteId: uuidv7(t.now()),
          quoteCents: 1500,
          extraCents: 200,
          extraSummaryHash: "a".repeat(64),
          extraPlan: { walletCents: 0, linkCents: 200 },
          replyBy: new Date(t.now()),
          extraPaid: true,
          extraByLink: true,
        };
        await tx.saveOrder(order);
      },
      "write",
    );
    await choose(t, id, "pickup");
    expect((await t.row(id)).overCap).toMatchObject({
      closed: true,
      extraPaid: false,
      extraBack: true,
    });
  });

  for (const when of ["before", "after"] as const) {
    it(`stopped at the commit (${when}) of an answer, of the end and of staff's cancel: tried again, once`, async () => {
      const t = pgSetup(when);
      const again = key();
      const a = await offered(t);
      t.crash.arm();
      expect((await refusal(choose(t, a, "cancel", again))).code).toBe("UNAVAILABLE");
      expect(releases(t, a).size).toBe(0);
      await choose(t, a, "cancel", again);
      await t.h.runDue(SWEEP);
      await once(t, a, "CANCELLED");

      const b = await offered(t);
      t.crash.arm();
      await staffCancel(t, b).catch(() => 0);
      if (when === "before") await staffCancel(t, b);
      await t.h.runDue(SWEEP);
      await once(t, b, "CANCELLED");

      const c = await offered(t);
      await pastTheEnd(t, c);
      dyingAfterTheRefusal(t, c);
      await t.h.runDue(SWEEP);
      expect((await t.row(c)).status).toBe(when === "after" ? "CANCELLED" : "READY");
      expect(releases(t, c).size).toBe(0);
      t.advance(MINUTE);
      await t.h.runDue(SWEEP);
      await once(t, c, "CANCELLED");
    });
  }

  it("the sweep, an answer, staff and the opt-out at the same second: one outcome, its money once", async () => {
    for (const choice of ["pickup", "cancel"] as const) {
      const t = pgSetup();
      const id = await offered(t);
      await pastTheEnd(t, id);
      const event = stop(t);
      const quiet = (work: Promise<unknown>) => work.catch(() => undefined);
      await Promise.all([
        quiet(choose(t, id, choice)),
        quiet(t.h.runDue(SWEEP)),
        quiet(t.h.runDue(SWEEP)),
        quiet(staffCancel(t, id)),
        quiet(t.h.handleEvent(JSON.parse(JSON.stringify(event)))),
        quiet(t.h.handleEvent(JSON.parse(JSON.stringify(event)))),
      ]);
      await t.h.runDue(SWEEP);
      const { status } = await t.row(id);
      expect(["CANCELLED", "READY_FOR_PICKUP"]).toContain(status);
      await once(t, id, status as "CANCELLED");
    }
  });

  it("a courier booked at the same second as each answer: kept, or cancelled with the order, never both", async () => {
    for (const how of ["pickup", "cancel", "staff", "stop"] as const) {
      const t = pgSetup();
      const id = await offered(t);
      // The refused quote has run out; the next one is accepted.
      delete t.control.fails.book;
      t.fakes.delivery.failNext("book", { code: "QUOTE_EXPIRED" });
      const booking = keepingAnswers(t);
      const answer =
        how === "staff"
          ? staffCancel(t, id)
          : how === "stop"
            ? t.h.handleEvent(JSON.parse(JSON.stringify(stop(t))))
            : choose(t, id, how);
      await Promise.all([
        answer.catch(() => undefined),
        bookCourier(t.deps, id, SWEEP).catch(() => 0),
      ]);
      await t.h.runDue(SWEEP);
      const row = await t.row(id);
      const mine = [...booking.kept].filter(([k]) => k.startsWith(id)).map(([, b]) => b.deliveryId);
      const cancelledOnes = new Set(
        t
          .calls(t.fakes.delivery, "cancel")
          .filter((c) => (c["idempotencyKey"] as string).startsWith(id))
          .map((c) => c["deliveryId"]),
      );
      if (row.status === "READY") {
        expect(row.deliveryId).toBe(mine[0]);
        expect(cancelledOnes.size).toBe(0);
        expect([releases(t, id).size, paid(t, id).size]).toEqual([0, 0]);
      } else {
        await once(t, id, row.status as "CANCELLED");
        expect(cancelledOnes).toEqual(new Set(mine));
      }
      expect(mine.length).toBeLessThanOrEqual(1);
    }
  });

  it("an opt-out as the customer's own change, over the cap and for this offer; twice, once", async () => {
    const t = pgSetup();
    const id = await offered(t);
    const event = stop(t);
    const send = () => t.h.handleEvent(JSON.parse(JSON.stringify(event)));
    expect(await send()).toBe("processed");
    expect(await send()).toBe("duplicate");
    await once(t, id, "CANCELLED");
    expect(await t.outbox(id, "order.cancelled")).toMatchObject([
      { data: { by: "user" }, actor: { kind: "user", id: USER } },
    ]);

    t.deps.noCourierOffer = false;
    delete t.control.fails.book;
    const quoted = t.calls(t.fakes.delivery, "quote").length;
    t.control.quotes = [...Array<number>(quoted + 1).fill(800), 1500, 1500];
    const d = await preparing(t);
    await t.h.markReady(
      { ref: d.ref, actor: staff(STAFF_A), idempotencyKey: key("ready") },
      meta(),
    );
    expect(await t.outbox(d.draftId, "delivery.over_cap")).toHaveLength(1);
    await t.h.handleEvent(JSON.parse(JSON.stringify(stop(t))));
    const row = await t.row(d.draftId);
    expect(row.status).toBe("CANCELLED");
    expect(row.settlements.find((s) => s.kind === "compensate")).not.toHaveProperty("reasonKind");
    expect(paid(t, d.draftId).size).toBe(1);
  });
});
