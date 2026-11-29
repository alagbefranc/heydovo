import { z } from "zod";

import { Cents, IsoUtc, OrderRef, text, Uuid } from "./primitives";

/** Enums and value shapes that more than one service's contract uses. */

// --- Who did it, and through which door --------------------------------------------------------

export const ActorKind = z
  .enum(["user", "vendor", "staff", "system", "agent"])
  .meta({ id: "ActorKind" });

/** The door an action came through. Optional on the event envelope's actor. */
export const ActorVia = z
  .enum(["portal", "admin_portal", "sms", "rcs", "whatsapp", "voice", "mcp", "system"])
  .meta({ id: "ActorVia" });

/**
 * The actor on every event envelope. `id` is the user's id, a vendor staff member's id, or for
 * Hey Dovo staff their sign-in id, so any UUID version is accepted.
 */
export const Actor = z
  .strictObject({ kind: ActorKind, id: z.uuid().optional(), via: ActorVia.optional() })
  .meta({ id: "Actor" });

/** The doors a vendor action can come through (docs/ALGORITHMS.md §17). */
export const VendorActorVia = z
  .enum(["portal", "sms", "rcs", "whatsapp"])
  .meta({ id: "VendorActorVia" });

/** The actor every vendor action carries: which staff member, and through which door. */
export const VendorActor = z
  .strictObject({ kind: z.literal("vendor"), staffId: Uuid, via: VendorActorVia })
  .meta({ id: "VendorActor" });

// --- Messaging ---------------------------------------------------------------------------------

export const Channel = z.enum(["sms", "rcs", "whatsapp"]).meta({ id: "Channel" });

/** What the gateway hid in a message: kinds only, never the digits (§15). */
export const RedactionKind = z
  .enum(["pin", "otp", "card", "other_secret", "unchecked_number"])
  .meta({ id: "RedactionKind" });

export const SecretKind = z.enum(["pin", "otp", "card"]).meta({ id: "SecretKind" });

// --- Orders and bookings (§3, §5) --------------------------------------------------------------

export const Fulfilment = z.enum(["delivery", "pickup"]).meta({ id: "Fulfilment" });

/** Product vendors sell goods; service vendors are trades. */
export const VendorKind = z.enum(["product", "service"]).meta({ id: "VendorKind" });

/** What an approval, hold, refund or dispute points at. */
export const RefType = z.enum(["order", "booking"]).meta({ id: "RefType" });

export const OrderStatus = z
  .enum([
    "DRAFT",
    "SUMMARY_SHOWN",
    "AWAITING_PAYMENT",
    "CONFIRMED",
    "ACCEPTED",
    "PREPARING",
    "READY",
    "COURIER_ASSIGNED",
    "PICKED_UP",
    "DELIVERED",
    "READY_FOR_PICKUP",
    "COLLECTED",
    "COMPLETED",
    "EXPIRED",
    "FAILED",
    "DECLINED",
    "AUTO_CANCELLED",
    "CANCELLED",
    "DELIVERY_FAILED",
    "UNCLAIMED",
  ])
  .meta({ id: "OrderStatus" });

export const BookingStatus = z
  .enum([
    "DRAFT",
    "SUMMARY_SHOWN",
    "AWAITING_PAYMENT",
    "BOOKED",
    "ON_THE_WAY",
    "STARTED",
    "FINAL_QUOTE_PENDING",
    "FINAL_APPROVED",
    "DONE",
    "COMPLETED",
    "EXPIRED",
    "FAILED",
    "CANCELLED",
    "CANCELLED_LATE",
    "VENDOR_CANCELLED",
    "NO_SHOW",
  ])
  .meta({ id: "BookingStatus" });

/** How the total is paid: the wallet part (approved with the PIN) and the payment-link part. */
export const PaymentPlan = z
  .strictObject({ walletCents: Cents, linkCents: Cents })
  .meta({ id: "PaymentPlan" });

/**
 * The amounts of a summary (§3). Tax rates are not part of any contract; only the amounts are.
 * The two sums are checked so a summary can never show a total that does not add up.
 */
