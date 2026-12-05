/**
 * PROPOSED, NOT WIRED (D-047 item 3; docs/BUILD_PLAN.md step 16): the vendor-mode agent's tools and
 * guards, for the owner's review before vendor mode is built. Nothing imports this file; it is not
 * exported from src/index.ts, not in REVIEW.md or contract.lock.json, and no service uses it. Once
 * approved it moves to src/agent-tools/ with docs/CONTRACTS.md and test/docs-coverage.test.ts in the
 * same commit. The design is summarised in services/agent-orchestrator/PLAN-step16.md.
 *
 * Rules every tool keeps (as the customer tools, test/tools.test.ts):
 * - strict objects, every field required (`.nullable()` where the model may leave it empty);
 * - never a staff id, phone, vendor id, actor, code, pickup code, link, amount or idempotency key:
 *   the actor is built by agent-orchestrator from the verified staff number (vendor-service
 *   `getStaffByPhone`), and the pickup code is read by code from the staff's own message;
 * - the model's arguments are parsed again with these schemas before any call.
 *
 * Guards, all in agent-orchestrator code, before any call (the `guard` field names them):
 * - `staff`: the sender is a verified staff number; `auth.getCommandPolicy(phone)` says not frozen
 *   and not in a step-up hour (during one, every tool answers `vendor.stepup_code_required` and acts
 *   on nothing, D-074); the ref (or the only live order) is at one of the actor's locations; a staff
 *   member at two vendors with no ref is asked one line (D-059); a stale or unknown ref is reported
 *   with `auth.recordCommandSignal(unknown_ref)`.
 * - `owner_manager`: `staff` and the actor's role is owner or manager (§17).
 * - `link_only`: the action is never taken from typed words (D-074): our code texts the one-tap
 *   link (order-booking asks auth-security for a ready link; vendor-service for a pause link), and
 *   sends it again when the vendor asks by text. On WhatsApp and RCS a `va:<token>` button that
 *   reaches our code still works in its place [Q6].
 * Every action is answered with a short confirmation naming the ref, from the state order-booking
 * returns, late replies included (`vendor.already_done`, `vendor.late_reply`).
 */
import { z } from "zod";

import { OrderRef, text } from "../src/common/primitives";
import { DeclineReason } from "../src/rpc/order-booking-service";

/** A store as the model sees it: a per-conversation handle, never a location id. */
const LocationHandle = z.string().regex(/^store_[0-9]{1,3}$/);

export type ProposedVendorGuard = "staff" | "owner_manager" | "link_only" | "always_allowed";

export interface ProposedVendorTool {
  description: string;
  calls: readonly string[];
  guard: readonly ProposedVendorGuard[];
  input: z.ZodType;
}

const empty = z.strictObject({});

export const PROPOSED_VENDOR_TOOLS = {
  vendor_accept: {
    description: "Accept a new order, with when it will be ready.",
    calls: ["order-booking-service.accept", "auth-security-service.recordCommandSignal"],
    guard: ["staff"],
    input: z.strictObject({
      /** null: the one order waiting for this store; asked about when there are several. */
      ref: OrderRef.nullable(),
      readyInMinutes: z.int().min(5).max(240),
    }),
  },
  vendor_decline: {
    description: "Decline a new order, with the reason the store gave.",
    calls: ["order-booking-service.decline", "auth-security-service.recordCommandSignal"],
    guard: ["staff"],
    input: z.strictObject({
      ref: OrderRef.nullable(),
      reason: DeclineReason,
      note: text(200).nullable(),
    }),
  },
  vendor_ready: {
    description:
      "The store says an order is ready. A pickup order is marked ready; for a delivery order a one-tap link is sent instead.",
    calls: ["order-booking-service.markReady"],
    guard: ["staff", "link_only"],
    input: z.strictObject({ ref: OrderRef.nullable() }),
  },
  vendor_substitution: {
    description: "The store is out of an item: offer the customer a substitute or a refund for it.",
    calls: ["order-booking-service.proposeSubstitution"],
    guard: ["staff"],
    input: z.strictObject({
      ref: OrderRef.nullable(),
      outOfItem: text(120),
      suggestion: text(120).nullable(),
    }),
  },
  vendor_pause: {
    description:
      "The store wants to stop taking orders for now. A one-tap link is sent to confirm.",
    calls: ["vendor-service.pauseLocation"],
    guard: ["owner_manager", "link_only"],
    input: z.strictObject({ store: LocationHandle.nullable() }),
  },
  vendor_resume: {
    description: "The store wants to take orders again.",
    calls: ["vendor-service.resumeLocation"],
    guard: ["owner_manager"],
    input: z.strictObject({ store: LocationHandle.nullable() }),
  },
  vendor_help: {
    description: "Send the store the vendor help message.",
    calls: [],
    guard: ["always_allowed"],
    input: empty,
  },
  vendor_picked: {
    description:
      "The customer collected a pickup order. The pickup code is read from the store's own message by code, never passed here.",
    calls: ["order-booking-service.verifyPickupCode"],
    guard: ["staff"],
    input: z.strictObject({ ref: OrderRef.nullable() }),
  },
} as const satisfies Record<string, ProposedVendorTool>;
