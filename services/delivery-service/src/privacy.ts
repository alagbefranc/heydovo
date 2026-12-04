import { privacyEvents, userServiceEvents } from "@heydovo/contracts";
import type { Envelope } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";

import { emit } from "./deps";
import type { Deps } from "./deps";
import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";

/**
 * docs/ALGORITHMS.md §22 for this service: erase "drop-off snapshots and courier notes", keep the
 * delivery id, fee and status.
 * The snapshots carry no user id (`quote` and `book` name no user), so this service cannot pick a
 * closed user's rows out. Instead it keeps none longer than they are needed: every minute, a
 * quote's pickup and drop-off snapshots (the notes are part of the drop-off) are cleared once the
 * quote has expired and no delivery in flight uses it. A closed user has no open order (§22,
 * "Before closing"), so once no snapshot from before the closing is left, none of theirs is, and
 * `privacy.erasure_completed` answers `user.closed`. [CONFIRM owner: this reading, or a user id in
 * the contracts.]
 */

const ERASURE_KEY = (userId: string) => `erasure:delivery-service:${userId}`;

/** Our inbox: `user.closed` only. Other types on it (settings.changed, …) are not ours yet. */
export async function handleEvent(
  deps: Deps,
  body: unknown,
): Promise<"processed" | "duplicate" | "ignored"> {
  const type =
    body !== null && typeof body === "object"
      ? (body as Record<string, unknown>)["type"]
      : undefined;
  if (type !== "user.closed") return "ignored";
  const parsed = parseEvent(userServiceEvents["user.closed"], body);
  if (!parsed.ok) throw refuse("VALIDATION_FAILED");
  const event = parsed.event as Envelope & { data: { userId: string; closedAt: string } };
  return deps.store.tx(async (tx) => {
    if (!(await tx.recordEvent(event.id))) return "duplicate";
    await tx.addErasure(event.data.userId, new Date(event.data.closedAt));
    return "processed";
  }, "write");
}

/** The minute job: clear snapshots no longer needed, answer erasures, prune consumer records. */
export async function runMinutely(deps: Deps, log: Logger, correlationId: string): Promise<void> {
  const now = new Date(deps.now());
  const scrubbed = await deps.store.tx(async (tx) => {
    const count = await tx.scrubSnapshots(now);
    await tx.pruneEvents();
    return count;
  }, "write");
  const answered = await deps.store.tx(async (tx) => {
    const due = await tx.erasuresDue();
    for (const userId of due) {
      await emit(tx, deps.now, privacyEvents["privacy.erasure_completed"], {
        data: { userId, service: "delivery-service" },
        correlationId,
        idempotencyKey: ERASURE_KEY(userId),
      });
      await tx.markErased(userId, now);
    }
    return due.length;
  }, "write");
  if (scrubbed > 0 || answered > 0) log.info("retention", { scrubbed, answered });
}
