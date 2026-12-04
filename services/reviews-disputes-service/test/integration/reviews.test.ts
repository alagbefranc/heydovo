import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";
import {
  advance,
  booking,
  call,
  DAY,
  events,
  key,
  order,
  refusal,
  sql,
  staff,
  startClock,
  useEpochBase,
  stopClock,
  vendor,
} from "./helpers";

/**
 * Reviews through the real Worker and Postgres (RLS as `svc_reviews_app`): eligibility from
 * order-booking's events through the real queue handler, one review per order, a rating 1 to 5,
 * moderation, one vendor reply, the vendor's list and the staff hide. Replaced the stand-in tests
 * of test/reviews.test.ts that checked the same through the in-memory store (D-126 item 3).
 * Faked (D-126 item 1): order-booking-service is not merged, so its events are built from
 * packages/contracts and handed to the queue handler as its outbox would publish them.
 */

const setup: Integration = inject("integration");
useEpochBase(1);

describe.skipIf(setup.skip !== undefined)(
  `reviews, real Worker and database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    let user: string;
    let other: string;
    let vendorId: string;
    beforeEach(() => {
      startClock();
      user = uuidv7();
      other = uuidv7();
      vendorId = uuidv7();
    });
    afterEach(stopClock);

    const review = (refId: string, extra: Record<string, unknown> = {}) =>
      call<{ reviewId: string; status: string }>("AgentReviewsApi", "createReview", {
        userId: user,
        refType: "order",
        refId,
        rating: 5,
        idempotencyKey: key(),
        ...extra,
      });
    const row = async (reviewId: string) =>
      (await sql("select * from reviews.reviews where id = $1", [reviewId]))[0] ?? {};

    it("publishes one review for a completed order, with review.created and no text in it", async () => {
      const orderId = await order(user, vendorId);
      const out = await review(orderId, { text: "Fresh and on time", lang: "en" });
      expect(out.status).toBe("published");
      const [event] = await events("review.created", "reviewId", out.reviewId);
      expect(event?.data).toEqual({
        reviewId: out.reviewId,
        vendorId,
        refType: "order",
        refId: orderId,
        rating: 5,
        status: "published",
      });
      expect(JSON.stringify(event)).not.toContain("Fresh");
      expect(await row(out.reviewId)).toMatchObject({ user_id: user, text: "Fresh and on time" });
    });

    it("refuses a delivered order not yet COMPLETED (NOT_ELIGIBLE); accepts a completed booking", async () => {
      expect(await refusal(review(await order(user, vendorId, { completed: false })))).toBe(
        "NOT_ELIGIBLE",
      );
      const out = await review(await booking(user, vendorId), { refType: "booking", rating: 4 });
      expect(out.status).toBe("published");
    });

    it("refuses another customer's order, an unknown one, a second review (CONFLICT) and a rating of 6", async () => {
      expect(await refusal(review(await order(other, vendorId)))).toBe("NOT_FOUND");
      expect(await refusal(review(uuidv7()))).toBe("NOT_FOUND");
      const mine = await order(user, vendorId);
      expect(await refusal(review(mine, { rating: 6 }))).toBe("VALIDATION_FAILED");
      await review(mine);
      expect(await refusal(review(mine))).toBe("CONFLICT");
      expect(await sql("select id from reviews.reviews where ref_id = $1", [mine])).toHaveLength(1);
    });

    it("answers a retry with the same key the same, and refuses the key with another input", async () => {
      const input = {
        userId: user,
        refType: "order",
        refId: await order(user, vendorId),
        rating: 3,
        idempotencyKey: key(),
      };
      const first = await call<{ reviewId: string }>("AgentReviewsApi", "createReview", input);
      expect(await call("AgentReviewsApi", "createReview", input)).toEqual(first);
      expect(await refusal(call("AgentReviewsApi", "createReview", { ...input, rating: 4 }))).toBe(
        "IDEMPOTENCY_KEY_REUSED",
      );
      expect(await events("review.created", "reviewId", first.reviewId)).toHaveLength(1);
    });

    it("stores a review holding personal data hidden (never refused), its card number masked", async () => {
      const out = await review(await order(user, vendorId), {
        text: "paid with 4111 1111 1111 1111, call 2045550142",
      });
      expect(out.status).toBe("hidden");
      const stored = await row(out.reviewId);
      expect(stored).toMatchObject({ hidden_by: "moderation", hidden_reason: "personal_data" });
      expect(String(stored["text"])).not.toContain("4111");
      expect(String(stored["text"])).toContain("[REDACTED_CARD]");
      expect((await events("review.created", "reviewId", out.reviewId))[0]?.data).toMatchObject({
        status: "hidden",
      });
    });

    it("lets the vendor's owner or manager reply once; refuses staff role, a paused vendor and another vendor", async () => {
      const { reviewId } = await review(await order(user, vendorId), { text: "Good" });
      const reply = (actor: unknown, text = "Hi") =>
        call<{ repliedAt: string }>("VendorPortalApi", "replyToReview", {
          reviewId,
          actor,
          text,
          idempotencyKey: key(),
        });
      expect(await refusal(reply(vendor(vendorId, { role: "staff" })))).toBe("FORBIDDEN");
      expect(await refusal(reply(vendor(vendorId, { vendorStatus: "paused" })))).toBe("FORBIDDEN");
      expect(await refusal(reply(vendor(uuidv7())))).toBe("NOT_FOUND");
      const out = await reply(vendor(vendorId, { role: "manager" }), "Thank you!");
      expect(out.repliedAt).toBe(new Date(Date.now()).toISOString());
      expect(await refusal(reply(vendor(vendorId), "Again"))).toBe("CONFLICT");
      expect(await row(reviewId)).toMatchObject({
        vendor_reply: "Thank you!",
        vendor_reply_held: false,
      });
    });

    it("holds a reply carrying personal data (kept, held from customers)", async () => {
      const { reviewId } = await review(await order(user, vendorId), { text: "Good" });
      await call("VendorPortalApi", "replyToReview", {
        reviewId,
        actor: vendor(vendorId),
        text: "Call us at 204 555 0199",
        idempotencyKey: key(),
      });
      expect(await row(reviewId)).toMatchObject({ vendor_reply_held: true });
    });

    it("lists only the vendor's own reviews, newest first, paged; never a hidden review's text", async () => {
      const ids: string[] = [];
      for (const text of ["one", "call me 2045550142", "three"]) {
        ids.push((await review(await order(user, vendorId), { text })).reviewId);
        advance(1000);
      }
      await review(await order(user, uuidv7()), { rating: 1 });
      interface Page {
        items: { reviewId: string; status: string; text?: string }[];
        nextCursor?: string;
      }
      const first = await call<Page>("VendorPortalApi", "listVendorReviews", {
        actor: vendor(vendorId),
        page: { limit: 2 },
      });
      expect(first.nextCursor).toBeDefined();
      const second = await call<Page>("VendorPortalApi", "listVendorReviews", {
        actor: vendor(vendorId),
        page: { limit: 2, cursor: first.nextCursor },
      });
      expect(second.nextCursor).toBeUndefined();
      const items = [...first.items, ...second.items];
      expect(items.map((i) => i.reviewId)).toEqual([...ids].reverse());
      expect(items.map((i) => [i.status, i.text])).toEqual([
        ["published", "three"],
        ["hidden", undefined],
        ["published", "one"],
      ]);
      expect(items[1]).not.toHaveProperty("text");
    });

    it("filters by status and period; refuses more than 50 a page, vendor staff and a bad cursor", async () => {
      const day = new Date(Date.now()).toISOString().slice(0, 10);
      await review(await order(user, vendorId), { text: "call 2045550142" });
      advance(2 * DAY);
      await review(await order(user, vendorId), { text: "lovely" });
      const list = async (extra: Record<string, unknown>) =>
        (
          await call<{ items: unknown[] }>("VendorPortalApi", "listVendorReviews", {
            actor: vendor(vendorId),
            ...extra,
          })
        ).items;
      expect(await list({ status: ["hidden"] })).toHaveLength(1);
      expect(await list({ period: { from: day, to: day } })).toHaveLength(1);
      expect(await list({})).toHaveLength(2);
      expect(await refusal(list({ page: { limit: 51 } }))).toBe("VALIDATION_FAILED");
      expect(await refusal(list({ page: { cursor: "not-a-cursor" } }))).toBe("VALIDATION_FAILED");
      expect(
        await refusal(
          call("VendorPortalApi", "listVendorReviews", {
            actor: vendor(vendorId, { role: "staff" }),
          }),
        ),
      ).toBe("FORBIDDEN");
    });

    it("lets support hide a published review once, with review.hidden; refuses finance, ops and an unknown review", async () => {
      const { reviewId } = await review(await order(user, vendorId));
      for (const role of ["finance", "ops"] as const) {
        expect(
          await refusal(
            call("AdminReviewsApi", "hideReview", {
              reviewId,
              reason: "x",
              actor: staff(role),
              idempotencyKey: key(),
            }),
          ),
        ).toBe("NOT_FOUND");
      }
      expect(await row(reviewId)).toMatchObject({ status: "published" });
      expect(
        await refusal(
          call("AdminReviewsApi", "hideReview", {
            reviewId: uuidv7(),
            reason: "x",
            actor: staff("support"),
            idempotencyKey: key(),
          }),
        ),
      ).toBe("NOT_FOUND");
      const input = { reviewId, reason: "spam", actor: staff("support"), idempotencyKey: key() };
      expect(await call("AdminReviewsApi", "hideReview", input)).toEqual({
        reviewId,
        status: "hidden",
      });
      await call("AdminReviewsApi", "hideReview", { ...input, idempotencyKey: key() });
      expect(await events("review.hidden", "reviewId", reviewId)).toHaveLength(1);
      expect(await row(reviewId)).toMatchObject({ status: "hidden", hidden_by: "staff" });
    });

    it("leaves a review moderation held marked as held when staff hide it (no review.hidden)", async () => {
      const { reviewId } = await review(await order(user, vendorId), { text: "call 2045550142" });
      await call("AdminReviewsApi", "hideReview", {
        reviewId,
        reason: "spam",
        actor: staff("owner"),
        idempotencyKey: key(),
      });
      expect(await row(reviewId)).toMatchObject({
        hidden_by: "moderation",
        hidden_reason: "personal_data",
      });
      expect(await events("review.hidden", "reviewId", reviewId)).toHaveLength(0);
    });
  },
);
