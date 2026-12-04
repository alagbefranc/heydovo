import { privacyEvents, userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope, parseEvent, stepKey } from "@heydovo/sdk";

import { AppError } from "./lib/errors";
import type { Logger } from "./lib/logger";
import type { ErasedCounts, Store } from "./store";
import { phoneHash } from "./webhook";

/**
 * Erasure on `user.closed` (docs/ALGORITHMS.md §22; D-119). This service keeps messages by number,
 * never by user id, and the event carries no number, so it asks user-service (`getErasureTarget`)
 * which number the closed account's open delete request holds, erases that number's part, then
 * answers `privacy.erasure_completed` through the outbox in the same transaction as the deletes.
 * - Erased: the number's inbound messages (whole rows: their metadata with the number is personal
 *   data too) and their photos in R2 (photos first, then rows, so a failure retries and never
 *   leaves an object whose row is gone), its outbound messages, its contact_channels row, and its
 *   relay_usage rows (by the same keyed hash the relay uses). Kept: its opt-out, a keyed hash,
 *   so STOP keeps working.
 * - Every photo key of a message is deleted, recorded or not (`inbound/<Telnyx id>/0..9`, src/media.ts),
 *   so a copy that finished after its sweep leaves nothing. While one of the number's photos is
 *   still being copied, it waits (retried; the sweep settles it within minutes).
 * - Idempotent: a replay finds nothing left and answers the same (same data, same idempotency key).
 * - Fails closed: until user-service builds `getErasureTarget`, the target is a stand-in that is
 *   always UNAVAILABLE, so the message is retried and no answer is sent (D-119 item 3); user-service's
 *   7-day `erasure_overdue` item then shows it. No USER_SERVICE binding or allow-list row yet.
 * - Bounded by the event's `closedAt`: only rows up to the closing (relay_usage up to its UTC day),
 *   so a number freed at closing and given to someone else keeps its later messages, also when the
 *   event is redelivered or replayed later.
 * - Outbound copies are erased up to closedAt + 24 h (OUTBOUND_AFTER_CLOSE_MS).
 * - The number's unpublished events are deleted from the outbox too: `message.received` of each
 *   inbound message erased here (by Telnyx's id, so a photo whose copy settled after the closing
 *   goes too) and `security.secret_exposed` written up to the closing; `messaging.opted_out` / `opted_in` stay (their
 *   consumers must still learn the number's opt-out state). Published rows are never kept.
 * - An account with no number: nothing to erase; answered. NOT_FOUND (no open delete request):
 *   nothing erased and no answer (an error log), so user-service's overdue item shows it.
 *   A forged `user.closed` on our inbox therefore erases nothing user-service does not confirm.
 * - Voice conversations still held at Telnyx (`DELETE /ai/conversations/{id}`, D-078 rule 5) are
 *   step 21's: not erased here yet.
 * Logs carry outcomes and counts only: never the number, the user id or a key.
 */

const CLOSED = userServiceEvents["user.closed"];
/**
 * Our own copies of texts sent to the number are erased up to closedAt + 24 h (the closing
 * confirmation, for one): D-120. Inbound messages, contacts and relay_usage stay bounded by
 * closedAt.
 */
export const OUTBOUND_AFTER_CLOSE_MS = 24 * 60 * 60 * 1000;
const ERASED = privacyEvents["privacy.erasure_completed"];
const E164 = /^\+[1-9][0-9]{6,14}$/;
/** Photos per message (src/media.ts copies at most 10, keys `inbound/<id>/0..9`). */
const PHOTOS_PER_MESSAGE = 10;
/** R2 deletes at most 1000 keys a call. */
const R2_DELETE_MAX = 1000;

/** user-service's `getErasureTarget` (planned contract, D-119 items 2 and 4). Throws when it cannot answer. */
export interface ErasureTarget {
  get(
    userId: string,
    correlationId: string,
  ): Promise<{ phoneE164?: string | undefined } | "not_found">;
}

/**
 * The stand-in until user-service builds `getErasureTarget`: fails closed (D-119 item 3).
 * shortcut: replaced by a client on a USER_SERVICE binding in the user-service session.
 */
export const unbuiltErasureTarget: ErasureTarget = {
  get: () => Promise.reject(new AppError("UNAVAILABLE", 503, "getErasureTarget is not built yet")),
};

