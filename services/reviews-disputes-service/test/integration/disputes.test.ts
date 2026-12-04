import { orderBookingEvents } from "@heydovo/contracts";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";
import {
  advance,
  approval,
  booking,
  call,
  DAY,
  deliver,
  events,
  HOUR,
  key,
  order,
  photo,
  refusal,
  runTimers,
  sql,
  staff,
  startClock,
  useEpochBase,
  stopClock,
  vendor,
} from "./helpers";

/**
 * Disputes through the real Worker and Postgres (RLS as `svc_reviews_app`): the policy windows
 * from order-booking's events, evidence keys checked in the real R2 bucket, the vendor window
 * and SLA timers through the real cron handler, the thread, and the decision with its staff
 * approvals. Replaced the stand-in tests of test/disputes.test.ts that checked the same through
 * the in-memory store (D-126 item 3).
 * Faked (D-126 item 1): order-booking-service is not merged, so its events are built from
 * packages/contracts; admin-service and auth-security do not call in here yet, so the approval
 * ids are shaped as the contract says (this service only counts them, the wallet redeems them).
 */

const setup: Integration = inject("integration");
useEpochBase(2);

describe.skipIf(setup.skip !== undefined)(
  `disputes, real Worker and database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    let user: string;
    let vendorId: string;
    let start: number;
    beforeEach(() => {
      start = startClock();
      user = uuidv7();
      vendorId = uuidv7();
    });
    afterEach(() => {
      stopClock();
      vi.restoreAllMocks();
    });

    const open = (refId: string, extra: Record<string, unknown> = {}) =>
      call<{ disputeId: string; status: string; slaDueAt: string }>(
        "AgentReviewsApi",
        "openDispute",
        {
          userId: user,
          refType: "order",
          refId,
          reason: "missing",
          description: "The bread was not in the bag",
          evidenceKeys: [],
          idempotencyKey: key(),
          ...extra,
        },
      );
    const resolve = (disputeId: string, extra: Record<string, unknown> = {}) =>
      call<Record<string, unknown>>("AdminReviewsApi", "resolveDispute", {
        disputeId,
        outcome: "partial_refund",
        refundCents: 500,
        liable: "vendor",
        note: "Bread missing, photo shows the bag",
        actor: staff("support"),
        approvalIds: [approval(1)],
        idempotencyKey: key(),
        ...extra,
      });
    const row = async (disputeId: string) =>
      (await sql("select * from reviews.disputes where id = $1", [disputeId]))[0] ?? {};
    const messages = async (disputeId: string) =>
      sql("select * from reviews.dispute_messages where dispute_id = $1", [disputeId]);

    describe("opening: the policy windows", () => {
      it("opens within 24 hours of delivery, awaiting the vendor (48 h), with dispute.opened", async () => {
        const orderId = await order(user, vendorId, { completed: false });
        advance(23 * HOUR);
        const out = await open(orderId, { evidenceKeys: [await photo("order", orderId)] });
        expect(out.status).toBe("awaiting_vendor");
        const [event] = await events("dispute.opened", "disputeId", out.disputeId);
        expect(event?.data).toMatchObject({
          disputeId: out.disputeId,
          userId: user,
          reason: "missing",
        });
        expect(JSON.stringify(event)).not.toContain("bread");
        const stored = await row(out.disputeId);
        expect((stored["vendor_due_at"] as Date).getTime()).toBe(start + 23 * HOUR + 48 * HOUR);
        expect(stored["evidence_keys"]).toEqual([`order/${orderId}/photo-1.jpg`]);
      });

      it("refuses an order past its 24 hours, and one never delivered (NOT_ELIGIBLE)", async () => {
        const late = await order(user, vendorId);
        advance(24 * HOUR + 1);
        expect(await refusal(open(late))).toBe("NOT_ELIGIBLE");
        const undelivered = await order(user, vendorId, { delivered: false, completed: false });
        expect(await refusal(open(undelivered))).toBe("NOT_ELIGIBLE");
        expect(
          await sql("select id from reviews.disputes where ref_id = any($1::uuid[])", [
            [late, undelivered],
          ]),
        ).toHaveLength(0);
      });

      it("gives a trade 7 days from completion, and a no-show its window too", async () => {
        const job = await booking(user, vendorId);
        advance(7 * DAY);
        expect((await open(job, { refType: "booking", reason: "quality" })).status).toBe(
          "awaiting_vendor",
        );
        const late = await booking(user, vendorId);
        advance(7 * DAY + 1);
        expect(await refusal(open(late, { refType: "booking", reason: "quality" }))).toBe(
          "NOT_ELIGIBLE",
        );
        const noShow = await booking(user, vendorId, { completed: false });
        await deliver(orderBookingEvents["booking.no_show"], {
          bookingId: noShow,
          ref: "B12345",
          by: "user",
        });
        expect((await open(noShow, { refType: "booking", reason: "no_show" })).status).toBe(
          "awaiting_vendor",
        );
      });

      it("refuses a reason that does not fit the ref, another customer's order and a second dispute", async () => {
        expect(await refusal(open(await order(user, vendorId), { reason: "no_show" }))).toBe(
          "NOT_ELIGIBLE",
        );
        expect(
          await refusal(
            open(await booking(user, vendorId), { refType: "booking", reason: "missing" }),
          ),
        ).toBe("NOT_ELIGIBLE");
        expect(await refusal(open(await order(uuidv7(), vendorId)))).toBe("NOT_FOUND");
        const mine = await order(user, vendorId);
        await open(mine);
        expect(await refusal(open(mine))).toBe("CONFLICT");
      });

      it("refuses evidence not in the bucket, repeated, climbing out, or filed under another order", async () => {
        const orderId = await order(user, vendorId);
        const mine = await photo("order", orderId);
        const foreign = await photo("order", await order(user, vendorId));
        for (const keys of [
          [`order/${orderId}/missing.jpg`],
          [mine, mine],
          ["../x"],
          ["/abs"],
          [foreign],
        ]) {
          expect(await refusal(open(orderId, { evidenceKeys: keys }))).toBe("VALIDATION_FAILED");
        }
        expect(
          await sql("select id from reviews.disputes where ref_id = $1", [orderId]),
        ).toHaveLength(0);
        const { disputeId } = await open(orderId);
        expect(
          await refusal(
            call("VendorPortalApi", "addDisputeMessage", {
              disputeId,
              author: { type: "vendor", actor: vendor(vendorId) },
              text: "See this one",
              evidenceKeys: [foreign],
              idempotencyKey: key(),
            }),
          ),
        ).toBe("VALIDATION_FAILED");
        expect(await messages(disputeId)).toHaveLength(0);
      });

      it("masks a card number in the description before it is stored", async () => {
        const { disputeId } = await open(await order(user, vendorId), {
          description: "charged on 4111 1111 1111 1111 twice",
        });
        expect((await row(disputeId))["description"]).toBe("charged on [REDACTED_CARD] twice");
      });
    });

    describe("timers (the real cron handler)", () => {
      it("counts the SLA as 3 business days and sends the dispute back to staff once the vendor's 48 hours pass, once", async () => {
        const { disputeId, slaDueAt } = await open(await order(user, vendorId));
        // A Wednesday at noon: the following Monday at noon.
        expect(slaDueAt).toBe(new Date(start + 5 * DAY).toISOString());
        advance(48 * HOUR - 1);
        await runTimers();
        expect(await events("dispute.updated", "disputeId", disputeId)).toHaveLength(0);
        advance(1);
        await runTimers();
        await runTimers();
        const updated = await events("dispute.updated", "disputeId", disputeId);
        expect(updated).toHaveLength(1);
        expect(updated[0]?.data).toMatchObject({ disputeId, status: "open" });
        expect(await row(disputeId)).toMatchObject({ status: "open" });
        expect((await row(disputeId))["vendor_lapsed_at"]).not.toBeNull();
      });

      it("flags a dispute past its SLA once (logged at warn), never a closed one", async () => {
        const lines: string[] = [];
        vi.spyOn(console, "log").mockImplementation((line: unknown) => {
          lines.push(String(line));
        });
        const { disputeId } = await open(await order(user, vendorId));
        const closed = await open(await order(user, vendorId));
        await resolve(closed.disputeId, {
          outcome: "none",
          refundCents: 0,
          approvalIds: undefined,
        });
        advance(5 * DAY);
        await runTimers();
        await runTimers();
        const flagged = lines.filter((l) => l.includes("dispute_sla_overdue"));
        expect(flagged.filter((l) => l.includes(disputeId))).toHaveLength(1);
        expect(flagged.some((l) => l.includes(closed.disputeId))).toBe(false);
        expect((await row(disputeId))["sla_flagged_at"]).not.toBeNull();
        expect((await row(closed.disputeId))["sla_flagged_at"]).toBeNull();
      });
    });

    describe("the thread", () => {
      it("moves the dispute back to staff when the vendor answers, with dispute.updated", async () => {
        const orderId = await order(user, vendorId);
        const { disputeId } = await open(orderId);
        const out = await call<{ status: string }>("VendorPortalApi", "addDisputeMessage", {
          disputeId,
          author: { type: "vendor", actor: vendor(vendorId) },
          text: "We packed it, see the photo",
          evidenceKeys: [await photo("order", orderId, 2)],
          idempotencyKey: key(),
        });
        expect(out.status).toBe("open");
        expect((await events("dispute.updated", "disputeId", disputeId))[0]?.data).toMatchObject({
          status: "open",
        });
        expect(await messages(disputeId)).toHaveLength(1);
      });

      it("lets the customer and staff write, staff without changing the status", async () => {
        const { disputeId } = await open(await order(user, vendorId));
        const customer = await call<{ status: string }>("AgentReviewsApi", "addDisputeMessage", {
          disputeId,
          author: { type: "customer", userId: user },
          text: "More detail",
          idempotencyKey: key(),
        });
        const ops = await call<{ status: string }>("AdminReviewsApi", "addDisputeMessage", {
          disputeId,
          author: { type: "staff", actor: staff("ops") },
          text: "Looking",
          idempotencyKey: key(),
        });
        expect([customer.status, ops.status]).toEqual(["awaiting_vendor", "awaiting_vendor"]);
        expect(await events("dispute.updated", "disputeId", disputeId)).toHaveLength(0);
        expect(await messages(disputeId)).toHaveLength(2);
      });

      it("refuses another customer, another vendor, vendor staff, and a closed dispute", async () => {
        const { disputeId } = await open(await order(user, vendorId));
        const msg = (entrypoint: "AgentReviewsApi" | "VendorPortalApi", author: unknown) =>
          call(entrypoint, "addDisputeMessage", {
            disputeId,
            author,
            text: "hi",
            idempotencyKey: key(),
          });
        expect(await refusal(msg("AgentReviewsApi", { type: "customer", userId: uuidv7() }))).toBe(
          "NOT_FOUND",
        );
        expect(
          await refusal(msg("VendorPortalApi", { type: "vendor", actor: vendor(uuidv7()) })),
        ).toBe("NOT_FOUND");
        expect(
          await refusal(
            msg("VendorPortalApi", { type: "vendor", actor: vendor(vendorId, { role: "staff" }) }),
          ),
        ).toBe("FORBIDDEN");
        await resolve(disputeId, {
          outcome: "replacement",
          refundCents: 0,
          approvalIds: undefined,
        });
        expect(await refusal(msg("AgentReviewsApi", { type: "customer", userId: user }))).toBe(
          "INVALID_TRANSITION",
        );
        expect(await messages(disputeId)).toHaveLength(0);
      });
    });

    describe("the decision: refund outcomes and their approvals", () => {
      it("resolves a refund with its approval and carries the ids in dispute.resolved", async () => {
        const { disputeId } = await open(await order(user, vendorId));
        expect(await resolve(disputeId)).toEqual({
          disputeId,
          status: "resolved",
          outcome: "partial_refund",
          refundCents: 500,
        });
        expect((await events("dispute.resolved", "disputeId", disputeId))[0]?.data).toMatchObject({
          disputeId,
          outcome: "partial_refund",
          refundCents: 500,
          liable: "vendor",
          approvalIds: [approval(1)],
        });
        expect(await row(disputeId)).toMatchObject({ approval_count: 1, status: "resolved" });
      });

      it("takes one approval at the threshold; above it two different ones", async () => {
        const atThreshold = await open(await order(user, vendorId));
        await resolve(atThreshold.disputeId, { refundCents: 10_000 });
        expect(await row(atThreshold.disputeId)).toMatchObject({ status: "resolved" });
        const { disputeId } = await open(await order(user, vendorId));
        for (const approvalIds of [[approval(1)], [approval(1), approval(1)]]) {
          expect(await refusal(resolve(disputeId, { refundCents: 10_001, approvalIds }))).toBe(
            "STAFF_APPROVAL_REQUIRED",
          );
        }
        expect(await events("dispute.resolved", "disputeId", disputeId)).toHaveLength(0);
        await resolve(disputeId, {
          outcome: "full_refund",
          refundCents: 10_001,
          approvalIds: [approval(1), approval(2)],
        });
        expect(
          (await events("dispute.resolved", "disputeId", disputeId))[0]?.data["approvalIds"],
        ).toHaveLength(2);
        expect(await row(disputeId)).toMatchObject({ approval_count: 2 });
      });

      it("refuses a refund above $1,000,000, without approvals, and approvals on no refund (VALIDATION_FAILED)", async () => {
        const { disputeId } = await open(await order(user, vendorId));
        expect(
          await refusal(
            resolve(disputeId, {
              outcome: "full_refund",
              refundCents: 100_000_001,
              approvalIds: [approval(1), approval(2)],
            }),
          ),
        ).toBe("VALIDATION_FAILED");
        expect(await refusal(resolve(disputeId, { approvalIds: undefined }))).toBe(
          "VALIDATION_FAILED",
        );
        expect(await refusal(resolve(disputeId, { outcome: "replacement", refundCents: 0 }))).toBe(
          "VALIDATION_FAILED",
        );
        expect(await row(disputeId)).toMatchObject({ status: "awaiting_vendor" });
      });

      it("rejects with outcome none and no approvals, and refuses deciding twice", async () => {
        const { disputeId } = await open(await order(user, vendorId));
        expect(
          await resolve(disputeId, {
            outcome: "none",
            refundCents: 0,
            liable: "platform",
            approvalIds: undefined,
          }),
        ).toMatchObject({ status: "rejected", refundCents: 0 });
        expect(
          (await events("dispute.resolved", "disputeId", disputeId))[0]?.data["approvalIds"],
        ).toBeUndefined();
        expect(await refusal(resolve(disputeId))).toBe("INVALID_TRANSITION");
      });

      it("refuses ops staff and an unknown dispute, and never logs the approval ids or the note", async () => {
        const lines: string[] = [];
        vi.spyOn(console, "log").mockImplementation((line: unknown) => {
          lines.push(String(line));
        });
        const { disputeId } = await open(await order(user, vendorId));
        expect(await refusal(resolve(disputeId, { actor: staff("ops") }))).toBe("NOT_FOUND");
        expect(await refusal(resolve(uuidv7()))).toBe("NOT_FOUND");
        await resolve(disputeId, { refundCents: 20_000, approvalIds: [approval(7)] }).catch(
          () => undefined,
        );
        await resolve(disputeId, { approvalIds: [approval(8)] });
        expect(lines.length).toBeGreaterThan(0);
        expect(lines.join("\n")).not.toContain(approval(7));
        expect(lines.join("\n")).not.toContain(approval(8));
        expect(lines.join("\n")).not.toContain("Bread missing");
      });
    });
  },
);
