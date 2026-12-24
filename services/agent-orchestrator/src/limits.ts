/**
 * How often one number is answered (D-225, the owner, 2026-12-24; the model's own budgets are the relay's,
 * D-078 rule 2). A robot on the other side (an auto-reply, another agent) answers every text we send, so without
 * a limit two machines write to each other for ever. Pure rules; the ConversationDO keeps the
 * counts (`Replies`) under their own storage key, so they belong to the number, not to the person:
 * a new owner starts a fresh conversation (src/state.ts `startFresh`) but not a fresh count.
 *
 * - A turn that sends anything is one answer, however many texts it sends. 30 in an hour and 100 in
 *   24 hours; past either, the turn is silent and asks nothing of the model or another service.
 * - An explicit yes (a summary, or a shown full refund) may use 10 more, so an order the customer
 *   just approved is not lost; past those it is silent too, and nothing is confirmed.
 * - The fixed error text goes once an hour, except as the answer to an explicit yes.
 * - The emergency safety text has only its own limits, once in 5 minutes and 10 times in 24 hours.
 * - HELP / AIDE is an answer like any other, and past a limit it still gets one a day (carriers
 *   require a reply, docs/CONVERSATION.md §5 rule 10).
 * - Messages an event causes (payments, PIN, order updates) are not answers: never counted, never
 *   stopped here.
 * Everything is keyed by the turn (a digest of the inbound message's id), so a turn run again after
 * a failed send or write is the same answer.
 */

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/** The owner's numbers. A verified number's model budget is 40 turns a day, so it never meets them. */
export const ANSWERS_PER_HOUR = 30;
export const ANSWERS_PER_DAY = 100;
/** More answers past either limit, for an explicit yes only. [CONFIRM owner] */
export const YES_ROOM = 10;
export const ERROR_TEXT_EVERY_MS = HOUR_MS;
export const EMERGENCY_EVERY_MS = 5 * 60 * 1000;
export const EMERGENCIES_PER_DAY = 10;
export const HELP_PAST_LIMIT_EVERY_MS = DAY_MS;

/** One turn's mark: its key and when it answered (ms). */
export interface Mark {
  id: string;
  at: number;
}

export type LimitWindow = "hour" | "day";

const WINDOW_MS: Record<LimitWindow, number> = { hour: HOUR_MS, day: DAY_MS };

/** What the ConversationDO stores: no text, no number, no provider id. */
export interface Replies {
  /** The turns answered in the last 24 hours, oldest first. */
  answers: Mark[];
  /** The last turn that sent the fixed error text. */
  errorText?: Mark;
  /** The turns that sent the safety text in the last 24 hours, oldest first. */
  emergencies?: Mark[];
  /** The last turn answered HELP / AIDE past a limit. */
  help?: Mark;
  /** When each limit was last reported to ops. */
  told?: Partial<Record<LimitWindow, number>>;
}

export const noReplies = (): Replies => ({ answers: [] });

/** The limit this turn is past, or none. `yes`: an explicit yes, with its own room. */
export function pastLimit(
  replies: Replies,
  turn: string,
  now: number,
  yes: boolean,
): LimitWindow | undefined {
  if (replies.answers.some((a) => a.id === turn)) return undefined;
  const room = yes ? YES_ROOM : 0;
  const within = (ms: number) => replies.answers.filter((a) => now - a.at < ms).length;
  if (within(DAY_MS) >= ANSWERS_PER_DAY + room) return "day";
  if (within(HOUR_MS) >= ANSWERS_PER_HOUR + room) return "hour";
  return undefined;
}

/** Whether a text with its own limit may go: never sent, sent by this same turn, or long enough ago. */
export const isDue = (
  last: Mark | undefined,
  turn: string,
  now: number,
  everyMs: number,
): boolean => last === undefined || last.id === turn || now - last.at >= everyMs;

/** Whether the safety text may go: this same turn's own, or 5 minutes after the last and under 10 a day. */
export function safetyDue(replies: Replies, turn: string, now: number): boolean {
  const today = (replies.emergencies ?? []).filter((e) => now - e.at < DAY_MS);
  if (today.some((e) => e.id === turn)) return true;
  return today.length < EMERGENCIES_PER_DAY && isDue(today.at(-1), turn, now, EMERGENCY_EVERY_MS);
}

/** The mark of a turn that answers now; a turn run again keeps its first. */
export const markOf = (last: Mark | undefined, turn: string, now: number): Mark =>
  last?.id === turn ? last : { id: turn, at: now };

/** The marks of the last 24 hours with this turn's; a turn run again is already there. */
export function marked(marks: readonly Mark[], turn: string, now: number): Mark[] {
  const kept = marks.filter((m) => now - m.at < DAY_MS);
  return kept.some((m) => m.id === turn) ? kept : [...kept, { id: turn, at: now }];
}

/** The counts with this turn as one answer. */
export const answered = (replies: Replies, turn: string, now: number): Replies => ({
  ...replies,
  answers: marked(replies.answers, turn, now),
});

/** Whether this limit was not reported yet in its own window (one `log.error` per window). */
export function firstInWindow(replies: Replies, window: LimitWindow, now: number): boolean {
  const told = replies.told?.[window];
  return told === undefined || now - told >= WINDOW_MS[window];
}
