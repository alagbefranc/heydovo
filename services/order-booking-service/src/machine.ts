import { refuse } from "./refuse";

/**
 * The one transition module (docs/ALGORITHMS.md §5): every status change of an order or booking
 * goes through `move`, and anything not in these tables is INVALID_TRANSITION. Which actor may ask
 * for a change is decided by the callers; RLS only decides whose rows can be touched.
 *
 * Readings (docs/overnight/step-13-decisions.md): ACCEPTED goes on to PREPARING (an accept starts
 * the preparing); a delivery order sent to pickup by the over-cap choice (READY → READY_FOR_PICKUP,
 * §19) continues on the pickup machine's states; a trades booking can also end late-cancelled,
 * vendor-cancelled or no-show once the vendor is on the way; once the work started, no cancel at
 * all, only a dispute (D-185).
 */
export type MachineKind = "delivery" | "pickup" | "booking";

const PRE_PAY = {
  DRAFT: ["SUMMARY_SHOWN", "EXPIRED", "CANCELLED"],
  SUMMARY_SHOWN: ["AWAITING_PAYMENT", "EXPIRED", "CANCELLED"],
  AWAITING_PAYMENT: ["CONFIRMED", "EXPIRED", "FAILED", "CANCELLED"],
  CONFIRMED: ["ACCEPTED", "DECLINED", "AUTO_CANCELLED", "CANCELLED"],
  ACCEPTED: ["PREPARING", "CANCELLED"],
};

const PICKUP_END = {
  READY_FOR_PICKUP: ["COLLECTED", "UNCLAIMED", "CANCELLED"],
  COLLECTED: ["COMPLETED"],
};

export const MACHINES: Record<MachineKind, Record<string, readonly string[]>> = {
  delivery: {
    ...PRE_PAY,
    PREPARING: ["READY", "CANCELLED"],
    READY: ["COURIER_ASSIGNED", "READY_FOR_PICKUP", "CANCELLED"],
    COURIER_ASSIGNED: ["PICKED_UP", "DELIVERY_FAILED", "CANCELLED"],
    PICKED_UP: ["DELIVERED", "DELIVERY_FAILED"],
    DELIVERED: ["COMPLETED"],
    ...PICKUP_END,
  },
  pickup: {
    ...PRE_PAY,
    PREPARING: ["READY_FOR_PICKUP", "CANCELLED"],
    ...PICKUP_END,
  },
  booking: {
    DRAFT: ["SUMMARY_SHOWN", "EXPIRED", "CANCELLED"],
    SUMMARY_SHOWN: ["AWAITING_PAYMENT", "EXPIRED", "CANCELLED"],
    AWAITING_PAYMENT: ["BOOKED", "EXPIRED", "FAILED", "CANCELLED"],
    BOOKED: ["ON_THE_WAY", "CANCELLED", "CANCELLED_LATE", "VENDOR_CANCELLED", "NO_SHOW"],
    ON_THE_WAY: ["STARTED", "CANCELLED_LATE", "VENDOR_CANCELLED", "NO_SHOW"],
    // A declined price goes back to STARTED for the one revision; a wait that ends unanswered,
    // declined twice or unpaid ends in DONE with the approved call-out alone (D-166 items 5, 19, 21).
    // No cancel once the work started, only a dispute (D-185).
    STARTED: ["FINAL_QUOTE_PENDING", "DONE"],
    FINAL_QUOTE_PENDING: ["FINAL_APPROVED", "STARTED", "DONE"],
    FINAL_APPROVED: ["DONE"],
    DONE: ["COMPLETED"],
  },
};

export function canMove(kind: MachineKind, from: string, to: string): boolean {
  return MACHINES[kind][from]?.includes(to) ?? false;
}

/** Returns `to`, or throws INVALID_TRANSITION. */
export function move<S extends string>(kind: MachineKind, from: string, to: S): S {
  if (!canMove(kind, from, to)) throw refuse("INVALID_TRANSITION");
  return to;
}
