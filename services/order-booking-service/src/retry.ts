import type { Settlement } from "./store";

/**
 * How a step that cannot be taken is tried again (the owner, 2026-12-24: nothing repeats for ever
 * unseen, and a customer's money never waits long). The sweep tries it every minute for ten
 * minutes, then every ten; what someone does on the order (src/settle.ts called outside the sweep)
 * always tries at once. Staff are told once an hour has passed (src/alerts.ts).
 */

const MINUTE = 60_000;
/** Tried at every sweep for this long after it first could not be taken. */
export const QUICK_MS = 10 * MINUTE;
/** Then this far apart: also the longest a step waits once an outage is over. */
export const RETRY_EVERY_MS = 10 * MINUTE;
/** The cron comes a few seconds early or late: what is due within this long is due now. */
const SLACK_MS = MINUTE / 2;

/** Whether a time kept as ISO text has come, for a cron that runs once a minute. */
export const reached = (at: string, now: number, plusMs = 0): boolean =>
  now >= Date.parse(at) + plusMs - SLACK_MS;

/** A step still to be asked for. A `slot_check` is never one (src/bookings.ts `confirmPaid`). */
export const untaken = (step: Settlement): boolean =>
  step.done !== true && step.refused !== true && step.kind !== "slot_check";

/**
 * The steps one run tries (src/settle.ts). They are taken in order, so the first one waiting holds
 * back the rest; but not a courier to cancel, which holds back no money recorded after it (D-239).
 */
export function tried(steps: readonly Settlement[]): Settlement[] {
  const waiting = steps.filter(untaken);
  const holds = waiting.findIndex((step) => step.kind !== "cancel_delivery");
  return holds === -1 ? waiting : waiting.slice(0, holds + 1);
}

/** Whether the sweep tries now: one of the steps it would try is due. */
export const dueNow = (steps: readonly Settlement[], now: number): boolean =>
  tried(steps).some(
    ({ triedAt }) => triedAt === undefined || reached(triedAt, now, RETRY_EVERY_MS),
  );

/**
 * The step `key` could not be taken now: it keeps when that began, and, once the quick tries are
 * over, when it was last tried. The steps behind it keep nothing: their own time begins with their
 * own first try. False when nothing changed (the quick tries write once), or it was taken or refused
 * meanwhile by another caller.
 */
export function heldBack(steps: readonly Settlement[], key: string, now: number): boolean {
  const step = steps.find((s) => s.key === key);
  if (step === undefined || !untaken(step)) return false;
  const at = new Date(now).toISOString();
  if (step.since === undefined) {
    step.since = at;
    return true;
  }
  if (now - Date.parse(step.since) < QUICK_MS) return false;
  step.triedAt = at;
  return true;
}

/** The money steps staff are told about, as ops-monitor names them (src/alerts.ts). */
export const MONEY_STEPS = [
  "refund",
  "release",
  "capture",
  "compensate",
  "cancel_delivery",
] as const;
export type MoneyStep = Settlement & { kind: (typeof MONEY_STEPS)[number] };
export const isMoney = (step: Settlement): step is MoneyStep =>
  (MONEY_STEPS as readonly string[]).includes(step.kind);

/**
 * The step was answered. Taken: done. Refused for good: never asked again, and kept on the sweep's
 * list (not done) until staff are told, so a refusal is never lost with a log line (a `consume` is
 * no money: done at once). False when another caller's answer under the same key already stands: a
 * success is never undone by a refusal, and a refusal gives way to a success.
 */
export function answered(step: Settlement, refused: boolean, now: number): boolean {
  if (step.done === true || (refused && step.refused === true)) return false;
  if (refused) {
    step.refused = true;
    step.since ??= new Date(now).toISOString();
    if (!isMoney(step)) step.done = true;
  } else {
    step.done = true;
    delete step.refused;
  }
  // An approval id is one-use proof (§20): not kept once the wallet has it.
  if (step.kind === "refund") delete step.approvalIds;
  return true;
}
