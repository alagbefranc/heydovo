import { privacyEvents, userServiceEvents } from "@heydovo/contracts";
import { buildEnvelope, parseEvent, RpcError, stepKey } from "@heydovo/sdk";

import type { Alerter } from "./alerts";
import type { Logger } from "./lib/logger";
import type { ErasedCounts, Store } from "./store";
import { phoneHash } from "./webhook";

/**
 * Erasure on `user.closed` (docs/ALGORITHMS.md §22; D-119). This service keeps messages by number,
 * never by user id, and the event carries no number, so it asks user-service (`getErasureTarget`,
 * src/user-service.ts) which number the closed account's open delete request holds, erases that
 * number's part, then answers `privacy.erasure_completed` through the outbox in the same transaction
 * as the deletes. Once user-service has recorded that answer it drops the number (D-230).
 * - Erased: the number's inbound messages (whole rows: their metadata with the number is personal
 *   data too) and their photos in R2 (photos first, then rows, so a failure retries and never
 *   leaves an object whose row is gone), its outbound messages, its contact_channels row, and its
 *   relay_usage rows (by the same keyed hash the relay uses). Kept: its opt-out, a keyed hash,
 *   so STOP keeps working.
 * - Every photo key of a message is deleted, recorded or not (`inbound/<Telnyx id>/0..9`, src/media.ts),
 *   so a copy that finished after its sweep leaves nothing. While one of the number's photos is
 *   still being copied, it waits (retried; the sweep settles it within minutes).
 * - Idempotent: a replay, or two deliveries at once, erase once and answer the same (same data, same
 *   idempotency key; user-service records it once), also when the number has been dropped meanwhile.
 *   A Worker that dies before the transaction commits leaves the rows, so the next delivery finds
 *   their photos again and finishes; one that dies after it has the answer in the outbox.
 * - Fails closed: when user-service does not give a usable answer (down, too slow, a bug, an answer
 *   that breaks the contract, no binding), nothing is erased and nothing answered (D-119 item 3).
 *   The queue delivers it 5 times over about 17 hours (ERASURE_RETRY_SECONDS), then dead-letters it.
 *   Staff are told at the last delivery (`erasureGaveUp`), and by user-service's 7-day
 *   `erasure_overdue` item, since the delete request stays open.
 * - Bounded by the event's `closedAt`: only rows up to the closing (relay_usage up to its UTC day),
 *   so a number freed at closing and given to someone else keeps its later messages, also when the
 *   event is redelivered or replayed later. A closing dated after the event was sent is refused.
 *   Not caught (needs user-service to give the time itself, docs/PENDING.md): a date in the past that
 *   is wrong, which leaves the messages after it and still answers.
 * - Outbound copies are erased up to closedAt + 24 h (OUTBOUND_AFTER_CLOSE_MS).
 * - The number's unpublished events are deleted from the outbox too: `message.received` of each
 *   inbound message erased here (by Telnyx's id, so a photo whose copy settled after the closing
 *   goes too) and `security.secret_exposed` written up to the closing; `messaging.opted_out` / `opted_in` stay (their
 *   consumers must still learn the number's opt-out state). Published rows are never kept.
 * - No number (the account had none, or we have answered already): nothing to erase; answered.
 *   NOT_FOUND (no open delete request: every service has answered, or no such closing): nothing
 *   erased, no answer, an error log, and not retried, since asking again changes nothing. A forged
 *   `user.closed` on our inbox therefore erases nothing user-service does not confirm.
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
/**
 * The waits between the 5 deliveries of a closing (wrangler.jsonc max_retries 4): about 17 hours in
 * all, so an outage of an evening passes by itself. Cloudflare allows 24 hours each and keeps a
 * message 4 days. Also for a photo still being copied and a message arriving meanwhile.
 */
export const ERASURE_RETRY_SECONDS: readonly number[] = [900, 3_600, 14_400, 43_200];
/** How far user-service's clock may be ahead of the queue's. */
const CLOCK_DIFFERENCE_MS = 5 * 60_000;
/** Photos per message (src/media.ts copies at most 10, keys `inbound/<id>/0..9`). */
const PHOTOS_PER_MESSAGE = 10;
/** R2 deletes at most 1000 keys a call. */
const R2_DELETE_MAX = 1000;

/** user-service's `getErasureTarget` (src/user-service.ts). Throws when it has no usable answer. */
export interface ErasureTarget {
  get(
    userId: string,
    correlationId: string,
  ): Promise<{ phoneE164?: string | undefined } | "not_found">;
}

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
 * One delivery of `user.closed`, sent at `sentAt` (the queue's own time for it, the same on every
 * delivery). "retry": leave it for a later delivery (a malformed event ends in the dead-letter queue
 * that way, never handled); "ack": erased and answered. Throws when R2 or the database fails
 * (retried by the queue).
 */
export async function handleClosed(
  deps: ErasureDeps,
  body: unknown,
  sentAt: Date,
): Promise<"ack" | "retry"> {
  const { log } = deps;
  const parsed = parseEvent(CLOSED, body);
  if (!parsed.ok) {
    log.error("erasure_invalid", { fields: parsed.fields });
    return "retry";
  }
  const event = parsed.event;
  // Only what was there at the closing: the number may be someone's again afterwards.
  const closedAt = new Date(event.data.closedAt);
  // Compared with when it was sent, not with now: a later delivery would find the date gone by.
  if (closedAt.getTime() > sentAt.getTime() + CLOCK_DIFFERENCE_MS) {
    log.error("erasure_future_closing");
    return "retry";
  }
  let target: Awaited<ReturnType<ErasureTarget["get"]>>;
  try {
    target = await deps.target.get(event.data.userId, event.correlationId);
  } catch (error) {
    const code = error instanceof RpcError ? error.code : (error as Error).name;
    log.warn("erasure_target_unavailable", { code });
    return "retry";
  }
  if (target === "not_found") {
    // No open delete request: nothing to erase and nobody waiting for an answer. Acked: asking
    // again changes nothing.
    log.error("erasure_not_found");
    return "ack";
  }
  const phone = target.phoneE164;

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

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * The last delivery failed and the event goes to the dead-letter queue: staff are told once per
 * event (src/alerts.ts). Never throws. An event without a readable id is named by the queue's id for
 * the message, and none of its own text is used.
 */
export async function erasureGaveUp(
  deps: { log: Logger; alert: Alerter },
  body: unknown,
  messageId: string,
): Promise<void> {
  const id = (body as { id?: unknown }).id;
  const eventId = typeof id === "string" && UUID.test(id) ? id : undefined;
  deps.log.error("erasure_gave_up", { eventId });
  await deps.alert(
    { kind: "erasure_gave_up", ...(eventId === undefined ? {} : { eventId }) },
    eventId ?? messageId,
  );
}
