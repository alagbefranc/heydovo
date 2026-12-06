/**
 * The tracking page's customer steps (2026-12-06, owner): order-booking's statuses folded into four
 * words a customer reads at a glance, as real tracking pages show (Refero: PayPal 33637751…,
 * Instacart 854afd65…). Internal statuses before payment (DRAFT, SUMMARY_SHOWN, AWAITING_PAYMENT)
 * are never shown.
 */

export type MilestoneKey =
  | "paid"
  | "preparing"
  | "onTheWay"
  | "delivered"
  | "readyForPickup"
  | "pickedUp"
  | "booked"
  | "working"
  | "done";

type Plan = readonly (readonly [MilestoneKey, readonly string[]])[];

const DELIVERY: Plan = [
  ["paid", ["CONFIRMED"]],
  ["preparing", ["ACCEPTED", "PREPARING", "READY"]],
  ["onTheWay", ["COURIER_ASSIGNED", "PICKED_UP"]],
  ["delivered", ["DELIVERED", "COMPLETED"]],
];

const PICKUP: Plan = [
  ["paid", ["CONFIRMED"]],
  ["preparing", ["ACCEPTED", "PREPARING"]],
  ["readyForPickup", ["READY", "READY_FOR_PICKUP"]],
  ["pickedUp", ["COLLECTED", "COMPLETED"]],
];

const BOOKING: Plan = [
  ["booked", ["BOOKED"]],
  ["onTheWay", ["ON_THE_WAY"]],
  ["working", ["STARTED", "FINAL_QUOTE_PENDING", "FINAL_APPROVED"]],
  ["done", ["DONE", "COMPLETED"]],
];

const BOOKING_ONLY = new Set(BOOKING.flatMap(([, s]) => s).filter((s) => s !== "COMPLETED"));

/** The statuses that end an order or booking without it reaching the customer. */
export const ENDED_STATUSES: ReadonlySet<string> = new Set([
  "EXPIRED",
  "FAILED",
  "DECLINED",
  "AUTO_CANCELLED",
  "CANCELLED",
  "DELIVERY_FAILED",
  "UNCLAIMED",
  "CANCELLED_LATE",
  "VENDOR_CANCELLED",
  "NO_SHOW",
]);

export interface Milestones {
  steps: { key: MilestoneKey; at?: string }[];
  /** The last step reached, -1 before payment. */
  current: number;
  /** The last step is reached: delivered, picked up or done. */
  finished: boolean;
  /** How it stopped, when it did. */
  ended?: { status: string; at?: string };
}

export interface TrackView {
  refType?: string | undefined;
  status: string;
  fulfilment?: string | undefined;
  timeline: readonly { status: string; at: string }[];
}

export function milestones(view: TrackView): Milestones {
  const seen = [view.status, ...view.timeline.map((e) => e.status)];
  // refType is exact; the statuses are the fallback for a view without it.
  const plan =
    (view.refType ?? (seen.some((s) => BOOKING_ONLY.has(s)) ? "booking" : "order")) === "booking"
      ? BOOKING
      : view.fulfilment === "pickup"
        ? PICKUP
        : DELIVERY;
  const steps = plan.map(([key, statuses]) => {
    const at = view.timeline.find((e) => statuses.includes(e.status))?.at;
    return at === undefined ? { key } : { key, at };
  });
  let current = -1;
  plan.forEach(([, statuses], i) => {
    if (seen.some((s) => statuses.includes(s))) current = i;
  });
  const endedEntry = [...view.timeline].reverse().find((e) => ENDED_STATUSES.has(e.status));
  const ended = ENDED_STATUSES.has(view.status)
    ? { status: view.status, ...(endedEntry === undefined ? {} : { at: endedEntry.at }) }
    : undefined;
  return {
    steps,
    current,
    finished: ended === undefined && current === plan.length - 1,
    ...(ended === undefined ? {} : { ended }),
  };
}

/** What the tracking page's headline says, and whether the ETA and courier link still apply. */
export type Headline =
  | { kind: "at"; key: MilestoneKey; at: string; live: false }
  | { kind: "step"; key: MilestoneKey; live: boolean }
  | { kind: "status"; status: string; live: boolean };

export function trackHeadline(view: TrackView): Headline {
  const m = milestones(view);
  if (m.ended !== undefined) return { kind: "status", status: m.ended.status, live: false };
  // A final price waiting for the customer is said as it is, not folded into "Work in progress".
  if (view.status === "FINAL_QUOTE_PENDING")
    return { kind: "status", status: view.status, live: true };
  const step = m.steps[m.current];
  if (m.finished && step !== undefined) {
    return step.at === undefined
      ? { kind: "step", key: step.key, live: false }
      : { kind: "at", key: step.key, at: step.at, live: false };
  }
  if (step !== undefined) return { kind: "step", key: step.key, live: true };
  return { kind: "status", status: view.status, live: true };
}
