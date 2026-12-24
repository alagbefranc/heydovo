import { authSecurityEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { settleBooking } from "../../src/bookings";
import { uuidv7 } from "../../src/lib/ids";
import { APPROVAL, bookingDraft, key, meta, MINUTE, must, SLOT, staff, USER } from "../helpers";
import type { DraftOut } from "../helpers";
import { pgSetup, URL } from "./real";
import type { PgT } from "./real";

/**
 * Order-booking C on the real store (svc_orders_app, RLS, row locks; 0033's and 0039's `final_*`
 * columns and their checks): the final price saved and read back through every state, the charge
 * at the end, and the races between the customer's answer, the sweep's end of the wait and a
 * cancel, each ending in exactly one outcome with its money once.
 */
const pg = describe.skipIf(URL === undefined);

const SWEEP = "00000000-0000-7000-8000-000000000099";
const SYSTEM = { kind: "system" } as const;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SLOT_START = Date.parse(SLOT.startsAt);
const HOLD = "00000000-0000-7000-8000-0000000000fa";
const EXTRA_HOLD = "00000000-0000-7000-8000-0000000000fb";

const stored = async (t: PgT, id: string) => must(await t.store.tx(SYSTEM, (tx) => tx.booking(id)));
const outbox = (t: PgT, id: string, type: string) =>
  t.sql<{ envelope: { data: Record<string, unknown> } }>(
    `select envelope from orders.outbox where envelope->'data'->>'bookingId' = $1 and type = $2
     order by id`,
    [id, type],
  );
const captures = (t: PgT, d: DraftOut) =>
  t
    .calls(t.fakes.wallet, "capture")
    .filter((c) => String(c["idempotencyKey"]).startsWith(d.draftId));
const consumes = (t: PgT, d: DraftOut) =>
  t.calls(t.fakes.auth, "consumeSecureLinks").filter((c) => c["refId"] === d.draftId);

async function booked(t: PgT): Promise<DraftOut> {
  const d = await bookingDraft(t);
  await t.h.requestBookingConfirmation(
    { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("yes") },
    meta(),
  );
  const paid = {
    userId: USER,
    refType: "booking",
    refId: d.draftId,
    amountCents: d.totals.totalCents,
  } as const;
  await t.deliver(walletPaymentsEvents["payment.succeeded"], { ...paid, method: "link" });
  await t.deliver(walletPaymentsEvents["hold.created"], { ...paid, holdId: HOLD });
  return d;
}
const pro = (t: PgT, d: DraftOut, status: string) =>
  t.h.updateBookingStatus(
    { ref: d.ref, status, actor: staff(), idempotencyKey: key(status) },
    meta(),
  );
async function started(t: PgT): Promise<DraftOut> {
  const d = await booked(t);
  t.advance(SLOT_START - 2 * HOUR - t.now());
  await pro(t, d, "ON_THE_WAY");
  t.advance(2 * HOUR);
  await pro(t, d, "STARTED");
  return d;
}
const quote = (t: PgT, d: DraftOut, finalAmountCents: number) =>
  t.h.submitFinalQuote(
    {
      ref: d.ref,
      finalAmountCents,
      notes: "Replaced the valve",
      actor: staff(),
      idempotencyKey: key("quote"),
    },
    meta(),
  );
const hashOf = async (t: PgT, d: DraftOut) =>
  ((await t.h.getFinalQuote({ refId: d.draftId, userId: USER }, meta())) as { summaryHash: string })
    .summaryHash;
const answer = async (t: PgT, d: DraftOut, a: "approve" | "decline") =>
  t.h.answerFinalQuote(
    {
      refId: d.draftId,
      userId: USER,
      summaryHash: await hashOf(t, d),
      answer: a,
      idempotencyKey: key("answer"),
    },
    meta(),
  );

/**
 * The wallet's `capture` as two callers at once meet it (its `keyedWrite`): each looks its key up,
 * then reads the hold, and only the first charge commits. Both look the call-out's key up before
 * either charge, so the second one finds the hold charged: CONFLICT.
 */
function walletAtOnce(t: PgT) {
  interface Input {
    holdId: string;
    idempotencyKey: string;
  }
  const stub = t.fakes.wallet.stub as unknown as Record<
    string,
    (input: Input, m: unknown) => Promise<unknown>
  >;
  const real = must(stub["capture"]);
  const answers = new Map<string, unknown>();
  const charged: string[] = [];
  let conflicts = 0;
  let asked = 0;
  let both: () => void = () => undefined;
  const bothAsked = new Promise<void>((resolve) => (both = resolve));
  stub["capture"] = async (input, m) => {
    const kept = answers.get(input.idempotencyKey);
    if (kept !== undefined) return kept;
    asked += 1;
    if (asked === 2) both();
    await bothAsked;
    if (charged.includes(input.holdId)) {
      conflicts += 1;
      throw fakeError("CONFLICT");
    }
    charged.push(input.holdId);
    const answered = await real(input, m);
    answers.set(input.idempotencyKey, answered);
    return answered;
  };
  return { charged: () => charged, conflicts: () => conflicts };
}

pg("the final price on the real store (order-booking C, D-184)", () => {
  it("sent, declined, revised, approved higher and paid: every final_* column through each step, two captures, COMPLETED", async () => {
    const t = pgSetup();
    const d = await started(t);
    await quote(t, d, 15_000);
    expect((await stored(t, d.draftId)).finalQuote).toEqual({
      amountCents: 15_000,
      summaryHash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
      state: "pending",
      revision: 1,
      extraCents: 5_712,
      taxCents: 1_830,
      totalCents: 17_080,
      expiresAt: new Date(t.now() + DAY),
      notes: "Replaced the valve",
      remindedAt: undefined,
      holdId: undefined,
      declines: 0,
    });
    await answer(t, d, "decline");
    expect((await stored(t, d.draftId)).finalQuote).toMatchObject({
      state: "declined",
      revision: 1,
      declines: 1,
    });
    expect(consumes(t, d)).toEqual([
      expect.objectContaining({ idempotencyKey: `consume:${d.draftId}:1` }),
    ]);
    await quote(t, d, 15_000);
    expect((await stored(t, d.draftId)).finalQuote).toMatchObject({
      state: "pending",
      revision: 2,
      declines: 1,
    });
    // The reminder saved once (12 hours before the wait ends).
    t.advance(12 * HOUR);
    await t.h.runDue(SWEEP);
    await t.h.runDue(SWEEP);
    expect((await stored(t, d.draftId)).finalQuote?.remindedAt).toEqual(new Date(t.now()));
    expect(await outbox(t, d.draftId, "booking.final_quote_sent")).toHaveLength(3);
    expect(await answer(t, d, "approve")).toEqual({
      ref: d.ref,
      status: "FINAL_APPROVED",
      next: "pay_link_texted",
    });
    await t.deliver(walletPaymentsEvents["hold.created"], {
      holdId: EXTRA_HOLD,
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      amountCents: 5_712,
    });
    const b = await stored(t, d.draftId);
    expect(b.status).toBe("COMPLETED");
    expect(b.finalQuote).toMatchObject({ state: "approved", holdId: EXTRA_HOLD, declines: 1 });
    expect(captures(t, d).map((c) => [c["idempotencyKey"], c["holdId"]])).toEqual([
      [`${d.draftId}:capture`, HOLD],
      [`${d.draftId}:capture-extra`, EXTRA_HOLD],
    ]);
    expect(b.settlements.every((s) => s.done === true && s.refused !== true)).toBe(true);
    expect(await outbox(t, d.draftId, "booking.final_quote_answered")).toHaveLength(2);
    expect(await outbox(t, d.draftId, "booking.completed")).toHaveLength(1);
  });

  it("the late cancel confirmed with the PIN: CANCELLED_LATE as the user, the whole total captured once, booking.cancelled late", async () => {
    const t = pgSetup();
    const d = await booked(t);
    t.advance(SLOT_START - DAY + 1 - t.now());
    const pin = () =>
      t.deliver(authSecurityEvents["pin.verified"], {
        userId: USER,
        linkId: uuidv7(t.now()),
        approvalId: APPROVAL,
        refType: "booking",
        refId: d.draftId,
        amountCents: d.totals.totalCents,
        summaryHash: d.summaryHash,
        purpose: "late_cancel",
      });
    await pin();
    await pin();
    expect((await stored(t, d.draftId)).status).toBe("CANCELLED_LATE");
    expect(captures(t, d)).toHaveLength(1);
    expect((await outbox(t, d.draftId, "booking.cancelled")).map((e) => e.envelope.data)).toEqual([
      expect.objectContaining({ by: "user", refundCents: 0, late: true }),
    ]);
  });
});

pg("the final price's races on the real store", () => {
  it("approve and decline at once: one answer wins, one event, the price in one state", async () => {
    const t = pgSetup();
    const d = await started(t);
    await quote(t, d, d.totals.itemsSubtotalCents);
    const hash = await hashOf(t, d);
    const go = (a: "approve" | "decline") =>
      t.h.answerFinalQuote(
        { refId: d.draftId, userId: USER, summaryHash: hash, answer: a, idempotencyKey: key(a) },
        meta(),
      );
    const results = await Promise.allSettled([go("approve"), go("decline")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(must(results.find((r) => r.status === "rejected")).reason).toMatchObject({
      code: "INVALID_TRANSITION",
    });
    expect(await outbox(t, d.draftId, "booking.final_quote_answered")).toHaveLength(1);
    const b = await stored(t, d.draftId);
    if (results[0].status === "fulfilled") {
      expect(b.status).toBe("COMPLETED");
      expect(captures(t, d)).toHaveLength(1);
    } else {
      expect(b.status).toBe("STARTED");
      expect(captures(t, d)).toEqual([]);
    }
  });

  it("an approval racing the sweep's end of the wait at its last millisecond: one outcome, the call-out captured once", async () => {
    const t = pgSetup();
    const d = await started(t);
    await quote(t, d, 15_000);
    const hash = await hashOf(t, d);
    t.advance(DAY - 1);
    const approve = t.h.answerFinalQuote(
      {
        refId: d.draftId,
        userId: USER,
        summaryHash: hash,
        answer: "approve",
        idempotencyKey: key("a"),
      },
      meta(),
    );
    const results = await Promise.allSettled([approve, t.h.runDue(SWEEP)]);
    expect(results[0].status).toBe("fulfilled");
    // The approval came first (the wait had 1 ms left), so the sweep found nothing to end.
    const approved = await stored(t, d.draftId);
    expect(approved.status).toBe("FINAL_APPROVED");
    // An approval leaves an hour to pay the difference (PR #158 review H2): saved on the row.
    expect(approved.finalQuote?.expiresAt.getTime()).toBe(t.now() + HOUR);
    t.advance(HOUR);
    await Promise.all([t.h.runDue(SWEEP), t.h.runDue(SWEEP)]);
    const b = await stored(t, d.draftId);
    expect(b.status).toBe("COMPLETED");
    expect(captures(t, d).map((c) => c["idempotencyKey"])).toEqual([`${d.draftId}:capture`]);
    expect(await outbox(t, d.draftId, "booking.completed")).toHaveLength(1);
  });

  it("staff's cancel racing an approval at the call-out price: the cancel refused, charged once, nothing refunded", async () => {
    const t = pgSetup();
    const d = await started(t);
    await quote(t, d, d.totals.itemsSubtotalCents);
    const hash = await hashOf(t, d);
    const results = await Promise.allSettled([
      t.h.answerFinalQuote(
        {
          refId: d.draftId,
          userId: USER,
          summaryHash: hash,
          answer: "approve",
          idempotencyKey: key("a"),
        },
        meta(),
      ),
      t.h.cancel(
        {
          refId: d.draftId,
          by: "staff",
          reason: "ops",
          confirm: true,
          idempotencyKey: key("c"),
        },
        meta(),
      ),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((await stored(t, d.draftId)).status).toBe("COMPLETED");
    expect(captures(t, d)).toHaveLength(1);
    expect(t.calls(t.fakes.wallet, "refund").filter((c) => c["refId"] === d.draftId)).toEqual([]);
  });

  it("the late-cancel PIN racing the pro's set-off: CANCELLED_LATE either way (late from both states), the total captured once", async () => {
    const t = pgSetup();
    const d = await booked(t);
    t.advance(SLOT_START - 2 * HOUR - t.now());
    const results = await Promise.allSettled([
      t.deliver(authSecurityEvents["pin.verified"], {
        userId: USER,
        linkId: uuidv7(t.now()),
        approvalId: APPROVAL,
        refType: "booking",
        refId: d.draftId,
        amountCents: d.totals.totalCents,
        summaryHash: d.summaryHash,
        purpose: "late_cancel",
      }),
      pro(t, d, "ON_THE_WAY"),
    ]);
    // The PIN first: the set-off then refused. The set-off first: the cancel is still late from
    // ON_THE_WAY, so the PIN that follows cancels it all the same.
    expect(results[0].status).toBe("fulfilled");
    expect((await stored(t, d.draftId)).status).toBe("CANCELLED_LATE");
    expect(captures(t, d)).toHaveLength(1);
    expect(await outbox(t, d.draftId, "booking.cancelled")).toHaveLength(1);
  });

  it("the call after the commit and the sweep take the charges at the same moment: each charged once, none refused, COMPLETED (D-239)", async () => {
    const t = pgSetup();
    const d = await started(t);
    await quote(t, d, 15_000);
    await answer(t, d, "approve");
    // The difference is paid while the wallet is down: both charges wait.
    t.control.fails.capture = "UNAVAILABLE";
    await t.deliver(walletPaymentsEvents["hold.created"], {
      holdId: EXTRA_HOLD,
      userId: USER,
      refType: "booking",
      refId: d.draftId,
      amountCents: 5_712,
    });
    delete t.control.fails.capture;
    const { charged, conflicts } = walletAtOnce(t);
    await Promise.all([
      settleBooking(t.deps, d.draftId, SWEEP),
      settleBooking(t.deps, d.draftId, SWEEP),
    ]);
    expect(conflicts()).toBeGreaterThan(0);
    expect(charged()).toEqual([HOLD, EXTRA_HOLD]);
    const row = await stored(t, d.draftId);
    const steps = row.settlements.filter((s) => s.kind === "capture");
    expect(steps.map((s) => [s.done, s.refused])).toEqual([
      [true, undefined],
      [true, undefined],
    ]);
    expect(row.status).toBe("COMPLETED");
    expect(await outbox(t, d.draftId, "booking.completed")).toHaveLength(1);
    expect(t.lines.filter((l) => l.includes("settlement refused"))).toEqual([]);
  });
});