/** The R2 bucket's delete (MEDIA_BUCKET). */
export interface MediaDeleter {
  delete(keys: string[]): Promise<void>;
}

/** Every photo key a message can have, recorded or not. */
export function photoKeys(providerMessageIds: readonly string[]): string[] {
  return providerMessageIds.flatMap((id) =>
    Array.from({ length: PHOTOS_PER_MESSAGE }, (_, i) => `inbound/${id}/${String(i)}`),
  );
}

/** Deletes every photo of these messages, at most 1000 keys a call. */
export async function deletePhotos(
  media: MediaDeleter,
  providerMessageIds: readonly string[],
): Promise<void> {
  const keys = photoKeys(providerMessageIds);
  for (let i = 0; i < keys.length; i += R2_DELETE_MAX) {
    await media.delete(keys.slice(i, i + R2_DELETE_MAX));
  }
}

export interface ErasureDeps {
  store: Store;
  target: ErasureTarget;
  media: MediaDeleter;
  /** OPT_OUT_HASH_KEY: relay_usage keeps the number as this keyed hash. */
  hashKey: string;
  now: () => number;
  log: Logger;
}

/** Thrown inside the transaction to roll it back: a message arrived after its photos were deleted. */
class ErasureRace extends Error {}

/**
 * One delivery of `user.closed`. "retry": leave it for a later delivery (a malformed event ends in
 * the dead-letter queue that way, never handled); "ack": erased and answered. Throws when R2 or the
 * database fails (retried by the queue).
 */
export async function handleClosed(deps: ErasureDeps, body: unknown): Promise<"ack" | "retry"> {
  const { log } = deps;
  const parsed = parseEvent(CLOSED, body);
  if (!parsed.ok) {
    log.error("erasure_invalid", { fields: parsed.fields });
    return "retry";
  }
  const event = parsed.event;
  let target: Awaited<ReturnType<ErasureTarget["get"]>>;
  try {
    target = await deps.target.get(event.data.userId, event.correlationId);
  } catch (error) {
    const code = error instanceof AppError ? error.code : (error as Error).name;
    log.warn("erasure_target_unavailable", { code });
    return "retry";
  }
  if (target === "not_found") {
    // No open delete request: nothing to erase, and no answer, so a wrong closing shows in
    // user-service's overdue item rather than being marked complete. Acked: asking again changes nothing.
    log.error("erasure_not_found");
    return "ack";
  }
  const phone = target.phoneE164;
  // Only what was there at the closing: the number may be someone's again afterwards.
  const closedAt = new Date(event.data.closedAt);
  if (phone !== undefined && !E164.test(phone)) {
    log.error("erasure_target_invalid");
    return "retry";
  }

  let known = new Set<string>();
  let hash = "";
  if (phone !== undefined) {
    const rows = await deps.store.tx((tx) => tx.inboundFrom(phone, closedAt));
    if (rows.some((r) => r.mediaPending)) {
      log.info("erasure_waiting", { reason: "media_pending" });
      return "retry";
    }
    known = new Set(rows.map((r) => r.providerMessageId));
    await deletePhotos(deps.media, [...known]);
    hash = await phoneHash(deps.hashKey, phone);
  }

  let counts: ErasedCounts = { inbound: 0, outbound: 0, contacts: 0, relayUsage: 0, outbox: 0 };
  try {
    await deps.store.tx(async (tx) => {
      if (phone !== undefined) {
        const { inboundIds, ...erased } = await tx.eraseNumber(phone, hash, {
          closedAt,
          outboundUntil: new Date(closedAt.getTime() + OUTBOUND_AFTER_CLOSE_MS),
        });
        // A message stored after its photos were deleted: roll back and start again.
        if (inboundIds.some((id) => !known.has(id))) throw new ErasureRace();
        counts = erased;
      }
      await tx.writeEvent(
        buildEnvelope(
          ERASED,
          {
            data: { userId: event.data.userId, service: "messaging-gateway" },
            correlationId: event.correlationId,
            idempotencyKey: stepKey(event.id, "erasure_completed"),
            actor: { kind: "system" },
          },
          deps.now,
        ),
      );
    });
  } catch (error) {
    if (!(error instanceof ErasureRace)) throw error;
    log.info("erasure_waiting", { reason: "new_message" });
    return "retry";
  }
  log.info("erasure", {
    outcome: phone === undefined ? "nothing_held" : "erased",
    photosFor: known.size,
    ...counts,
  });
  return "ack";
}
