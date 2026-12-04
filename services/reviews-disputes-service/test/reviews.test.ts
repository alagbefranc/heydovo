import { describe, expect, it } from "vitest";

import { holdReason, maskCards } from "../src/moderation";
import {
  booking,
  key,
  meta,
  order,
  OTHER_USER,
  OTHER_VENDOR,
  refusal,
  setup,
  staff,
  USER,
  vendor,
  DAY,
} from "./helpers";

interface Created {
  reviewId: string;
  status: string;
}

const review = (t: ReturnType<typeof setup>, refId: string, extra: Record<string, unknown> = {}) =>
  t.h.createReview(
    { userId: USER, refType: "order", refId, rating: 5, idempotencyKey: key(), ...extra },
    meta(),
  ) as Promise<Created>;

describe("createReview: eligibility", () => {
  it("publishes one review for a completed order, with review.created", async () => {
    const t = setup();
    const orderId = await order(t);
    const out = await review(t, orderId, { text: "Fresh and on time", lang: "en" });
    expect(out.status).toBe("published");
    const [event] = t.events("review.created");
    expect(event?.data).toEqual({
      reviewId: out.reviewId,
      vendorId: expect.any(String) as string,
      refType: "order",
      refId: orderId,
      rating: 5,
      status: "published",
    });
    // No review text travels in an event.
    expect(JSON.stringify(event)).not.toContain("Fresh");
  });

  it("refuses an order that is delivered but not COMPLETED (NOT_ELIGIBLE)", async () => {
    const t = setup();
    const orderId = await order(t, { completed: false });
    expect(await refusal(review(t, orderId))).toBe("NOT_ELIGIBLE");
  });

  it("accepts a completed booking", async () => {
    const t = setup();
    const bookingId = await booking(t);
    const out = (await t.h.createReview(
      { userId: USER, refType: "booking", refId: bookingId, rating: 4, idempotencyKey: key() },
      meta(),
    )) as Created;
    expect(out.status).toBe("published");
  });

  it("refuses another customer's order, an unknown order, and a second review (CONFLICT)", async () => {
    const t = setup();
    const theirs = await order(t, { userId: OTHER_USER });
    expect(await refusal(review(t, theirs))).toBe("NOT_FOUND");
    expect(await refusal(review(t, "00000000-0000-7000-8000-0000000000ff"))).toBe("NOT_FOUND");
    const mine = await order(t);
    await review(t, mine);
    expect(await refusal(review(t, mine))).toBe("CONFLICT");
    expect(t.memory.state.reviews).toHaveLength(1);
  });

  it("answers a retry with the same key the same, and refuses the key with another input", async () => {
    const t = setup();
    const orderId = await order(t);
    const k = key();
    const input = { userId: USER, refType: "order", refId: orderId, rating: 3, idempotencyKey: k };
    const first = await t.h.createReview(input, meta());
    expect(await t.h.createReview(input, meta())).toEqual(first);
    expect(await refusal(t.h.createReview({ ...input, rating: 4 }, meta()))).toBe(
      "IDEMPOTENCY_KEY_REUSED",
    );
    expect(t.events("review.created")).toHaveLength(1);
  });

  it("refuses a rating outside 1 to 5 (VALIDATION_FAILED)", async () => {
    const t = setup();
    const orderId = await order(t);
    expect(await refusal(review(t, orderId, { rating: 6 }))).toBe("VALIDATION_FAILED");
  });
});

