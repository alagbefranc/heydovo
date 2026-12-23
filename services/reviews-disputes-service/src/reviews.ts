import { reviewsDisputesEvents } from "@heydovo/contracts";
import type { StaffActor, VendorActor, reviewsDisputesMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { emit, erasureLock, keyedWrite, userActor } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { holdReason, maskCards } from "./moderation";
import { refuse } from "./refuse";
import type { Actor, ReviewRow } from "./store";

/**
 * Reviews (services/reviews-disputes-service/CLAUDE.md): one per completed order or booking, by its
 * own customer; one vendor reply; the moderation filter holds a review or reply that may carry
 * personal data or abuse (src/moderation.ts), and support can hide one.
 */

type In<M extends keyof typeof reviewsDisputesMethods> = z.output<
  (typeof reviewsDisputesMethods)[M]["input"]
>;
type Out<M extends keyof typeof reviewsDisputesMethods> = z.input<
  (typeof reviewsDisputesMethods)[M]["output"]
>;

/** The vendor's database actor, from the verified actor api-gateway built. */
export function vendorActor(actor: VendorActor): Actor {
  return { kind: "vendor", vendorId: actor.vendorId, role: actor.role, status: actor.vendorStatus };
}

export const staffActor = (actor: StaffActor): Actor => ({ kind: "staff", role: actor.role });

/** Owner or manager of an approved vendor: replying, and the vendor side of a dispute thread. */
export function requireVendorWriter(actor: VendorActor): void {
  if (actor.vendorStatus !== "approved" || !["owner", "manager"].includes(actor.role)) {
    throw refuse("FORBIDDEN");
  }
}

const reviewData = (review: ReviewRow) => ({
  reviewId: review.id,
  vendorId: review.vendorId,
  refType: review.refType,
  refId: review.refId,
  rating: review.rating,
});

export async function createReview(
  deps: Deps,
  input: In<"createReview">,
  correlationId: string,
): Promise<Out<"createReview">> {
  return keyedWrite(deps, {
    actor: userActor(input.userId),
    method: "createReview",
    input,
    work: async (tx) => {
      // Waits for an erasure of this customer under way (src/jobs.ts).
      await tx.lockKey(...erasureLock(input.userId));
      const ref = await tx.ref(input.refType, input.refId);
      // Another customer's order reads as not found (RLS shows only the user's own refs).
      if (ref === undefined) throw refuse("NOT_FOUND");
      if (ref.userId !== input.userId) throw refuse("FORBIDDEN");
      if (ref.completedAt === undefined) throw refuse("NOT_ELIGIBLE");
      if ((await tx.reviewByRef(input.refType, input.refId)) !== undefined) {
        throw refuse("CONFLICT");
      }
      const held = holdReason(input.text);
      const review: ReviewRow = {
        id: uuidv7(deps.now()),
        refType: input.refType,
        refId: input.refId,
        ref: ref.ref,
        userId: input.userId,
        vendorId: ref.vendorId,
        rating: input.rating,
        text: input.text === undefined ? undefined : maskCards(input.text),
        lang: input.lang,
        status: held === undefined ? "published" : "hidden",
        hiddenBy: held === undefined ? undefined : "moderation",
        hiddenReason: held,
        vendorReplyHeld: false,
        createdAt: new Date(deps.now()),
      };
      await tx.insertReview(review);
      await emit(tx, deps.now, reviewsDisputesEvents["review.created"], {
        data: { ...reviewData(review), status: review.status },
        actor: { kind: "user", id: input.userId },
        correlationId,
        idempotencyKey: `review.created:${review.id}`,
      });
      return { reviewId: review.id, status: review.status };
    },
  });
}

export async function replyToReview(
  deps: Deps,
  input: In<"replyToReview">,
  _correlationId: string,
): Promise<Out<"replyToReview">> {
  requireVendorWriter(input.actor);
  return keyedWrite(deps, {
    actor: vendorActor(input.actor),
    method: "replyToReview",
    input,
    work: async (tx) => {
      const review = await tx.review(input.reviewId, true);
      if (review?.vendorId !== input.actor.vendorId) throw refuse("NOT_FOUND");
      if (review.vendorReply !== undefined) throw refuse("CONFLICT");
      const at = new Date(deps.now());
      review.vendorReply = maskCards(input.text);
      // A reply that may hold personal data or abuse is kept but held from customers (moderation).
      review.vendorReplyHeld = holdReason(input.text) !== undefined;
      review.vendorRepliedAt = at;
      review.repliedBy = input.actor.id;
      await tx.saveReview(review);
      return { reviewId: review.id, repliedAt: at.toISOString() };
    },
  });
}

/** Cursor: the last item's created time and id (newest first), base64url of `<iso>|<id>`. */
const encodeCursor = (at: Date, id: string): string =>
  btoa(`${at.toISOString()}|${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  let raw: string;
  try {
    raw = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    throw refuse("VALIDATION_FAILED");
  }
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|([0-9a-f-]{36})$/.exec(raw);
  const createdAt = new Date(match?.[1] ?? "x");
  if (match?.[2] === undefined || Number.isNaN(createdAt.getTime())) {
    throw refuse("VALIDATION_FAILED");
  }
  return { createdAt, id: match[2] };
}

const DAY_MS = 86_400_000;

export async function listVendorReviews(
  deps: Deps,
  input: In<"listVendorReviews">,
): Promise<Out<"listVendorReviews">> {
  const { actor } = input;
  // Reading is allowed to a paused or closed vendor too (its own history), as RLS says.
  if (!["approved", "paused", "closed"].includes(actor.vendorStatus)) throw refuse("FORBIDDEN");
  if (!["owner", "manager"].includes(actor.role)) throw refuse("FORBIDDEN");
  const limit = input.page.limit;
  const rows = await deps.store.tx(vendorActor(actor), (tx) =>
    tx.vendorReviews({
      vendorId: actor.vendorId,
      statuses: input.status,
      from: input.period === undefined ? undefined : new Date(`${input.period.from}T00:00:00Z`),
      to:
        input.period === undefined
          ? undefined
          : new Date(Date.parse(`${input.period.to}T00:00:00Z`) + DAY_MS),
      after: input.page.cursor === undefined ? undefined : decodeCursor(input.page.cursor),
      limit: limit + 1,
    }),
  );
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items: items.map((row) => ({
      reviewId: row.id,
      refType: row.refType,
      ref: row.ref,
      rating: row.rating,
      // A held review may carry personal data such as a phone number (docs/AUTH.md §7).
      ...(row.text === undefined || row.status === "hidden" ? {} : { text: row.text }),
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      ...(row.vendorReply === undefined || row.vendorRepliedAt === undefined
        ? {}
        : { reply: { text: row.vendorReply, repliedAt: row.vendorRepliedAt.toISOString() } }),
    })),
    ...(rows.length > limit && last !== undefined
      ? { nextCursor: encodeCursor(last.createdAt, last.id) }
      : {}),
  };
}

/** Support (and the owner) hide a review; a review already hidden answers the same. */
export async function hideReview(
  deps: Deps,
  input: In<"hideReview">,
  correlationId: string,
): Promise<Out<"hideReview">> {
  if (!["support", "owner"].includes(input.actor.role)) throw refuse("NOT_FOUND");
  return keyedWrite(deps, {
    actor: staffActor(input.actor),
    method: "hideReview",
    input,
    work: async (tx) => {
      const review = await tx.review(input.reviewId, true);
      if (review === undefined) throw refuse("NOT_FOUND");
      // One already held by moderation stays marked so (erasure drops a held review's text).
      if (review.status === "published") {
        review.status = "hidden";
        review.hiddenBy = "staff";
        review.hiddenReason = input.reason;
        await tx.saveReview(review);
        await emit(tx, deps.now, reviewsDisputesEvents["review.hidden"], {
          data: reviewData(review),
          actor: { kind: "staff", id: input.actor.id },
          correlationId,
          idempotencyKey: `review.hidden:${review.id}`,
        });
      }
      return { reviewId: review.id, status: "hidden" as const };
    },
  });
}