export const Totals = z
  .strictObject({
    itemsSubtotalCents: Cents,
    itemsTaxCents: Cents,
    feesTaxCents: Cents,
    taxCents: Cents,
    deliveryFeeCents: Cents,
    serviceFeeCents: Cents,
    totalCents: Cents,
  })
  .refine((t) => t.taxCents === t.itemsTaxCents + t.feesTaxCents, {
    message: "taxCents must equal itemsTaxCents + feesTaxCents",
    path: ["taxCents"],
  })
  .refine(
    (t) =>
      t.totalCents === t.itemsSubtotalCents + t.taxCents + t.deliveryFeeCents + t.serviceFeeCents,
    {
      message: "totalCents must equal subtotal + tax + delivery fee + service fee",
      path: ["totalCents"],
    },
  )
  .meta({ id: "Totals" });

/** One line of a draft as the caller asks for it. */
export const ItemRequest = z
  .strictObject({ productId: Uuid, qty: z.int().min(1).max(99) })
  .meta({ id: "ItemRequest" });

/** One line as priced: the name and unit price are snapshots taken when the draft was built. */
export const OrderLine = z
  .strictObject({
    productId: Uuid,
    name: text(120),
    qty: z.int().min(1).max(99),
    unitPriceCents: Cents,
  })
  .meta({ id: "OrderLine" });

/** What a second action on a finished step is told (§17): the state now, and who got there first. */
export const TransitionConflict = z
  .object({
    current: z.union([OrderStatus, BookingStatus]),
    ref: OrderRef,
    by: text(80).optional(),
    via: ActorVia.optional(),
    at: IsoUtc.optional(),
  })
  .meta({ id: "TransitionConflict" });

// --- Security (§7, §8, §17, §18, §20) ----------------------------------------------------------

export const LinkPurpose = z
  .enum([
    "setup",
    "pin_approve",
    "pin_reset",
    "topup",
    "pay_link",
    "track",
    "privacy",
    "not_me",
    "muse_link",
    "clients",
  ])
  .meta({ id: "LinkPurpose" });

export const OtpPurpose = z
  .enum(["setup", "pin_reset", "reverify", "vendor_staff_phone", "muse_link"])
  .meta({ id: "OtpPurpose" });

/** The table in §18. */
export const BlockKind = z
  .enum([
    "locked",
    "reset_required",
    "post_reset_cap",
    "sim_change",
    "frozen",
    "step_up",
    "coded_lock",
    "staff_phone_frozen",
  ])
  .meta({ id: "BlockKind" });

export const BlockSubjectType = z.enum(["user", "staff_phone"]).meta({ id: "BlockSubjectType" });

/** Hey Dovo staff roles (auth-security `staff_roles`). */
export const StaffRole = z.enum(["owner", "support", "finance", "ops"]).meta({ id: "StaffRole" });

/** A vendor's own team (§17). */
export const VendorStaffRole = z
  .enum(["owner", "manager", "staff"])
  .meta({ id: "VendorStaffRole" });

/** What a staff approval can be for (§20). */
export const StaffApprovalAction = z
  .enum(["refund", "lift_block", "chargeback_evidence", "delivery_over_cap", "close_wallet"])
  .meta({ id: "StaffApprovalAction" });

/** A vendor action that a message can invite, and a code or button token can carry (§17). */
export const VendorActionKind = z
  .enum(["accept", "decline", "ready", "picked", "pause", "resume", "customer_cancel", "not_me"])
  .meta({ id: "VendorActionKind" });

/** The staff review queue (§18). */
export const ReviewItemKind = z
  .enum([
    "sim_change",
    "not_me",
    "vendor_command_lock",
    "exposure_limit",
    "chargeback",
    "delivery_over_cap",
    "wallet_close_remainder",
    "erasure_overdue",
  ])
  .meta({ id: "ReviewItemKind" });

export type Actor = z.infer<typeof Actor>;
export type ActorVia = z.infer<typeof ActorVia>;
export type VendorActor = z.infer<typeof VendorActor>;
export type Channel = z.infer<typeof Channel>;
export type Fulfilment = z.infer<typeof Fulfilment>;
export type RefType = z.infer<typeof RefType>;
export type OrderStatus = z.infer<typeof OrderStatus>;
export type BookingStatus = z.infer<typeof BookingStatus>;
export type Totals = z.infer<typeof Totals>;
export type PaymentPlan = z.infer<typeof PaymentPlan>;
export type LinkPurpose = z.infer<typeof LinkPurpose>;
export type BlockKind = z.infer<typeof BlockKind>;
export type StaffRole = z.infer<typeof StaffRole>;
export type VendorStaffRole = z.infer<typeof VendorStaffRole>;
export type ReviewItemKind = z.infer<typeof ReviewItemKind>;
