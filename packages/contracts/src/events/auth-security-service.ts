import { z } from "zod";

import { BlockKind, BlockSubjectType, RefType } from "../common/domain";
import {
  ApprovalId,
  AuthUserId,
  E164,
  EmailAddressHash,
  EmailKeyVersion,
  IsoUtc,
  PositiveCents,
  SummaryHash,
  Uuid,
} from "../common/primitives";
import { ReverifyReason } from "../rpc/auth-security-service";
import { defineEvents } from "./define";

/**
 * Only auth-security may publish `pin.*`, `auth.*` and `security.block_*` (docs/ALGORITHMS.md §8).
 * None of them carries a PIN, a code or a token.
 */
const producers = ["auth-security-service"] as const;

const block = z.object({
  subjectType: BlockSubjectType,
  /** The user's id, or the staff phone number. */
  subjectId: z.union([Uuid, E164]),
  kind: BlockKind,
});

export const authSecurityEvents = defineEvents({
  "auth.phone_verified": {
    producers,
    consumers: ["user-service"],
    data: z.object({
      userId: Uuid,
      phoneE164: E164,
      /**
       * D-106: the account that already holds this number, set only when its PIN was verified as
       * well as the code; user-service links this user's WhatsApp identity to it only if it still
       * holds the number. Absent: a code alone (a first link where no account holds the number).
       */
      holderUserId: Uuid.optional(),
    }),
    shape: "documented",
  },
  "pin.set": {
    producers,
    consumers: ["user-service", "agent-orchestrator", "notification-service"],
    data: z.object({ userId: Uuid }),
    shape: "documented",
  },
  "pin.reset": {
    producers,
    consumers: ["user-service", "agent-orchestrator", "notification-service"],
    /** `spendHoldUntil`: when the post-reset cap or the SIM-change block ends (§7). */
    data: z.object({ userId: Uuid, spendHoldUntil: IsoUtc.optional() }),
    shape: "documented",
  },
  "pin.verified": {
    producers,
    consumers: ["order-booking-service"],
    /**
     * Exactly as documented (§8). The approval is useless without the bound fields and is
     * redeemed once by the wallet; the event alone moves nothing.
     */
    data: z.object({
      userId: Uuid,
      linkId: Uuid,
      approvalId: ApprovalId,
      refType: RefType,
      refId: Uuid,
      /** The card amount the PIN approved: the link's amount less 100 cents a point used (D-156). */
      amountCents: PositiveCents,
      summaryHash: SummaryHash,
      /**
       * The saved card chosen on the page for this order (D-156, D-089). Optional in the schema;
       * `verifyPin` approves nothing without it since the owner's amendment of 2026-12-07.
       */
      savedCardId: Uuid.optional(),
      /** The Dovo Points the PIN approved, at most 3; absent means 0 (D-156, D-102). */
      pointsUsed: z.int().min(0).max(3).optional(),
      /**
       * Additive (D-166 items 17, 18): the page whose PIN this was. Absent means `pin_approve`.
       * `final_price`: the extra of a higher final price (hold it as `part: final_extra`);
       * `late_cancel`: cancel the booking keeping `amountCents` (nothing to hold).
       */
      purpose: z.enum(["pin_approve", "final_price", "late_cancel"]).optional(),
    }),
    sensitive: ["approvalId"],
    shape: "documented",
  },
  "pin.failed": {
    producers,
    consumers: ["agent-orchestrator", "notification-service", "admin-service"],
    data: z.object({ userId: Uuid, attemptsLeft: z.int().min(0).max(10) }),
    shape: "documented",
  },
  "pin.locked": {
    producers,
    consumers: ["agent-orchestrator", "notification-service", "admin-service"],
    data: z.object({ userId: Uuid, attemptsLeft: z.literal(0) }),
    shape: "documented",
  },
  "auth.reverify_required": {
    producers,
    consumers: ["user-service", "agent-orchestrator"],
    data: z.object({ userId: Uuid, reason: ReverifyReason }),
    shape: "documented",
  },
  "security.block_set": {
    producers,
    /**
     * user-service counts Frozen blocks for its own refusals (D-104 item 2). The wallet closes a
     * frozen customer's open pay links and cancels their PaymentIntents (D-152 amendment, D-164);
     * it takes no other auth-security event (not `security.block_lifted`).
     */
    consumers: [
      "user-service",
      "agent-orchestrator",
      "admin-service",
      "notification-service",
      "wallet-payments-service",
    ],
    data: block.extend({
      until: IsoUtc.optional(),
      /**
       * A freeze's cause (kind `frozen` only; D-106): on `not_me`, user-service removes the WhatsApp
       * identities linked to the account with its PIN. Absent from older producers.
       */
      cause: z.enum(["not_me", "factor_cancel", "factor_undo"]).optional(),
    }),
    shape: "documented",
  },
  /**
   * A first factor added later (D-079, D-096 item 3): notification-service texts "Your security
   * settings changed. Not you?" with a `factor_cancel` link it asks for. auth-security sends nothing.
   */
  "security.factor_added": {
    producers,
    consumers: ["notification-service"],
    data: z.object({ userId: Uuid, factor: z.enum(["passkey", "email"]) }),
    shape: "designed",
  },
  /**
   * A factor added while another counts, or removed (D-079, D-096 item 3): notification-service
   * texts "Your security settings changed. Not you?" with a `factor_undo` link it asks for, and
   * emails the same to the confirmed address (for an email change, the old one: it stays confirmed
   * until the new one is, D-096 item 7). auth-security sends nothing.
   */
  "security.factor_changed": {
    producers,
    consumers: ["notification-service"],
    data: z.object({
      userId: Uuid,
      factor: z.enum(["passkey", "email"]),
      change: z.enum(["added", "removed"]),
      /**
       * The confirmed address's keyed hash when the change was made, the one the alert goes to
       * (for a changed email, the old one; D-099 item 1). Absent when no email counted.
       */
      addressHash: EmailAddressHash.optional(),
      addressKeyVersion: EmailKeyVersion.optional(),
    }),
    sensitive: ["addressHash"],
    shape: "designed",
  },
  "security.block_lifted": {
    producers,
    consumers: ["user-service", "agent-orchestrator", "admin-service", "notification-service"],
    /** `liftedBy` is the staff member; absent when the block simply ran out. */
    data: block.extend({ liftedBy: AuthUserId.optional() }),
    shape: "documented",
  },
});
