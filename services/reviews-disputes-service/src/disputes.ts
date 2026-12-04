import { reviewsDisputesEvents } from "@heydovo/contracts";
import type { RefType, reviewsDisputesMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { emit, erasureLock, keyedWrite, userActor } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { maskCards } from "./moderation";
import { refuse } from "./refuse";
import { requireVendorWriter, staffActor, vendorActor } from "./reviews";
import type { Actor, DisputeRow, Tx } from "./store";

/**
 * Disputes (services/reviews-disputes-service/CLAUDE.md; docs/ALGORITHMS.md §12, §20): opened by
 * the customer within the policy window, answered by the vendor within 48 hours, decided by staff
 * within 3 business days. A resolution that refunds is a decision by a person: it carries the staff
 * approval ids its amount needs (one up to `refundTwoPersonThresholdCents`, two above it) to
 * order-booking in `dispute.resolved`; the wallet redeems them with auth-security (§20). This
 * service moves no money.
 */

type In<M extends keyof typeof reviewsDisputesMethods> = z.output<
  (typeof reviewsDisputesMethods)[M]["input"]
>;
type Out<M extends keyof typeof reviewsDisputesMethods> = z.input<
  (typeof reviewsDisputesMethods)[M]["output"]
>;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The policy windows from fulfilment (§12): 24 hours for products, 7 days for trades. */
export const WINDOW_MS: Record<RefType, number> = { order: DAY_MS, booking: 7 * DAY_MS };
/** The vendor's response window. */
export const VENDOR_WINDOW_MS = 48 * HOUR_MS;
/** The SLA, in business days. */
export const SLA_BUSINESS_DAYS = 3;

/** Which reasons fit which kind of ref: goods go missing, trades do not show. */
const REASONS: Record<RefType, readonly string[]> = {
  order: ["missing", "wrong", "damaged", "spoiled", "not_delivered", "quality", "other"],
  booking: ["quality", "no_show", "other"],
};

/**
 * `days` business days after `from`, at the same time of day (UTC): Saturdays and Sundays do not
 * count. shortcut: statutory holidays are not skipped yet [CONFIRM which calendar].
 */
export function addBusinessDays(from: Date, days: number): Date {
  const out = new Date(from.getTime());
  let left = days;
  while (left > 0) {
    out.setUTCDate(out.getUTCDate() + 1);
    const day = out.getUTCDay();
    if (day !== 0 && day !== 6) left -= 1;
  }
  return out;
}

/** An evidence key: a plain object key in the private bucket, never a path that climbs out. */
const KEY = /^[A-Za-z0-9][A-Za-z0-9/_.=-]{0,299}$/;
const validKey = (key: string): boolean => KEY.test(key) && !key.split("/").includes("..");

/**
 * Evidence is filed under its order or booking (`order/{orderId}/...`, `booking/{bookingId}/...`;
 * docs/overnight/step-15-decisions.md): a dispute takes only keys under its own ref, so nobody can
 * name another case's photo and have it deleted with this dispute's evidence.
 */
const evidencePrefix = (refType: RefType, refId: string): string => `${refType}/${refId}/`;
function requireOwnEvidence(keys: readonly string[], refType: RefType, refId: string): void {
  const prefix = evidencePrefix(refType, refId);
  if (!keys.every((key) => key.startsWith(prefix))) throw refuse("VALIDATION_FAILED");
}

/** Every key exists in the evidence bucket (checked before the transaction), or VALIDATION_FAILED. */
async function checkEvidence(deps: Deps, keys: readonly string[]): Promise<void> {
  if (new Set(keys).size !== keys.length || !keys.every(validKey)) {
    throw refuse("VALIDATION_FAILED");
  }
  const found = await Promise.all(keys.map((key) => deps.evidence.exists(key)));
  if (found.includes(false)) throw refuse("VALIDATION_FAILED");
}

const disputeData = (d: DisputeRow) => ({
  disputeId: d.id,
  refType: d.refType,
  refId: d.refId,
  vendorId: d.vendorId,
});

/** reviews.disputes.refund_cents's check (infra/db/migrations/0030_reviews.sql). */
export const MAX_REFUND_CENTS = 100_000_000;

const isClosed = (d: DisputeRow): boolean => d.status === "resolved" || d.status === "rejected";

export async function openDispute(
  deps: Deps,
  input: In<"openDispute">,
  correlationId: string,
): Promise<Out<"openDispute">> {
  return keyedWrite(deps, {
    actor: userActor(input.userId),
    method: "openDispute",
    input,
    prepare: async () => {
      requireOwnEvidence(input.evidenceKeys, input.refType, input.refId);
      await checkEvidence(deps, input.evidenceKeys);
    },
    work: async (tx) => {
      // Waits for an erasure of this customer under way (src/jobs.ts).
      await tx.lockKey(...erasureLock(input.userId));
      const ref = await tx.ref(input.refType, input.refId);
      if (ref === undefined) throw refuse("NOT_FOUND");
      if (ref.userId !== input.userId) throw refuse("FORBIDDEN");
      const now = deps.now();
      if (
        ref.fulfilledAt === undefined ||
        now - ref.fulfilledAt.getTime() > WINDOW_MS[input.refType] ||
        !REASONS[input.refType].includes(input.reason)
      ) {
        throw refuse("NOT_ELIGIBLE");
      }
      if ((await tx.disputeByRef(input.refType, input.refId)) !== undefined) {
        throw refuse("CONFLICT");
      }
      const at = new Date(now);
      const dispute: DisputeRow = {
        id: uuidv7(now),
        refType: input.refType,
        refId: input.refId,
        userId: input.userId,
        vendorId: ref.vendorId,
        reason: input.reason,
        description: maskCards(input.description),
        evidenceKeys: [...input.evidenceKeys],
        status: "awaiting_vendor",
        vendorDueAt: new Date(now + VENDOR_WINDOW_MS),
        slaDueAt: addBusinessDays(at, SLA_BUSINESS_DAYS),
        createdAt: at,
        updatedAt: at,
      };
      await tx.insertDispute(dispute);
      await emit(tx, deps.now, reviewsDisputesEvents["dispute.opened"], {
        data: {
          ...disputeData(dispute),
          userId: input.userId,
          reason: dispute.reason,
          slaDueAt: dispute.slaDueAt.toISOString(),
        },
        actor: { kind: "user", id: input.userId },
        correlationId,
        idempotencyKey: `dispute.opened:${dispute.id}`,
      });
      return {
        disputeId: dispute.id,
        status: dispute.status,
        slaDueAt: dispute.slaDueAt.toISOString(),
      };
    },
  });
}

/** Staff who may write in a thread and decide a dispute (docs/AUTH.md §7: no ops refunds). */
const STAFF_THREAD = ["support", "ops", "finance", "owner"];
const STAFF_DECIDE = ["support", "finance", "owner"];

export async function updateStatus(
  tx: Tx,
  deps: Deps,
  dispute: DisputeRow,
  status: DisputeRow["status"],
  actor: { kind: "user" | "vendor" | "staff" | "system"; id?: string },
  correlationId: string,
  idempotencyKey: string,
): Promise<void> {
  dispute.updatedAt = new Date(deps.now());
  if (dispute.status === status) {
    await tx.saveDispute(dispute);
    return;
  }
  dispute.status = status;
  await tx.saveDispute(dispute);
  await emit(tx, deps.now, reviewsDisputesEvents["dispute.updated"], {
    data: { ...disputeData(dispute), status },
    actor,
    correlationId,
    idempotencyKey,
  });
}

export async function addDisputeMessage(
  deps: Deps,
  input: In<"addDisputeMessage">,
  correlationId: string,
): Promise<Out<"addDisputeMessage">> {
  const { author } = input;
  let actor: Actor;
  let authorId: string;
  if (author.type === "customer") {
    actor = userActor(author.userId);
    authorId = author.userId;
  } else if (author.type === "vendor") {
    requireVendorWriter(author.actor);
    actor = vendorActor(author.actor);
    authorId = author.actor.id;
  } else {
    if (!STAFF_THREAD.includes(author.actor.role)) throw refuse("FORBIDDEN");
    actor = staffActor(author.actor);
    authorId = author.actor.id;
  }
  const keys = input.evidenceKeys ?? [];
  return keyedWrite(deps, {
    actor,
    method: "addDisputeMessage",
    input,
    prepare: () => checkEvidence(deps, keys),
    work: async (tx) => {
      const dispute = await tx.dispute(input.disputeId, true);
      if (dispute === undefined) throw refuse("NOT_FOUND");
      if (author.type === "customer" && dispute.userId !== author.userId) {
        throw refuse("NOT_FOUND");
      }
      if (author.type === "vendor" && dispute.vendorId !== author.actor.vendorId) {
        throw refuse("NOT_FOUND");
      }
      if (isClosed(dispute)) throw refuse("INVALID_TRANSITION");
      requireOwnEvidence(keys, dispute.refType, dispute.refId);
      const at = new Date(deps.now());
      const messageId = uuidv7(deps.now());
      await tx.insertMessage({
        id: messageId,
        disputeId: dispute.id,
        authorType: author.type,
        authorId,
        text: maskCards(input.text),
        evidenceKeys: [...keys],
        at,
      });
      // The party the dispute waits for has answered: it goes back to staff.
      const answered =
        (author.type === "vendor" && dispute.status === "awaiting_vendor") ||
        (author.type === "customer" && dispute.status === "awaiting_customer");
      await updateStatus(
        tx,
        deps,
        dispute,
        answered ? "open" : dispute.status,
        { kind: author.type === "customer" ? "user" : author.type, id: authorId },
        correlationId,
        `dispute.updated:${messageId}`,
      );
      return { disputeId: dispute.id, status: dispute.status, at: at.toISOString() };
    },
  });
}

export async function resolveDispute(
  deps: Deps,
  input: In<"resolveDispute">,
  correlationId: string,
): Promise<Out<"resolveDispute">> {
  if (!STAFF_DECIDE.includes(input.actor.role)) throw refuse("NOT_FOUND");
  // The table's bound (no order comes near it; order-booking caps the refund at what was paid).
  if (input.refundCents > MAX_REFUND_CENTS) throw refuse("VALIDATION_FAILED");
  const approvals = input.approvalIds ?? [];
  if (input.refundCents > 0) {
    // §20: one approval up to the threshold, two different ones above it. auth-security checks
    // that each is live, bound to this refund and from a different staff member when the wallet
    // redeems them; this refuses early what can never pass.
    const needed = input.refundCents > deps.settings.refundTwoPersonThresholdCents ? 2 : 1;
    if (new Set(approvals).size !== approvals.length || approvals.length < needed) {
      throw refuse("STAFF_APPROVAL_REQUIRED");
    }
  } else if (approvals.length > 0) {
    // Approvals bound to no refund are never passed on.
    throw refuse("VALIDATION_FAILED");
  }
  return keyedWrite(deps, {
    actor: staffActor(input.actor),
    method: "resolveDispute",
    input,
    work: async (tx) => {
      const dispute = await tx.dispute(input.disputeId, true);
      if (dispute === undefined) throw refuse("NOT_FOUND");
      if (isClosed(dispute)) throw refuse("INVALID_TRANSITION");
      const at = new Date(deps.now());
      dispute.status = input.outcome === "none" ? "rejected" : "resolved";
      dispute.outcome = input.outcome;
      dispute.refundCents = input.refundCents;
      dispute.liable = input.liable;
      dispute.resolvedBy = input.actor.id;
      dispute.resolutionNote = maskCards(input.note);
      dispute.approvalCount = approvals.length;
      dispute.resolvedAt = at;
      dispute.updatedAt = at;
      await tx.saveDispute(dispute);
      await emit(tx, deps.now, reviewsDisputesEvents["dispute.resolved"], {
        data: {
          ...disputeData(dispute),
          outcome: input.outcome,
          refundCents: input.refundCents,
          liable: input.liable,
          ...(approvals.length === 0 ? {} : { approvalIds: approvals }),
        },
        actor: { kind: "staff", id: input.actor.id },
        correlationId,
        idempotencyKey: `dispute.resolved:${dispute.id}`,
      });
      return {
        disputeId: dispute.id,
        status: dispute.status,
        outcome: input.outcome,
        refundCents: input.refundCents,
      };
    },
  });
}
