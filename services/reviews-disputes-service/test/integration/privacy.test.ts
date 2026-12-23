import { orderBookingEvents, userServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";

import { CHARGEBACK_WINDOW_MS } from "../../src/jobs";
import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";
import {
  advance,
  approval,
  bindings,
  booking,
  call,
  DAY,
  deliver,
  envelope,
  events,
  handle,
  holdInsert,
  holdLock,
  inBucket,
  key,
  order,
  pendingAfter,
  photo,
  refusal,
  runDaily,
  sql,
  staff,
  startClock,
  useEpochBase,
  stopClock,
  vendor,
} from "./helpers";

/**
 * Events, erasure, legal holds and retention through the real Worker, Postgres (RLS as
 * `svc_reviews_app`), the real evidence bucket and r2-backup's real Worker behind EVIDENCE_COPIES
 * (the backup copies go through its EvidenceCopiesApi, D-061). Replaced the stand-in tests of
 * test/privacy.test.ts that checked the same with the in-memory store and fake buckets
 * (D-126 item 3).
 * Faked (D-126 item 1): order-booking-service and wallet-payments-service are not merged, so
 * their events (order.*, booking.*, chargeback.*) are built from packages/contracts; user.closed
 * is user-service's, built the same way because no Queue is bound between the two yet.
 */

const setup: Integration = inject("integration");
useEpochBase(3);

/** r2-backup's copy of an original (infra/workers/r2-backup/src/copies.ts: `copies/<sha256>/<etag>`). */
async function backupCopy(k: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(k));
  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  const copy = `copies/${hash}/etag-1`;
  await bindings.EVIDENCE_BACKUP_INSPECT.put(copy, new Uint8Array([1]));
  return copy;
}
const backupHas = async (copy: string) =>
  (await bindings.EVIDENCE_BACKUP_INSPECT.head(copy)) !== null;

