import { z } from "zod";

import { AuthUserId, Cents, IsoUtc, OrderRef, text, Uuid } from "./primitives";
import { ServiceName } from "./services";

/** Enums and value shapes that more than one service's contract uses. */

// --- Who did it, and through which door --------------------------------------------------------

export const ActorKind = z
  .enum(["user", "vendor", "staff", "system", "agent"])
  .meta({ id: "ActorKind" });

/** The door an action came through. Optional on the event envelope's actor. */
export const ActorVia = z
  .enum([
    "portal",
    "admin_portal",
    "sms",
    "rcs",
    "whatsapp",
    "imessage",
    "voice",
    "mcp",
    "system",
    "link",
  ])
  .meta({ id: "ActorVia" });

/**
 * The actor on every event envelope. `id` is the user's id, a vendor staff member's id, or for
 * Hey Dovo staff their sign-in id, so any UUID version is accepted.
 */
export const Actor = z
  .strictObject({ kind: ActorKind, id: z.uuid().optional(), via: ActorVia.optional() })
  .meta({ id: "Actor" });

/**
 * The doors a vendor action can come through (docs/ALGORITHMS.md §17). `link`: the one-tap vendor
 * action link's button (§8, D-081 C10), the actor built by auth-security from the link. Never
 * `imessage`: the iMessage line is for customers only (D-162).
 */
export const VendorActorVia = z
  .enum(["portal", "sms", "rcs", "whatsapp", "link"])
  .meta({ id: "VendorActorVia" });

/**
 * The verified actor (docs/AUTH.md §6): built by api-gateway from a verified session or link, or by
 * agent-orchestrator from a verified sender, never taken from a request body. A service still
 * re-checks ownership, and RLS checks it again.
 */

/** A customer. Internal customer methods take `userId`; this is for paths that need the door too. */
export const CustomerActor = z
  .strictObject({
    kind: z.literal("user"),
    id: Uuid,
    via: z.enum(["sms", "rcs", "whatsapp", "imessage", "voice", "mcp", "link"]),
  })
  .meta({ id: "CustomerActor" });

/**
 * A vendor staff member: who (`id` is the staff record), which vendor, which role and locations,
 * and through which door. Every vendor-portal method takes its vendor scope from here, never from
 * a separate field a caller could set.
 */
/** A vendor business's review status (vendor-service owns it). */
export const VendorStatus = z
  .enum(["applied", "under_review", "approved", "paused", "rejected", "closed"])
  .meta({ id: "VendorStatus" });

export const VendorActor = z
  .strictObject({
    kind: z.literal("vendor"),
    id: Uuid,
    vendorId: Uuid,
    role: z.enum(["owner", "manager", "staff"]),
    locationIds: z.array(Uuid).max(50),
    /**
     * From vendor-service when the actor is built (cached briefly, never from a token), so services
     * and RLS (`app.vendor_status`) can require an approved vendor on operational paths (D-040).
     */
    vendorStatus: VendorStatus,
    via: VendorActorVia,
  })
  .meta({ id: "VendorActor" });

/** A Hey Dovo staff member, signed in to the admin portal (Zero Trust Access + Supabase 2FA). */
export const StaffActor = z
  .strictObject({
    kind: z.literal("staff"),
    id: AuthUserId,
    role: z.enum(["owner", "support", "finance", "ops"]),
    via: z.literal("admin_portal"),
  })
  .meta({ id: "StaffActor" });

/** A scheduled job, a Workflow or the agent acting on its own (an auto-cancel, a timeout). */
export const SystemActor = z
  .strictObject({ kind: z.enum(["system", "agent"]), service: ServiceName })
  .meta({ id: "SystemActor" });

export const VerifiedActor = z
  .discriminatedUnion("kind", [CustomerActor, VendorActor, StaffActor, SystemActor])
  .meta({ id: "VerifiedActor" });

// --- Messaging ---------------------------------------------------------------------------------

/**
 * `imessage`: the Blooio iMessage line (D-162), customers only, a second number beside the Telnyx
 * one that carries the other three.
 */
export const Channel = z.enum(["sms", "rcs", "whatsapp", "imessage"]).meta({ id: "Channel" });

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