describe("moderation", () => {
  it.each([
    ["call me at 204-555-0142", "personal_data"],
    ["+44 20 7946 0958 anytime", "personal_data"],
    ["write to me@example.com", "personal_data"],
    ["see www.example.com", "personal_data"],
    ["my card 4111 1111 1111 1111 was charged", "personal_data"],
    ["they hid [REDACTED] here", "personal_data"],
    ["what a fucking mess", "abuse"],
    ["quelle merde", "abuse"],
  ])("holds %j (%s)", (text, reason) => {
    expect(holdReason(text)).toBe(reason);
  });

  it.each([
    "Great bread, order D12345 came in 25 minutes for $34.47",
    "2 x 500 g of rice, unit 4821 at 1250 Main St",
    "Très bon service, merci!",
  ])("publishes %j", (text) => {
    expect(holdReason(text)).toBeUndefined();
  });

  it("masks a card number before it is stored, typed whole or in groups", () => {
    expect(maskCards("card 4111111111111111 ok")).toBe("card [REDACTED_CARD] ok");
    expect(maskCards("4111-1111-1111-1111")).toBe("[REDACTED_CARD]");
    // Not a card: fails Luhn, or too short.
    expect(maskCards("4111 1111 1111 1112")).toBe("4111 1111 1111 1112");
    expect(maskCards("order 123456")).toBe("order 123456");
  });

  it("creates a review holding personal data as hidden, never refused, card masked", async () => {
    const t = setup();
    const orderId = await order(t);
    const out = await review(t, orderId, {
      text: "paid with 4111 1111 1111 1111, call 2045550142",
    });
    expect(out.status).toBe("hidden");
    const [row] = t.memory.state.reviews;
    expect(row?.hiddenBy).toBe("moderation");
    expect(row?.hiddenReason).toBe("personal_data");
    expect(row?.text).not.toContain("4111");
    expect(t.events("review.created")[0]?.data["status"]).toBe("hidden");
  });
});

describe("replyToReview", () => {
  async function reviewed(t: ReturnType<typeof setup>) {
    const orderId = await order(t);
    return (await review(t, orderId, { text: "Good" })).reviewId;
  }

  it("lets the vendor's owner or manager reply once (a second is CONFLICT)", async () => {
    const t = setup();
    const reviewId = await reviewed(t);
    const out = (await t.h.replyToReview(
      { reviewId, actor: vendor({ role: "manager" }), text: "Thank you!", idempotencyKey: key() },
      meta(),
    )) as { repliedAt: string };
    expect(out.repliedAt).toBe(new Date(t.deps.now()).toISOString());
    expect(
      await refusal(
        t.h.replyToReview(
          { reviewId, actor: vendor(), text: "Again", idempotencyKey: key() },
          meta(),
        ),
      ),
    ).toBe("CONFLICT");
    expect(t.memory.state.reviews[0]?.vendorReply).toBe("Thank you!");
  });

  it("refuses staff, a vendor that is not approved, and another vendor", async () => {
    const t = setup();
    const reviewId = await reviewed(t);
    const reply = (actor: ReturnType<typeof vendor>) =>
      t.h.replyToReview({ reviewId, actor, text: "Hi", idempotencyKey: key() }, meta());
    expect(await refusal(reply(vendor({ role: "staff" })))).toBe("FORBIDDEN");
    expect(await refusal(reply(vendor({ vendorStatus: "paused" })))).toBe("FORBIDDEN");
    expect(await refusal(reply(vendor({ vendorId: OTHER_VENDOR })))).toBe("NOT_FOUND");
    expect(t.memory.state.reviews[0]?.vendorReply).toBeUndefined();
  });

  it("holds a reply carrying personal data (kept, held from customers)", async () => {
    const t = setup();
    const reviewId = await reviewed(t);
    await t.h.replyToReview(
      { reviewId, actor: vendor(), text: "Call us at 204 555 0199", idempotencyKey: key() },
      meta(),
    );
    expect(t.memory.state.reviews[0]?.vendorReplyHeld).toBe(true);
  });
});