describe.skipIf(setup.skip !== undefined)(
  `events, erasure and retention, real Worker, database and r2-backup${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    let user: string;
    let vendorId: string;
    beforeEach(() => {
      startClock();
      user = uuidv7();
      vendorId = uuidv7();
    });
    afterEach(() => {
      stopClock();
      vi.restoreAllMocks();
    });

    const ref = async (refId: string) =>
      (await sql("select * from reviews.refs where ref_id = $1", [refId]))[0] ?? {};
    const dispute = async (disputeId: string) =>
      (await sql("select * from reviews.disputes where id = $1", [disputeId]))[0] ?? {};
    const completed = async (userId: string) =>
      (await sql("select completed_at from reviews.erasures where user_id = $1", [userId]))[0]?.[
        "completed_at"
      ] ?? null;
    const erasureEvents = async (userId: string) =>
      events("privacy.erasure_completed", "userId", userId);

    const openWithPhoto = async () => {
      const orderId = await order(user, vendorId);
      const evidence = await photo("order", orderId);
      const { disputeId } = await call<{ disputeId: string }>("AgentReviewsApi", "openDispute", {
        userId: user,
        refType: "order",
        refId: orderId,
        reason: "damaged",
        description: "Crushed eggs",
        evidenceKeys: [evidence],
        idempotencyKey: key(),
      });
      return { orderId, disputeId, evidence };
    };
    const decide = (disputeId: string) =>
      call("AdminReviewsApi", "resolveDispute", {
        disputeId,
        outcome: "partial_refund",
        refundCents: 600,
        liable: "vendor",
        note: "Eggs",
        actor: staff("finance"),
        approvalIds: [approval(1)],
        idempotencyKey: key(),
      });
    const close = (userId = user) =>
      deliver(userServiceEvents["user.closed"], {
        userId,
        mode: "delete",
        closedAt: new Date(Date.now()).toISOString(),
        erasureDueAt: new Date(Date.now() + 30 * DAY).toISOString(),
      });
    const chargeback = (refId: string, caseId = uuidv7()) =>
      deliver(walletPaymentsEvents["chargeback.opened"], {
        caseId,
        userId: user,
        refType: "order",
        refId,
        amountCents: 2750,
        evidenceDueAt: new Date(Date.now() + 10 * DAY).toISOString(),
      });
    const chargebackClosed = (caseId: string) =>
      deliver(walletPaymentsEvents["chargeback.closed"], {
        caseId,
        outcome: "won",
        amountCents: 2750,
      });

    describe("events (the real queue handler)", () => {
      it("handles each event once (a redelivery changes nothing) and retries one that breaks its contract", async () => {
        const orderId = await order(user, vendorId, { delivered: false, completed: false });
        const { body } = await deliver(orderBookingEvents["order.delivered"], {
          orderId,
          ref: "D12345",
        });
        const first = (await ref(orderId))["fulfilled_at"] as Date;
        const id = (body as { id: string }).id;
        const seen = () =>
          sql("select 1 from reviews.processed_events where event_id::text = $1", [id]);
        expect(await seen()).toHaveLength(1);
        advance(DAY);
        expect(await handle(body)).toBe("ack");
        expect(await seen()).toHaveLength(1);
        expect(((await ref(orderId))["fulfilled_at"] as Date).getTime()).toBe(first.getTime());
        expect(await handle({ type: "order.confirmed", data: {} })).toBe("retry");
        expect(await handle({ type: "pin.set" })).toBe("retry");
      });

      it("acknowledges the booking events it is listed for but does not need, changing nothing", async () => {
        const bookingId = await booking(user, vendorId, { completed: false });
        const before = await ref(bookingId);
        const r = { bookingId, ref: "B12345" };
        const sent = [
          await deliver(orderBookingEvents["booking.on_the_way"], r),
          await deliver(orderBookingEvents["booking.started"], r),
          await deliver(orderBookingEvents["booking.final_quote_sent"], {
            ...r,
            finalAmountCents: 9000,
          }),
          await deliver(orderBookingEvents["booking.cancelled"], {
            ...r,
            by: "user",
            reason: "Changed my mind",
            refundCents: 0,
            late: false,
          }),
        ];
        expect(sent.map((s) => s.outcome)).toEqual(["ack", "ack", "ack", "ack"]);
        for (const { body } of sent) expect(await handle(body)).toBe("ack");
        expect(await ref(bookingId)).toEqual(before);
      });

      it("retries a fulfilment that arrives before its confirmation, then applies it at the producer's time", async () => {
        const lines: string[] = [];
        vi.spyOn(console, "log").mockImplementation((line: unknown) => {
          lines.push(String(line));
        });
        const orderId = uuidv7();
        const deliveredAt = Date.now();
        const early = envelope(orderBookingEvents["order.delivered"], { orderId, ref: "D12345" });
        expect(await handle(early)).toBe("retry");
        // Refused without being recorded as seen, so the queue's redelivery is handled.
        expect(
          await sql("select 1 from reviews.processed_events where event_id::text = $1", [
            (early as { id: string }).id,
          ]),
        ).toHaveLength(0);
        expect(lines.some((l) => l.includes("fulfilment_before_confirmation"))).toBe(true);
        advance(DAY);
        await order(user, vendorId, { orderId, delivered: false, completed: false });
        expect(await handle(early)).toBe("ack");
        expect(((await ref(orderId))["fulfilled_at"] as Date).getTime()).toBe(deliveredAt);
      });

      it("keeps the first fulfilment time, so a later event never moves the window", async () => {
        const deliveredAt = Date.now();
        const orderId = await order(user, vendorId, { completed: false });
        advance(DAY);
        await deliver(orderBookingEvents["order.completed"], { orderId, ref: "D12345" });
        const r = await ref(orderId);
        expect((r["fulfilled_at"] as Date).getTime()).toBe(deliveredAt);
        expect((r["completed_at"] as Date).getTime()).toBe(deliveredAt + DAY);
      });

      it("retries a chargeback's closing that arrives before its opening", async () => {
        const caseId = uuidv7();
        const closing = envelope(walletPaymentsEvents["chargeback.closed"], {
          caseId,
          outcome: "won",
          amountCents: 2750,
        });
        expect(await handle(closing)).toBe("retry");
        await chargeback(uuidv7(), caseId);
        expect(await handle(closing)).toBe("ack");
        expect(
          (await sql("select * from reviews.chargebacks where case_id = $1", [caseId]))[0],
        ).toMatchObject({
          outcome: "won",
          user_id: user,
        });
      });
    });

    describe("erasure (user.closed, docs/ALGORITHMS.md §22)", () => {
      it("erases the customer's part and their evidence (R2 and r2-backup's copies), keeps the outcomes", async () => {
        const { orderId, disputeId, evidence } = await openWithPhoto();
        const second = await photo("order", orderId, 2);
        const copies = [await backupCopy(evidence), await backupCopy(second)];
        await call("AgentReviewsApi", "addDisputeMessage", {
          disputeId,
          author: { type: "customer", userId: user },
          text: "Another photo",
          evidenceKeys: [second],
          idempotencyKey: key(),
        });
        await decide(disputeId);
        const { reviewId } = await call<{ reviewId: string }>("AgentReviewsApi", "createReview", {
          userId: user,
          refType: "order",
          refId: await order(user, vendorId),
          rating: 2,
          text: "Slow",
          idempotencyKey: key(),
        });
        // Past the chargeback window, so the evidence goes now (§22's R2 row).
        advance(CHARGEBACK_WINDOW_MS + 1);
        expect((await close()).outcome).toBe("ack");
        expect(await dispute(disputeId)).toMatchObject({
          outcome: "partial_refund",
          refund_cents: 600,
          user_id: null,
          description: null,
          resolution_note: null,
          evidence_keys: [],
        });
        expect((await dispute(disputeId))["evidence_erased_at"]).not.toBeNull();
        expect(
          await sql("select id from reviews.dispute_messages where dispute_id = $1", [disputeId]),
        ).toHaveLength(0);
        // A published review's text stays, shown as from a former customer.
        expect(
          (await sql("select user_id, text from reviews.reviews where id = $1", [reviewId]))[0],
        ).toEqual({
          user_id: null,
          text: "Slow",
        });
        expect(
          await sql("select ref_id from reviews.refs where user_id = $1", [user]),
        ).toHaveLength(0);
        expect(
          await sql("select method from reviews.idempotency where user_id = $1", [user]),
        ).toHaveLength(0);
        expect([await inBucket(evidence), await inBucket(second)]).toEqual([false, false]);
        expect([await backupHas(copies[0] ?? ""), await backupHas(copies[1] ?? "")]).toEqual([
          false,
          false,
        ]);
        expect((await erasureEvents(user))[0]?.data).toEqual({
          userId: user,
          service: "reviews-disputes-service",
        });
        expect(await completed(user)).not.toBeNull();
      });

      it("drops a hidden review's text, held by moderation or hidden by staff", async () => {
        const held = await call<{ reviewId: string }>("AgentReviewsApi", "createReview", {
          userId: user,
          refType: "order",
          refId: await order(user, vendorId),
          rating: 1,
          text: "call me 2045550142",
          idempotencyKey: key(),
        });
        const hidden = await call<{ reviewId: string }>("AgentReviewsApi", "createReview", {
          userId: user,
          refType: "order",
          refId: await order(user, vendorId),
          rating: 1,
          text: "Ask for Marie at the till",
          idempotencyKey: key(),
        });
        await call("AdminReviewsApi", "hideReview", {
          reviewId: hidden.reviewId,
          actor: staff("support"),
          reason: "names a person",
          idempotencyKey: key(),
        });
        await close();
        expect(
          await sql("select text from reviews.reviews where id = any($1::uuid[])", [
            [held.reviewId, hidden.reviewId],
          ]),
        ).toEqual([{ text: null }, { text: null }]);
      });

      it("deletes the unpublished events that name the customer, and only those", async () => {
        const other = uuidv7();
        const { disputeId } = await openWithPhoto();
        await decide(disputeId);
        const mine = await call<{ reviewId: string }>("AgentReviewsApi", "createReview", {
          userId: user,
          refType: "order",
          refId: await order(user, vendorId),
          rating: 4,
          idempotencyKey: key(),
        });
        const theirs = await call<{ reviewId: string }>("AgentReviewsApi", "createReview", {
          userId: other,
          refType: "order",
          refId: await order(other, vendorId),
          rating: 5,
          idempotencyKey: key(),
        });
        advance(CHARGEBACK_WINDOW_MS + 1);
        await close();
        expect(await events("dispute.opened", "disputeId", disputeId)).toHaveLength(0);
        expect(await events("review.created", "reviewId", mine.reviewId)).toHaveLength(0);
        expect(await events("review.created", "reviewId", theirs.reviewId)).toHaveLength(1);
        expect(await erasureEvents(user)).toHaveLength(1);
      });

      it("a confirmation that arrives after the erasure keeps no link to the customer", async () => {
        await close();
        const orderId = await order(user, vendorId);
        expect(await ref(orderId)).toMatchObject({ user_id: null });
      });

      it("a review written while the erasure runs keeps no link to the customer", async () => {
        const orderId = await order(user, vendorId);
        // The review has read whose order it is, and waits at its insert for under a second.
        const undo = await holdInsert(
          `insert into reviews.reviews (id, ref_type, ref_id, ref, vendor_id, rating, status)
           values ($1, 'order', $2, 'D12345', $3, 5, 'published')`,
          [uuidv7(), orderId, vendorId],
        );
        const writing = call<{ reviewId: string }>("AgentReviewsApi", "createReview", {
          userId: user,
          refType: "order",
          refId: orderId,
          rating: 4,
          text: "Quick",
          idempotencyKey: key(),
        });
        const inserting = await pendingAfter(writing, 400);
        const closing = close();
        await pendingAfter(closing, 700);
        await undo();
        expect(inserting).toBe(true);
        const { reviewId } = await writing;
        expect((await closing).outcome).toBe("ack");
        expect(await completed(user)).not.toBeNull();
        expect(
          (await sql("select user_id, text from reviews.reviews where id = $1", [reviewId]))[0],
        ).toEqual({ user_id: null, text: "Quick" });
        expect(
          await sql("select method from reviews.idempotency where user_id = $1", [user]),
        ).toHaveLength(0);
        expect(await events("review.created", "reviewId", reviewId)).toHaveLength(0);
      });

      it("a review that comes after the erasure started waits for it, then finds no order", async () => {
        const orderId = await order(user, vendorId);
        // The erasure holds the customer's lock while it waits for the evidence lock.
        const release = await holdLock("evidence", "all");
        const closing = close();
        const erasing = await pendingAfter(closing, 400);
        const writing = refusal(
          call("AgentReviewsApi", "createReview", {
            userId: user,
            refType: "order",
            refId: orderId,
            rating: 4,
            idempotencyKey: key(),
          }),
        );
        const waiting = await pendingAfter(writing, 400);
        await release();
        expect([erasing, waiting]).toEqual([true, true]);
        expect((await closing).outcome).toBe("ack");
        expect(await writing).toBe("NOT_FOUND");
        expect(
          await sql("select id from reviews.reviews where ref_id = $1", [orderId]),
        ).toHaveLength(0);
      });

      it("a confirmation handled while the erasure runs keeps no link to the customer", async () => {
        const orderId = uuidv7();
        // The confirmation has read that the customer is not erased, and waits at its insert.
        const undo = await holdInsert(
          "insert into reviews.refs (ref_type, ref_id, ref, vendor_id) values ('order', $1, 'D12345', $2)",
          [orderId, vendorId],
        );
        const confirming = order(user, vendorId, { orderId, delivered: false, completed: false });
        const inserting = await pendingAfter(confirming, 400);
        const closing = close();
        await pendingAfter(closing, 700);
        await undo();
        expect(inserting).toBe(true);
        await confirming;
        expect((await closing).outcome).toBe("ack");
        expect(await completed(user)).not.toBeNull();
        expect(await ref(orderId)).toMatchObject({ vendor_id: vendorId, user_id: null });
      });
    });

    describe("legal holds (D-059) and the chargeback window", () => {
      it("waits while a dispute is open, then the daily job finishes it; its evidence waits for the window", async () => {
        const { disputeId, evidence } = await openWithPhoto();
        await close();
        expect(await erasureEvents(user)).toHaveLength(0);
        expect(await dispute(disputeId)).toMatchObject({
          description: "Crushed eggs",
          user_id: user,
        });
        expect(await inBucket(evidence)).toBe(true);
        await decide(disputeId);
        await runDaily();
        expect(await erasureEvents(user)).toHaveLength(1);
        expect(await dispute(disputeId)).toMatchObject({ description: null, user_id: null });
        expect(await inBucket(evidence)).toBe(true);
      });

      it("waits while a chargeback is open, and finishes once it closes", async () => {
        const caseId = uuidv7();
        await chargeback(uuidv7(), caseId);
        await close();
        expect(await erasureEvents(user)).toHaveLength(0);
        await chargebackClosed(caseId);
        await runDaily();
        expect(await erasureEvents(user)).toHaveLength(1);
        expect(
          (await sql("select user_id from reviews.chargebacks where case_id = $1", [caseId]))[0],
        ).toEqual({ user_id: null });
      });

      it("a chargeback that arrives while the erasure waits still holds it", async () => {
        const { disputeId } = await openWithPhoto();
        await close();
        await chargeback(uuidv7());
        await decide(disputeId);
        await runDaily();
        expect(await erasureEvents(user)).toHaveLength(0);
        expect(await completed(user)).toBeNull();
      });

      it("keeps evidence through the chargeback window and under an open chargeback after it, then deletes it with its copies", async () => {
        const { orderId, disputeId, evidence } = await openWithPhoto();
        const second = await photo("order", orderId, 2);
        const copies = [await backupCopy(evidence), await backupCopy(second)];
        await call("VendorPortalApi", "addDisputeMessage", {
          disputeId,
          author: { type: "vendor", actor: vendor(vendorId) },
          text: "Packed with care",
          evidenceKeys: [second],
          idempotencyKey: key(),
        });
        await decide(disputeId);
        await close();
        // The customer's part goes now; the photos wait for the window (kept in evidence_retained).
        expect(await erasureEvents(user)).toHaveLength(1);
        expect(
          await sql("select id from reviews.dispute_messages where dispute_id = $1", [disputeId]),
        ).toHaveLength(0);
        expect(
          await sql("select key from reviews.evidence_retained where dispute_id = $1", [disputeId]),
        ).toEqual([{ key: second }]);
        expect([await inBucket(evidence), await inBucket(second)]).toEqual([true, true]);
        // A chargeback on that order after the erasure: no link to the customer, and a hold.
        const caseId = uuidv7();
        await chargeback(orderId, caseId);
        expect(
          (await sql("select user_id from reviews.chargebacks where case_id = $1", [caseId]))[0],
        ).toEqual({ user_id: null });
        advance(CHARGEBACK_WINDOW_MS + 1);
        await runDaily();
        expect([await inBucket(evidence), await inBucket(second)]).toEqual([true, true]);
        await chargebackClosed(caseId);
        await runDaily();
        expect([await inBucket(evidence), await inBucket(second)]).toEqual([false, false]);
        expect([await backupHas(copies[0] ?? ""), await backupHas(copies[1] ?? "")]).toEqual([
          false,
          false,
        ]);
        expect(
          await sql("select key from reviews.evidence_retained where dispute_id = $1", [disputeId]),
        ).toHaveLength(0);
      });

      it("deletes an erased customer's evidence the day the chargeback window ends, not before", async () => {
        const { disputeId, evidence } = await openWithPhoto();
        await decide(disputeId);
        await close();
        advance(CHARGEBACK_WINDOW_MS);
        await runDaily();
        expect(await inBucket(evidence)).toBe(true);
        advance(1);
        await runDaily();
        expect(await inBucket(evidence)).toBe(false);
      });

      it("a chargeback and an erasure each wait for the evidence lock held by another transaction", async () => {
        const { orderId, disputeId } = await openWithPhoto();
        await decide(disputeId);
        advance(CHARGEBACK_WINDOW_MS + 1);
        let release = await holdLock("evidence", "all");
        const held = chargeback(orderId);
        expect(await pendingAfter(held, 700)).toBe(true);
        await release();
        expect((await held).outcome).toBe("ack");
        await deliver(walletPaymentsEvents["chargeback.closed"], {
          caseId:
            (
              await sql<{ case_id: string }>(
                "select case_id from reviews.chargebacks where ref_id = $1",
                [orderId],
              )
            )[0]?.case_id ?? "",
          outcome: "won",
          amountCents: 2750,
        });
        release = await holdLock("evidence", "all");
        const closing = close();
        expect(await pendingAfter(closing, 700)).toBe(true);
        expect(await erasureEvents(user)).toHaveLength(0);
        await release();
        expect((await closing).outcome).toBe("ack");
        expect(await erasureEvents(user)).toHaveLength(1);
      });

      it("a chargeback waits past the 5-second statement limit for the evidence lock, and is recorded", async () => {
        const { orderId } = await openWithPhoto();
        const caseId = uuidv7();
        const release = await holdLock("evidence", "all");
        const held = chargeback(orderId, caseId);
        const waiting = await pendingAfter(held, 7_000);
        await release();
        expect(waiting).toBe(true);
        expect((await held).outcome).toBe("ack");
        expect(
          await sql("select case_id from reviews.chargebacks where case_id = $1", [caseId]),
        ).toHaveLength(1);
      });

      it("a chargeback racing the erasure never leaves a hold on evidence already gone", async () => {
        const { orderId, disputeId, evidence } = await openWithPhoto();
        await decide(disputeId);
        advance(CHARGEBACK_WINDOW_MS + 1);
        const caseId = uuidv7();
        // Both at once, on two connections: the erasure's and the chargeback's transaction locks.
        const [closed, held] = await Promise.all([close(), chargeback(orderId, caseId)]);
        expect([closed.outcome, held.outcome]).toEqual(["ack", "ack"]);
        const [cb] = await sql<{ user_id: string | null }>(
          "select user_id from reviews.chargebacks where case_id = $1",
          [caseId],
        );
        if ((await completed(user)) !== null) {
          // The erasure went first: the chargeback came after it and names no one.
          expect(cb?.user_id).toBeNull();
          expect(await inBucket(evidence)).toBe(false);
        } else {
          // The chargeback went first: it holds the erasure, and the evidence is all still there.
          expect(cb?.user_id).toBe(user);
          expect(await inBucket(evidence)).toBe(true);
          expect(await dispute(disputeId)).toMatchObject({ description: "Crushed eggs" });
        }
      });
    });

    describe("retention (the real daily job)", () => {
      it("deletes evidence 24 months after a dispute closed, not before, and not under a chargeback", async () => {
        const a = await openWithPhoto();
        const b = await openWithPhoto();
        const copy = await backupCopy(a.evidence);
        await decide(a.disputeId);
        await decide(b.disputeId);
        await chargeback(b.orderId);
        // 24 calendar months from this test's start (a Wednesday in 2030 + n years).
        const closedAt = new Date(Date.now());
        const due = new Date(closedAt);
        due.setUTCMonth(due.getUTCMonth() + 24);
        advance(due.getTime() - closedAt.getTime());
        await runDaily();
        expect(await inBucket(a.evidence)).toBe(true);
        advance(1);
        await runDaily();
        expect(await inBucket(a.evidence)).toBe(false);
        expect(await backupHas(copy)).toBe(false);
        expect(await inBucket(b.evidence)).toBe(true);
        expect((await dispute(a.disputeId))["evidence_keys"]).toEqual([]);
        expect((await dispute(b.disputeId))["evidence_keys"]).toEqual([b.evidence]);
      });

      const logged = () => {
        const lines: string[] = [];
        vi.spyOn(console, "log").mockImplementation((line: unknown) => {
          lines.push(String(line));
        });
        return (message: string) =>
          lines
            .map((l) => JSON.parse(l) as Record<string, unknown>)
            .filter((l) => l["message"] === message);
      };

      it("clears a backlog of evidence in rounds, 1,000 photos at most in one run, the rest untouched", async () => {
        // What earlier tests left due goes first, so the counts below are this test's own.
        await runDaily();
        const closedAt = Date.now();
        // 1,001 decided disputes, closed a second apart, each naming a photo: the backlog a long
        // outage would leave. One call to r2-backup takes 100.
        await sql(
          `with refs as (
             insert into reviews.refs (ref_type, ref_id, ref, vendor_id, created_at)
             select 'order', gen_random_uuid(), 'D12345', $1, $2::timestamptz
             from generate_series(1, 1001) returning ref_id)
           insert into reviews.disputes (id, ref_type, ref_id, vendor_id, reason, status, outcome,
             refund_cents, liable, resolved_by, vendor_due_at, sla_due_at, created_at, resolved_at,
             evidence_keys)
           select gen_random_uuid(), 'order', ref_id, $1, 'damaged', 'rejected', 'none', 0,
             'platform', 'staff-1', $2::timestamptz + interval '1 day',
             $2::timestamptz + interval '1 day', $2,
             $2::timestamptz + row_number() over (order by ref_id) * interval '1 second',
             array['order/' || ref_id || '/photo-1.jpg']
           from refs`,
          [vendorId, new Date(closedAt)],
        );
        // The files themselves for two of them: one of the second round, and the last to close.
        const upload = async (nth: number) => {
          const [row] = await sql<{ ref_id: string }>(
            "select ref_id from reviews.disputes where vendor_id = $1 order by resolved_at offset $2 limit 1",
            [vendorId, nth - 1],
          );
          const k = await photo("order", row?.ref_id ?? "");
          return { k, copy: await backupCopy(k) };
        };
        const second = await upload(150);
        const last = await upload(1001);
        const kept = async ({ k, copy }: { k: string; copy: string }) => [
          await inBucket(k),
          await backupHas(copy),
        ];
        const left = async () =>
          (
            await sql<{ n: number }>(
              "select count(*)::int as n from reviews.disputes where vendor_id = $1 and evidence_erased_at is null",
              [vendorId],
            )
          )[0]?.n;
        advance(25 * 31 * DAY);
        const lines = logged();
        await runDaily();
        expect(lines("daily_backlog")).toMatchObject([{ part: "expired_evidence" }]);
        expect(lines("evidence_expired")).toMatchObject([{ disputes: 1000 }]);
        expect(await left()).toBe(1);
        expect(await kept(second)).toEqual([false, false]);
        expect(await kept(last)).toEqual([true, true]);
        await runDaily();
        expect(await left()).toBe(0);
        expect(await kept(last)).toEqual([false, false]);
        expect(lines("daily_backlog")).toHaveLength(1);
      });

      /** Erasures asked for now, a second apart, in the order given. */
      const askErasures = (ids: string[]) =>
        sql(
          `insert into reviews.erasures (user_id, requested_at)
           select id, $2::timestamptz + n * interval '1 second'
           from unnest($1::uuid[]) with ordinality as ids (id, n)`,
          [ids, new Date(Date.now())],
        );
      const pendingErasures = async () =>
        (
          await sql<{ user_id: string }>(
            "select user_id from reviews.erasures where completed_at is null",
          )
        ).map((r) => r.user_id);

      it("finishes more than one batch of pending erasures past one held and one failing, each tried once, then fails the run", async () => {
        const { disputeId } = await openWithPhoto();
        await close();
        // An id no event can carry (they take UUID v7): its erasure fails on the real stack too.
        const failing = crypto.randomUUID();
        // After the held one, so these two are in every batch.
        const others = Array.from({ length: 120 }, () => uuidv7());
        await askErasures([failing, ...others]);
        const lines = logged();
        const run = await runDaily().then(
          () => "succeeded",
          (error: unknown) => (error as Error).message,
        );
        const pending = await pendingErasures();
        await sql("delete from reviews.erasures where user_id = $1", [failing]);
        expect(run).toBe("daily job failed: pending_erasures");
        expect(pending).toEqual(expect.arrayContaining([user, failing]));
        expect(pending.filter((id) => others.includes(id))).toEqual([]);
        expect(lines("erasure_failed")).toHaveLength(1);
        expect(lines("daily_part_failed")).toMatchObject([{ part: "pending_erasures", failed: 1 }]);
        expect(lines("daily_backlog")).toEqual([]);
        expect(await dispute(disputeId)).toMatchObject({ user_id: user });
        // The next day's run has nothing that fails, so it succeeds.
        await runDaily();
      });

      it("takes three batches of pending erasures in one run and says more are left", async () => {
        await runDaily();
        // Those a hold of an earlier test keeps are the oldest: they are in every batch.
        const held = (await pendingErasures()).length;
        const ids = Array.from({ length: 301 }, () => uuidv7());
        await askErasures(ids);
        const left = async () => (await pendingErasures()).filter((id) => ids.includes(id)).length;
        const lines = logged();
        await runDaily();
        expect(lines("daily_backlog")).toMatchObject([{ part: "pending_erasures" }]);
        expect(await left()).toBe(301 - 3 * (100 - held));
        await runDaily();
        expect(await left()).toBe(0);
        expect(lines("daily_backlog")).toHaveLength(1);
      });

      it("purges keyed answers after 30 days, not before", async () => {
        // A keyed answer's time is the database's own (`created_at` default): this test runs on
        // the real clock so the Worker's and the database's agree, then moves the Worker's.
        vi.useRealTimers();
        const k = key();
        await call("AgentReviewsApi", "createReview", {
          userId: user,
          refType: "order",
          refId: await order(user, vendorId),
          rating: 5,
          idempotencyKey: k,
        });
        const kept = () =>
          sql("select method from reviews.idempotency where idempotency_key = $1", [k]);
        expect(await kept()).toHaveLength(1);
        await runDaily();
        expect(await kept()).toHaveLength(1);
        vi.useFakeTimers({ toFake: ["Date"] });
        const created = Date.now();
        vi.setSystemTime(created + 29 * DAY);
        await runDaily();
        expect(await kept()).toHaveLength(1);
        vi.setSystemTime(created + 31 * DAY);
        await runDaily();
        expect(await kept()).toHaveLength(0);
      });
    });
  },
);