/**
 * How the total is paid: the part approved with the PIN (`walletCents`, now a hold on a saved card,
 * D-089) and the payment-link part. Never both since D-089 item 4. Going (D-156): it becomes a
 * saved-card hold or a payment link, plus the points used, once every reader has moved.
 */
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
    /** Unfreezing an account yourself: the link, then an OTP, then the PIN (answer 1b, 2026-11-30). */
    "unfreeze",
    /**
     * The vendor's one-tap action link (D-074 item 2, D-081 A1): ready on a delivery order, or a
     * store's pause; bound to the staff member and phone, the order (or location) and the action;
     * one use (docs/ALGORITHMS.md §8, §14, §17).
     */
    "vendor_action",
    /**
     * The one-time ticket that registers a passkey on the setup page (D-093 item 1): answered only
     * by `setPin` on a `setup` link, never texted or shown as a URL; 5 minutes, one passkey.
     */
    "passkey_register",
    /**
     * The email-confirm link (D-094 item 3, D-081 C8, C15): emailed to the address being added,
     * never texted; 24 hours, one use. Opening it does nothing: the page's button confirms
     * (mail scanners open links). Made only by auth-security (`addEmail`), never by a caller.
     */
    "email_confirm",
    /**
     * The factor page (D-094 item 5, D-096 item 4): asked for by agent-orchestrator when the person
     * asks in chat; 15 minutes, a one-time code, then the PIN (D-081 C19). One use.
     */
    "factor",
    /**
     * Cancels a first factor added later that does not count yet (D-079, D-081 A3): texted by
     * notification-service on `security.factor_added`; 72 hours (D-096 item 4). Its page also
     * offers to freeze the account.
     */
    "factor_cancel",
    /**
     * "Your security settings changed. Not you?" after a factor is added while one counts, or
     * removed (D-079, D-081 A3, C9): texted, and emailed to the confirmed address, by
     * notification-service on `security.factor_changed`; 72 hours (D-082 3.7). Its page's only
     * action is `freeze`, a staff-only freeze; neither copy reverts the change (D-096 item 6).
     */
    "factor_undo",
    /**
     * The Vault page (D-089 item 2, D-091 item 2, D-156): the customer's saved cards and Dovo
     * Points. Made only by wallet-payments-service (`createVaultLink`), texted by our code when the
     * customer asks; 15 minutes. Opening it and every change need the PIN (`verifyVaultPin`), each
     * PIN giving a one-time pass for that one action. `topup` goes once no caller makes one (D-156).
     */
    "vault",
    /**
     * The final-price page (D-166 items 2, 18): the pro's final price with Approve and Decline;
     * approving a price above the amount already approved on a saved card takes the PIN here
     * (`verifyPin`). Made by order-booking when the price is sent, bound to the booking, the amount
     * the PIN would approve and the final summary's hash; 24 hours (BOOKING_LINK_MINUTES).
     */
    "final_price",
    /**
     * The late-cancel page (D-166 items 6, 16, 17): "cancel and keep the call-out", a cancellation
     * that costs the customer money. It asks every customer for the PIN (D-079 items 2, 3), link
     * payers included. Made by order-booking, bound to the booking, the amount kept and the
     * cancellation's summary hash; 30 minutes (BOOKING_LINK_MINUTES).
     */
    "late_cancel",
  ])
  .meta({ id: "LinkPurpose" });

/**
 * What a PIN on the Vault page allows (D-156 item 3): opening it, starting to add a card, making a
 * card the default, removing one. Each PIN gives a one-time pass for one action (and one card).
 */
export const VaultAction = z
  .enum(["open", "add_card", "set_default", "remove_card"])
  .meta({ id: "VaultAction" });

/** The two Vault actions that name a card. */
export const VAULT_CARD_ACTIONS = ["set_default", "remove_card"] as const;

export const OtpPurpose = z
  .enum([
    "setup",
    "pin_reset",
    "reverify",
    "privacy",
    "vendor_staff_phone",
    "muse_link",
    "unfreeze",
  ])
  .meta({ id: "OtpPurpose" });

/** The table in §18. */
export const BlockKind = z
  .enum([
    "locked",
    "reset_required",
    "post_reset_cap",
    "sim_change",
    "frozen",
    /** A PIN reset after 90+ days without activity: support checks identity before the wallet unlocks (AUTH.md §2). */
    "inactive_reset",
    "step_up",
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
  // `close_wallet` goes with closing a wallet (D-089, D-156) once no caller asks for it.
  .enum(["refund", "lift_block", "chargeback_evidence", "close_wallet"])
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
    "inactive_reset",
    /** A photo refund past the per-customer limits: staff review it, it is not refused (2026-11-30). */
    "photo_refund_review",
    /** Goes with closing a wallet (D-089, D-156) once no item of this kind is open. */
    "wallet_close_remainder",
    "erasure_overdue",
  ])
  .meta({ id: "ReviewItemKind" });

export type Actor = z.infer<typeof Actor>;
export type ActorVia = z.infer<typeof ActorVia>;
export type VendorActor = z.infer<typeof VendorActor>;
export type VendorStatus = z.infer<typeof VendorStatus>;
export type StaffActor = z.infer<typeof StaffActor>;
export type CustomerActor = z.infer<typeof CustomerActor>;
export type VerifiedActor = z.infer<typeof VerifiedActor>;
export type Channel = z.infer<typeof Channel>;
export type Fulfilment = z.infer<typeof Fulfilment>;
export type RefType = z.infer<typeof RefType>;
export type OrderStatus = z.infer<typeof OrderStatus>;
export type BookingStatus = z.infer<typeof BookingStatus>;
export type Totals = z.infer<typeof Totals>;
export type PaymentPlan = z.infer<typeof PaymentPlan>;
export type LinkPurpose = z.infer<typeof LinkPurpose>;
export type VaultAction = z.infer<typeof VaultAction>;
export type BlockKind = z.infer<typeof BlockKind>;
export type StaffRole = z.infer<typeof StaffRole>;
export type VendorStaffRole = z.infer<typeof VendorStaffRole>;
export type ReviewItemKind = z.infer<typeof ReviewItemKind>;
