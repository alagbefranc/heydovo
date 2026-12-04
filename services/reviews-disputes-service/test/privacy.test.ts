import { orderBookingEvents, userServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { CHARGEBACK_WINDOW_MS, evidenceCutoff } from "../src/jobs";
import { uuidv7 } from "../src/lib/ids";
import {
  approval,
  booking,
  DAY,
  key,
  meta,
  order,
  OTHER_USER,
  refusal,
  setup,
  staff,
  START,
  USER,
  vendor,
} from "./helpers";
import type { T } from "./helpers";

const openWithPhoto = async (t: T) => {
  const orderId = await order(t);
  const photo = t.photo("order", orderId);
  const out = (await t.h.openDispute(
    {
      userId: USER,
      refType: "order",
      refId: orderId,
      reason: "damaged",
      description: "Crushed eggs",
      evidenceKeys: [photo],
      idempotencyKey: key(),
    },
    meta(),
  )) as { disputeId: string };
  return { orderId, disputeId: out.disputeId, photo };
};

const decide = (t: T, disputeId: string) =>
  t.h.resolveDispute(
    {
      disputeId,
      outcome: "partial_refund",
      refundCents: 600,
      liable: "vendor",
      note: "Eggs",
      actor: staff("finance"),
      approvalIds: [approval(1)],
      idempotencyKey: key(),
    },
    meta(),
  );

const close = (t: T, userId = USER) =>
  t.deliver(userServiceEvents["user.closed"], {
    userId,
    mode: "delete",
    closedAt: new Date(t.deps.now()).toISOString(),
    erasureDueAt: new Date(t.deps.now() + 30 * DAY).toISOString(),
  });

describe("events", () => {
  it("handles each event once and refuses one that breaks its contract", async () => {
    const t = setup();
    const orderId = await order(t, { delivered: false, completed: false });
    const { envelope } = await t.deliver(orderBookingEvents["order.delivered"], {
      orderId,
      ref: "D10000",
    });
    expect(await t.h.handleEvent(JSON.parse(JSON.stringify(envelope)))).toBe("duplicate");
    expect(await refusal(t.h.handleEvent({ type: "order.confirmed", data: {} }))).toBe(
      "VALIDATION_FAILED",
    );
    expect(await refusal(t.h.handleEvent({ type: "pin.set" }))).toBe("VALIDATION_FAILED");
  });

  it("acknowledges, once, the booking events it is listed for but does not need", async () => {
    const t = setup();
    const bookingId = await booking(t, { completed: false });
    const before = structuredClone(t.memory.state.refs);
    const ref = { bookingId, ref: "B12345" };
    const sent = [
      await t.deliver(orderBookingEvents["booking.on_the_way"], ref),
      await t.deliver(orderBookingEvents["booking.started"], ref),
      await t.deliver(orderBookingEvents["booking.final_quote_sent"], {
        ...ref,
        finalAmountCents: 9000,
      }),
      await t.deliver(orderBookingEvents["booking.cancelled"], {
        ...ref,
        by: "user",
        reason: "Changed my mind",
        refundCents: 0,
        late: false,
      }),
    ];
    expect(sent.map((s) => s.outcome)).toEqual([
      "processed",
      "processed",
      "processed",
      "processed",
    ]);
    for (const { envelope } of sent) {
      expect(await t.h.handleEvent(structuredClone(envelope))).toBe("duplicate");
    }
    expect(t.memory.state.refs).toEqual(before);
  });

  it("retries a fulfilment that arrives before its confirmation, then applies it", async () => {
    const t = setup();
    const orderId = uuidv7();
    const early = t.envelope(orderBookingEvents["order.delivered"], { orderId, ref: "D10000" });
    // Not recorded as seen: the queue delivers it again.
    expect(await refusal(t.h.handleEvent(structuredClone(early)))).toBe("UNAVAILABLE");
    expect(t.lines.some((l) => l.includes("fulfilment_before_confirmation"))).toBe(true);
    t.advance(DAY);
    await order(t, { orderId, delivered: false, completed: false });
    expect(await t.h.handleEvent(structuredClone(early))).toBe("processed");
    // The window starts when the producer says it was delivered, not when it was handled.
    expect(t.memory.state.refs[0]?.fulfilledAt?.getTime()).toBe(START);
  });

  it("retries a chargeback's closing that arrives before its opening", async () => {
    const t = setup();
    const caseId = uuidv7();
    const closing = t.envelope(walletPaymentsEvents["chargeback.closed"], {
      caseId,
      outcome: "won",
      amountCents: 2750,
    });
    expect(await refusal(t.h.handleEvent(structuredClone(closing)))).toBe("UNAVAILABLE");
    await t.deliver(walletPaymentsEvents["chargeback.opened"], {
      caseId,
      userId: USER,
      refType: "order",
      refId: uuidv7(),
      amountCents: 2750,
      evidenceDueAt: new Date(START + 10 * DAY).toISOString(),
    });
    expect(await t.h.handleEvent(structuredClone(closing))).toBe("processed");
    expect(t.memory.state.chargebacks[0]).toMatchObject({ outcome: "won" });
  });

  it("keeps the first fulfilment time, so a later event never moves the window", async () => {
    const t = setup();
    const orderId = await order(t, { completed: false });
    t.advance(DAY);
    await t.deliver(orderBookingEvents["order.completed"], { orderId, ref: "D10000" });
    const ref = t.memory.state.refs.find((r) => r.refId === orderId);
    expect(ref?.fulfilledAt?.getTime()).toBe(START);
    expect(ref?.completedAt?.getTime()).toBe(START + DAY);
  });
});

describe("erasure (user.closed, docs/ALGORITHMS.md §22)", () => {
  it("erases the customer's part and their evidence (R2 and backup copies), keeps outcomes", async () => {
    const t = setup();
    const { orderId, disputeId, photo } = await openWithPhoto(t);
    const second = t.photo("order", orderId, 2);
    await t.h.addDisputeMessage(
      {
        disputeId,
        author: { type: "customer", userId: USER },
        text: "Another photo",
        evidenceKeys: [second],
        idempotencyKey: key(),
      },
      meta(),
    );
    await decide(t, disputeId);
    const reviewed = await order(t);
    await t.h.createReview(
      {
        userId: USER,
        refType: "order",
        refId: reviewed,
        rating: 2,
        text: "Slow",
        idempotencyKey: key(),
      },
      meta(),
    );
    // Past the chargeback window, so the evidence goes now (§22's R2 row).
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    await close(t);
    const s = t.memory.state;
    expect(s.disputes[0]).toMatchObject({ outcome: "partial_refund", refundCents: 600 });
    expect(s.disputes[0]?.userId).toBeUndefined();
    expect(s.disputes[0]?.description).toBeUndefined();
    expect(s.disputes[0]?.resolutionNote).toBeUndefined();
    expect(s.disputes[0]?.evidenceErasedAt).toBeDefined();
    expect(s.messages).toHaveLength(0);
    expect(s.reviews[0]?.userId).toBeUndefined();
    // A published review's text stays, shown as from a former customer.
    expect(s.reviews[0]?.text).toBe("Slow");
    expect(s.refs.every((r) => r.userId === undefined)).toBe(true);
    expect(t.deleted.flat().sort()).toEqual([photo, second].sort());
    expect(t.copiesErased.flatMap((c) => c.keys).sort()).toEqual([photo, second].sort());
    expect(t.events("privacy.erasure_completed")[0]?.data).toEqual({
      userId: USER,
      service: "reviews-disputes-service",
    });
  });

  it("drops a hidden review's text, held or hidden by staff (it may hold personal data)", async () => {
    const t = setup();
    await t.h.createReview(
      {
        userId: USER,
        refType: "order",
        refId: await order(t),
        rating: 1,
        text: "call me 2045550142",
        idempotencyKey: key(),
      },
      meta(),
    );
    const out = (await t.h.createReview(
      {
        userId: USER,
        refType: "order",
        refId: await order(t),
        rating: 1,
        text: "Ask for Marie at the till",
        idempotencyKey: key(),
      },
      meta(),
    )) as { reviewId: string };
    await t.h.hideReview(
      {
        reviewId: out.reviewId,
        actor: staff("support"),
        reason: "names a person",
        idempotencyKey: key(),
      },
      meta(),
    );
    await close(t);
    expect(t.memory.state.reviews.map((r) => r.text)).toEqual([undefined, undefined]);
  });

  it("deletes the unpublished events that name the customer, and only those", async () => {
    const t = setup();
    await decide(t, (await openWithPhoto(t)).disputeId);
    await t.h.createReview(
      { userId: USER, refType: "order", refId: await order(t), rating: 4, idempotencyKey: key() },
      meta(),
    );
    await t.h.createReview(
      {
        userId: OTHER_USER,
        refType: "order",
        refId: await order(t, { userId: OTHER_USER }),
        rating: 5,
        idempotencyKey: key(),
      },
      meta(),
    );
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    await close(t);
    expect(t.events("dispute.opened")).toHaveLength(0);
    expect(t.events("review.created").map((e) => e.actor)).toEqual([
      { kind: "user", id: OTHER_USER },
    ]);
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });

  it("keeps evidence through the chargeback window, and under an open chargeback after it", async () => {
    const t = setup();
    const { orderId, disputeId, photo } = await openWithPhoto(t);
    const second = t.photo("order", orderId, 2);
    await t.h.addDisputeMessage(
      {
        disputeId,
        author: { type: "vendor", actor: vendor() },
        text: "Packed with care",
        evidenceKeys: [second],
        idempotencyKey: key(),
      },
      meta(),
    );
    await decide(t, disputeId);
    await close(t);
    // The customer's part goes now; the photos wait for the window.
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
    expect(t.memory.state.messages).toHaveLength(0);
    expect(t.memory.state.disputes[0]?.userId).toBeUndefined();
    expect(t.deleted).toHaveLength(0);
    // A chargeback on that order, after the erasure: no link to the customer, and a hold.
    const caseId = uuidv7();
    await t.deliver(walletPaymentsEvents["chargeback.opened"], {
      caseId,
      userId: USER,
      refType: "order",
      refId: orderId,
      amountCents: 2750,
      evidenceDueAt: new Date(START + 10 * DAY).toISOString(),
    });
    expect(t.memory.state.chargebacks[0]?.userId).toBeUndefined();
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    await t.h.runDaily(uuidv7());
    expect(t.deleted).toHaveLength(0);
    await t.deliver(walletPaymentsEvents["chargeback.closed"], {
      caseId,
      outcome: "won",
      amountCents: 2750,
    });
    await t.h.runDaily(uuidv7());
    expect(t.deleted.flat().sort()).toEqual([photo, second].sort());
    expect(t.copiesErased.flatMap((c) => c.keys).sort()).toEqual([photo, second].sort());
    expect(t.memory.state.retained).toHaveLength(0);
  });

  it("deletes the evidence the day the chargeback window ends, not before", async () => {
    const t = setup();
    const { disputeId, photo } = await openWithPhoto(t);
    await decide(t, disputeId);
    await close(t);
    t.advance(CHARGEBACK_WINDOW_MS);
    await t.h.runDaily(uuidv7());
    expect(t.deleted).toHaveLength(0);
    t.advance(1);
    await t.h.runDaily(uuidv7());
    expect(t.deleted.flat()).toEqual([photo]);
  });

  it("a chargeback that lands during the erasure waits for it (one locked transaction)", async () => {
    const t = setup();
    const { disputeId } = await openWithPhoto(t);
    await decide(t, disputeId);
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    let landed: Promise<unknown> | undefined;
    t.control.onDelete = () => {
      landed ??= t.deliver(walletPaymentsEvents["chargeback.opened"], {
        caseId: uuidv7(),
        userId: USER,
        refType: "order",
        refId: uuidv7(),
        amountCents: 2750,
        evidenceDueAt: new Date(t.deps.now() + 10 * DAY).toISOString(),
      });
    };
    await close(t);
    await landed;
    // Never "held" with the evidence already gone: the erasure finished first.
    expect(t.deleted).toHaveLength(1);
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
    expect(t.memory.state.chargebacks).toHaveLength(1);
    expect(t.memory.state.chargebacks[0]?.userId).toBeUndefined();
  });

  it("a chargeback that arrives while the erasure waits still holds it", async () => {
    const t = setup();
    const { disputeId } = await openWithPhoto(t);
    await close(t);
    await t.deliver(walletPaymentsEvents["chargeback.opened"], {
      caseId: uuidv7(),
      userId: USER,
      refType: "order",
      refId: uuidv7(),
      amountCents: 2750,
      evidenceDueAt: new Date(START + 10 * DAY).toISOString(),
    });
    await decide(t, disputeId);
    await t.h.runDaily(uuidv7());
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
  });

  it("a confirmation that arrives after the erasure keeps no link to the customer", async () => {
    const t = setup();
    await close(t);
    const orderId = await order(t);
    expect(t.memory.state.refs.find((r) => r.refId === orderId)?.userId).toBeUndefined();
  });

  it("waits while a dispute is open (a legal hold, D-059), then the daily job finishes it", async () => {
    const t = setup();
    const { disputeId } = await openWithPhoto(t);
    await close(t);
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
    expect(t.deleted).toHaveLength(0);
    expect(t.memory.state.disputes[0]?.description).toBe("Crushed eggs");
    await decide(t, disputeId);
    await t.h.runDaily(uuidv7());
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
    // Resolved just now: its evidence waits for the chargeback window.
    expect(t.deleted).toHaveLength(0);
  });

  it("waits while a chargeback is open, and finishes once it closes", async () => {
    const t = setup();
    const caseId = uuidv7();
    await t.deliver(walletPaymentsEvents["chargeback.opened"], {
      caseId,
      userId: USER,
      refType: "order",
      refId: uuidv7(),
      amountCents: 2750,
      evidenceDueAt: new Date(START + 10 * DAY).toISOString(),
    });
    await close(t);
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
    await t.deliver(walletPaymentsEvents["chargeback.closed"], {
      caseId,
      outcome: "won",
      amountCents: 2750,
    });
    await t.h.runDaily(uuidv7());
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });

  it("changes nothing in the database when R2 fails, and the daily job retries", async () => {
    const t = setup();
    const { disputeId } = await openWithPhoto(t);
    await decide(t, disputeId);
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    t.control.r2Fails = true;
    await close(t);
    expect(t.memory.state.disputes[0]?.description).toBe("Crushed eggs");
    expect(t.lines.some((l) => l.includes("erasure_failed"))).toBe(true);
    t.control.r2Fails = false;
    await t.h.runDaily(uuidv7());
    expect(t.memory.state.disputes[0]?.description).toBeUndefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });

  it("does not complete when the backup copies cannot be erased", async () => {
    const t = setup();
    const { disputeId } = await openWithPhoto(t);
    await decide(t, disputeId);
    t.advance(CHARGEBACK_WINDOW_MS + 1);
    t.control.copiesFail = true;
    await close(t);
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
    t.control.copiesFail = false;
    await t.h.runDaily(uuidv7());
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });
});

describe("retention (daily job)", () => {
  it("deletes evidence 24 months after a dispute closed, not before, not under a chargeback", async () => {
    const t = setup();
    const a = await openWithPhoto(t);
    const b = await openWithPhoto(t);
    await decide(t, a.disputeId);
    await decide(t, b.disputeId);
    await t.deliver(walletPaymentsEvents["chargeback.opened"], {
      caseId: uuidv7(),
      userId: USER,
      refType: "order",
      refId: b.orderId,
      amountCents: 2750,
      evidenceDueAt: new Date(START + 10 * DAY).toISOString(),
    });
    // 24 months from 2026-12-02 is 2028-12-02 (731 days, 2028 is a leap year).
    t.advance(731 * DAY);
    await t.h.runDaily(uuidv7());
    expect(t.deleted).toHaveLength(0);
    t.advance(1);
    await t.h.runDaily(uuidv7());
    expect(t.deleted.flat()).toEqual([a.photo]);
    expect(t.copiesErased.flatMap((c) => c.keys)).toEqual([a.photo]);
    const byId = (id: string) => t.memory.state.disputes.find((d) => d.id === id);
    expect(byId(a.disputeId)?.evidenceKeys).toEqual([]);
    expect(byId(b.disputeId)?.evidenceKeys).toEqual([b.photo]);
  });

  it("computes the cutoff as 24 calendar months", () => {
    expect(evidenceCutoff(Date.parse("2026-12-02T12:00:00Z")).toISOString()).toBe(
      "2024-12-02T12:00:00.000Z",
    );
  });

  it("purges keyed answers after 30 days", async () => {
    const t = setup();
    await t.h
      .replyToReview(
        { reviewId: uuidv7(), actor: vendor(), text: "x", idempotencyKey: key() },
        meta(),
      )
      .catch(() => undefined);
    await t.h.createReview(
      { userId: USER, refType: "order", refId: await order(t), rating: 5, idempotencyKey: key() },
      meta(),
    );
    expect(t.memory.state.keyed.size).toBe(1);
    t.advance(31 * DAY);
    await t.h.runDaily(uuidv7());
    expect(t.memory.state.keyed.size).toBe(0);
  });
});