describe("listVendorReviews", () => {
  it("lists only the vendor's own reviews, newest first, paged with a cursor", async () => {
    const t = setup();
    for (let i = 0; i < 3; i += 1) {
      await review(t, await order(t));
      t.advance(1000);
    }
    await t.h.createReview(
      {
        userId: USER,
        refType: "order",
        refId: await order(t, { vendorId: OTHER_VENDOR }),
        rating: 1,
        idempotencyKey: key(),
      },
      meta(),
    );
    const first = (await t.h.listVendorReviews(
      { actor: vendor(), page: { limit: 2 } },
      meta(),
    )) as { items: { reviewId: string; ref: string }[]; nextCursor?: string };
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeDefined();
    const second = (await t.h.listVendorReviews(
      { actor: vendor(), page: { limit: 2, cursor: first.nextCursor } },
      meta(),
    )) as { items: { reviewId: string }[]; nextCursor?: string };
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeUndefined();
    const ids = [...first.items, ...second.items].map((i) => i.reviewId);
    const mine = t.memory.state.reviews.filter((r) => r.vendorId !== OTHER_VENDOR);
    expect(new Set(ids)).toEqual(new Set(mine.map((r) => r.id)));
    expect(ids).toEqual([...ids].sort().reverse());
  });

  it("never shows the vendor a held review's text (it may hold a phone number)", async () => {
    const t = setup();
    await review(t, await order(t), { text: "call me 2045550142" });
    t.advance(1000);
    await review(t, await order(t), { text: "lovely" });
    const out = (await t.h.listVendorReviews({ actor: vendor() }, meta())) as {
      items: { status: string; text?: string }[];
    };
    expect(out.items.map((i) => [i.status, i.text])).toEqual([
      ["published", "lovely"],
      ["hidden", undefined],
    ]);
    expect(out.items[1]).not.toHaveProperty("text");
  });

  it("filters by status and period, and refuses more than 50 a page and staff role", async () => {
    const t = setup();
    await review(t, await order(t), { text: "call 2045550142" });
    t.advance(2 * DAY);
    await review(t, await order(t), { text: "lovely" });
    const list = async (extra: Record<string, unknown>) =>
      (
        (await t.h.listVendorReviews({ actor: vendor(), ...extra }, meta())) as {
          items: { status: string }[];
        }
      ).items;
    expect(await list({ status: ["hidden"] })).toHaveLength(1);
    expect(await list({ period: { from: "2026-12-02", to: "2026-12-02" } })).toHaveLength(1);
    expect(await list({})).toHaveLength(2);
    expect(
      await refusal(t.h.listVendorReviews({ actor: vendor(), page: { limit: 51 } }, meta())),
    ).toBe("VALIDATION_FAILED");
    expect(await refusal(t.h.listVendorReviews({ actor: vendor({ role: "staff" }) }, meta()))).toBe(
      "FORBIDDEN",
    );
    expect(
      await refusal(
        t.h.listVendorReviews({ actor: vendor(), page: { cursor: "not-a-cursor" } }, meta()),
      ),
    ).toBe("VALIDATION_FAILED");
  });
});

describe("hideReview", () => {
  it("lets support hide a published review once, with review.hidden", async () => {
    const t = setup();
    const { reviewId } = await review(t, await order(t));
    const input = { reviewId, reason: "spam", actor: staff("support"), idempotencyKey: key() };
    expect(await t.h.hideReview(input, meta())).toEqual({ reviewId, status: "hidden" });
    await t.h.hideReview({ ...input, idempotencyKey: key() }, meta());
    expect(t.events("review.hidden")).toHaveLength(1);
    expect(t.memory.state.reviews[0]?.hiddenBy).toBe("staff");
  });

  it("leaves a review moderation held marked as held (its text goes at erasure)", async () => {
    const t = setup();
    const { reviewId } = await review(t, await order(t), { text: "call 2045550142" });
    await t.h.hideReview(
      { reviewId, reason: "spam", actor: staff("owner"), idempotencyKey: key() },
      meta(),
    );
    expect(t.memory.state.reviews[0]).toMatchObject({
      hiddenBy: "moderation",
      hiddenReason: "personal_data",
    });
    expect(t.events("review.hidden")).toHaveLength(0);
  });

  it("refuses finance and ops staff, and an unknown review", async () => {
    const t = setup();
    const { reviewId } = await review(t, await order(t));
    for (const role of ["finance", "ops"] as const) {
      expect(
        await refusal(
          t.h.hideReview(
            { reviewId, reason: "x", actor: staff(role), idempotencyKey: key() },
            meta(),
          ),
        ),
      ).toBe("NOT_FOUND");
    }
    expect(t.memory.state.reviews[0]?.status).toBe("published");
  });
});
