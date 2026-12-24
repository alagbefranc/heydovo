import { z } from "zod";

import { contractType } from "./lanes";
import type { Logger } from "./lib/logger";
import { sqlState } from "./refuse";
import { CLAIM_MS } from "./staff-text";

/**
 * What a queue message is told once it was looked at (D-057):
 * - done, seen before, too old to matter, or a type we do not act on: acknowledged, so it is never
 *   delivered again;
 * - refused (malformed, on the wrong queue, not sent here): retried at once until the queue
 *   dead-letters it, each time with an error in the log. Trying again cannot help it;
 * - failed: retried later, DELIVERIES times in all over about 75 minutes, then dead-lettered. What
 *   only matters until a moment (`RetryBefore`: a new order's alert) is tried that often before it;
 * - busy (another delivery is doing the same work): retried once that one's claim has run out.
 * Nothing of a body is logged but its type (when the contract has it) and its event id.
 */

export type Outcome =
  | "processed"
  | "duplicate"
  | "ignored"
  | "stale"
  | "busy"
  | "invalid"
  | "wrong_queue"
  | "not_sent_here";

export interface InboxMessage {
  body: unknown;
  /** 1 the first time. */
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

const REFUSED: Partial<Record<Outcome, string>> = {
  invalid: "event_invalid",
  wrong_queue: "event_on_wrong_queue",
  not_sent_here: "event_not_sent_here",
};

/**
 * How often a message is delivered before the queue dead-letters it: keep equal to wrangler.jsonc's
 * `max_retries` plus one (a test checks).
 */
export const DELIVERIES = 5;

/** A failure, and the moment (Unix ms) after which trying again is of no use. */
export class RetryBefore extends Error {
  constructor(
    readonly until: number,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : "failed", { cause });
  }
}

/** 30 s, 2.5 min, 12.5 min, then an hour (as catalogue-quotes-service, D-211). */
const backOff = (attempts: number) => Math.min(30 * 5 ** (attempts - 1), 3600);

/**
 * The same, but with a moment it must come before, the tries left share three quarters of the time
 * left. For the default accept time, 10 minutes, the deliveries come at 0 s, 30 s, 172 s, 332 s and
 * 533 s; for an hour at 0 s, 30 s, 3 min, 15.5 min and 49 min. The quarter kept back is for a queue
 * that delivers late, and for the store to answer.
 */
function retryIn(attempts: number, until: number | undefined, now: number): number {
  if (until === undefined) return backOff(attempts);
  const left = Math.max(0, until - now) / 1000;
  const tries = Math.max(1, DELIVERIES - attempts);
  return Math.min(backOff(attempts), Math.floor((left * 0.75) / tries));
}

/** Just after another delivery's claim runs out: sooner is busy again, later is time lost. */
const BUSY_SECONDS = CLAIM_MS / 1000 + 5;

const Uuid = z.uuid();

/** Handles a batch one message at a time; true when any of them changed something. */
export async function consume(
  handle: (body: unknown, attempts: number) => Promise<Outcome>,
  messages: readonly InboxMessage[],
  log: Logger,
  now: () => number = Date.now,
): Promise<boolean> {
  let changed = false;
  for (const message of messages) {
    const { attempts } = message;
    const eventId = Uuid.safeParse((message.body as { id?: unknown } | null)?.id).data;
    const about = { type: contractType(message.body), eventId, attempts };
    try {
      const outcome = await handle(message.body, attempts);
      const refused = REFUSED[outcome];
      if (refused !== undefined) {
        log.error(refused, about);
        message.retry({ delaySeconds: 0 });
        continue;
      }
      if (outcome === "busy") {
        log.info("event_busy", about);
        message.retry({ delaySeconds: BUSY_SECONDS });
        continue;
      }
      if (outcome === "ignored") log.info("event_not_acted_on", about);
      // Too old at its first delivery is what a backlog looks like; later, we were the slow ones.
      if (outcome === "stale" && attempts > 1) log.error("event_stale_after_retry", about);
      else if (outcome === "stale") log.info("event_stale", about);
      changed ||= outcome === "processed";
      message.ack();
    } catch (thrown) {
      const until = thrown instanceof RetryBefore ? thrown.until : undefined;
      const error = thrown instanceof RetryBefore ? thrown.cause : thrown;
      log.error("event_failed", {
        ...about,
        errorType: error instanceof Error ? error.name : typeof error,
        sqlState: sqlState(error),
      });
      message.retry({ delaySeconds: retryIn(attempts, until, now()) });
    }
  }
  return changed;
}
