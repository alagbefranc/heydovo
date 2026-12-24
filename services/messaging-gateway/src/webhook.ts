import { messagingGatewayEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { buildEnvelope, maskSecrets } from "@heydovo/sdk";
import type { ExposureCheck } from "@heydovo/sdk";
import type { z } from "zod";

import { DRIFT_REASONS, parseBlooioEvent } from "./blooio";
import { verifyBlooioSignature } from "./blooio-verify";
import { autoresponseKind, isOptInWord, keywordOf } from "./keywords";
import { AppError, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import { storeMedia } from "./media";
import type { MediaDeps } from "./media";
import { stripSourceTag } from "./source-tag";
import type { Channel, InboundRow, InboundType, Store, Tx } from "./store";
import { parseInbound } from "./telnyx";
import type { InboundMessage, MediaItem, ReceiptEvent } from "./telnyx";
import { verifySignature } from "./verify";

/**
 * The messaging profile's webhook (CLAUDE.md "Inbound pipeline", docs/ALGORITHMS.md §15):
 * verify the signature on the raw bytes → read the event (receipts of our sends go to
 * `handleReceipt`; other events are acked and dropped) → the rate limit → mask in memory → in one transaction: store the masked message (a redelivery stops here), handle the
 * keyword, write the events to the outbox → ack. Telnyx retries anything but a 2xx, so a database
 * failure answers 500 and the redelivery is deduped. The raw body and the person's words never
 * reach a log, an error or the outbox; only the masked text does.
 * - Rate limit (D-113): 30 messages a minute per sender, keyed by the keyed hash of the number
 *   (never the number), checked after the signature and before masking; over it, nothing is
 *   stored and the webhook is acked. Opt-out words and Telnyx's START are never limited (our
 *   record must follow Telnyx's). A limiter that fails lets the message through: dropping a
 *   customer's text is the worse failure.
 * - Photos: the message is stored with `media_pending` and acked; the copy into R2 runs after the
 *   answer (`defer`, the Worker's waitUntil), then `message.received` is written with the keys. A
 *   copy that never finished is published by the sweep (`sweepMedia`) without photos. Nothing is
 *   copied for a redelivery, an opt-out, an opt-in, or a refused row.
 * - Opt-in (D-113): Telnyx's START reply is the one reply, as its STOP reply is (D-111); Dovo
 *   records the opt-in and publishes `messaging.opted_in`, and sends nothing. Only Telnyx's
 *   `autoresponse_type` START opts in; a START word without it, on any channel, is a message.
 * - The routing record (`contact_channels`) is written for every stored message except an opt-out
 *   word, so a repeated STOP never looks like a later conversation.
 * - A message from one of Dovo's own numbers is acked and dropped before anything reads it, on
 *   both webhooks (`own_number`): Dovo must never answer itself.
 */

export interface WebhookDeps {
  store: Store;
  now: () => number;
  log: Logger;
  publicKey: CryptoKey;
  /** The opt-outs' keyed-hash key (OPT_OUT_HASH_KEY). */
  optOutKey: string;
  /** TELNYX_MESSAGING_PROFILE_ID: the account (and its signing key) is shared with other products. */
  profileId: string;
  /** auth-security's `checkSecretExposure` (§15). Until it is built: every candidate unavailable. */
  check?: ExposureCheck;
  /** Where photos go (src/media.ts). */
  media: MediaDeps;
  /** Runs work after the answer (the Worker's waitUntil). Without it, work runs before the ack. */
  defer?: (work: Promise<unknown>) => void;
  /** RATE_LIMIT_INBOUND (D-113). Without it, nothing is limited. */
  limiter?: { limit(options: { key: string }): Promise<{ success: boolean }> };
  /** Dovo's own numbers (src/config.ts `ownNumbers`): a message from one is dropped. */
  ownNumbers: readonly string[];
}

/** Our messaging profile's event; for an inbound message, also sent to our number. */
function ours(body: unknown, profileId: string, ourNumber: string | undefined): boolean {
  const payload = (body as { data?: { payload?: Record<string, unknown> } } | undefined)?.data
    ?.payload;
  if (payload?.["messaging_profile_id"] !== profileId) return false;
  if (ourNumber === undefined) return true;
  const to = payload["to"];
  return (
    Array.isArray(to) &&
    to.some((r) => (r as { phone_number?: unknown } | null)?.phone_number === ourNumber)
  );
}

/** How long a photo copy may take before the sweep publishes the message without it. */
export const MEDIA_SWEEP_AFTER_MS = 2 * 60 * 1000;

interface ReceivedFields {
  fromE164: string;
  channel: Channel;
  type: InboundType;
  textRedacted: string;
  redactionKinds: string[];
  buttonId?: string | undefined;
  listRowId?: string | undefined;
}

/** Where a message came from: Telnyx's messaging profile or Blooio's iMessage line (D-162). */
type Source = "telnyx" | "blooio";

/** An event's idempotency key for one step of one message: the source and its own message id. */
function eventKey(source: Source, providerMessageId: string, step: string): string {
  return `${source}:${providerMessageId}:${step}`;
}

/** The `message.received` envelope; its key makes the media path and the sweep publish once. */
function receivedEvent(
  fields: ReceivedFields,
  mediaRefs: readonly string[],
  providerMessageId: string,
  correlationId: string,
  now: () => number,
  source: Source = "telnyx",
) {
  return buildEnvelope(
    messagingGatewayEvents["message.received"],
    {
      data: {
        fromE164: fields.fromE164,
        channel: fields.channel,
        type: fields.type,
        textRedacted: fields.textRedacted,
        redactions: fields.redactionKinds as never,
        ...(fields.buttonId === undefined ? {} : { buttonId: fields.buttonId }),
        ...(fields.listRowId === undefined ? {} : { listRowId: fields.listRowId }),
        mediaRefs: [...mediaRefs],
        providerMessageId,
      },
      correlationId,
      idempotencyKey: eventKey(source, providerMessageId, "received"),
      actor: { kind: "system", via: fields.channel },
    },
    now,
  );
}

const MAX_BODY_BYTES = 256 * 1024;
/** The contract's and the table's limits on the stored text and a reply id. */
const MAX_TEXT = 4096;
const MAX_REPLY_ID = 200;

/**
 * Reads the body up to the cap, whatever content-length says (it can be absent or wrong): stops
 * and cancels the stream at the first byte past it. `undefined`: too large.
 */
async function readCapped(request: Request): Promise<Uint8Array | undefined> {
  if (request.body === null) return new Uint8Array();
  const body = request.body as ReadableStream<Uint8Array>;
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    parts.push(value);
  }
  const raw = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    raw.set(part, at);
    at += part.byteLength;
  }
  return raw;
}

/** Cuts masked text to a limit, never inside a surrogate pair. Masking never leaves digits to cut. */
function fit(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * A failure that a redelivery would repeat: the database refused the data (SQLSTATE class 22 or
 * 23) or the event broke its contract. Dropped with a warning and a 200; anything else (an outage,
 * a serialization failure) answers 500 so Telnyx delivers again.
 */
function deterministic(error: unknown, sqlstate: string | undefined): boolean {
  if (sqlstate !== undefined) return /^2[23]/.test(sqlstate);
  return error instanceof Error && error.message.includes("breaks its contract");
}

/** The database's SQLSTATE, when the error carries one. */
function sqlstateOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

const VENDOR_TOKEN = /^\s*va:/i;

/**
 * shortcut: auth-security has no `checkSecretExposure` yet. "unavailable" means no comparison was
 * possible (§15): every PIN or code candidate is hidden, nothing is reset, no re-check is queued.
 */
const notBuiltCheck: ExposureCheck = (candidates) =>
  Promise.resolve(candidates.map(() => "unavailable" as const));

const ack = (correlationId: string) => json({ status: "ok" }, 200, correlationId);

function refused(error: AppError, correlationId: string): Response {
  const { status, body } = toErrorBody(error, correlationId);
  return json(body, status, correlationId);
}

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

/** HMAC-SHA256 of the number (§22: opt-outs are kept as a hash, so STOP outlives erasure). */
export async function phoneHash(key: string, phoneE164: string): Promise<string> {
  const encoder = new TextEncoder();
  const hmac = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", hmac, encoder.encode(phoneE164)));
}

export async function handleWebhook(
  deps: WebhookDeps,
  request: Request,
  correlationId: string,
): Promise<Response> {
  const { log } = deps;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) {
    return refused(new AppError("PAYLOAD_TOO_LARGE", 413, "Payload too large"), correlationId);
  }
  const raw = await readCapped(request);
  if (raw === undefined) {
    return refused(new AppError("PAYLOAD_TOO_LARGE", 413, "Payload too large"), correlationId);
  }
  if (!(await verifySignature(deps.publicKey, request.headers, raw, deps.now()))) {
    log.warn("webhook_signature_refused");
    return refused(new AppError("UNAUTHORIZED", 401, "Unauthorized"), correlationId);
  }

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    body = undefined;
  }
  const parsed = parseInbound(body);
  if (parsed.kind === "ignore") {
    // A signed event we cannot read is acked: Telnyx would only send the same bytes again.
    if (parsed.reason === "not_inbound" || parsed.reason === "no_status") {
      log.info("webhook_ignored", { reason: parsed.reason });
    } else log.warn("webhook_dropped", { reason: parsed.reason });
    return ack(correlationId);
  }
  if (!ours(body, deps.profileId, parsed.kind === "message" ? deps.media.ourNumber : undefined)) {
    // Signed by the shared account but for another product: theirs, not ours (no numbers logged).
    log.warn("foreign_profile");
    return ack(correlationId);
  }
  if (parsed.kind === "receipt") return handleReceipt(deps, parsed.receipt, correlationId);
  return takeMessage(deps, parsed.message, "telnyx", correlationId);
}

/** What taking a verified message needs; photos only from Telnyx (`media`). */
type TakeDeps = Pick<
  WebhookDeps,
  "store" | "now" | "log" | "optOutKey" | "check" | "defer" | "limiter" | "ownNumbers"
> & { media?: MediaDeps };

/**
 * A verified, parsed message from either webhook: the rate limit → mask in memory → one
 * transaction: store it (a redelivery stops here), the keyword, the events → ack (then the photo
 * copy). The same rules on every channel; only Telnyx's `autoresponse_type` and photos are
 * Telnyx's.
 */
async function takeMessage(
  deps: TakeDeps,
  message: InboundMessage,
  source: Source,
  correlationId: string,
): Promise<Response> {
  const { log } = deps;
  if (deps.ownNumbers.includes(message.fromE164)) {
    // Dovo's own text come back: answering it would be Dovo talking to itself, for ever.
    log.warn("own_number", { channel: message.channel });
    return ack(correlationId);
  }

  // A typed word, or an MMS photo's caption (L2): replies are taps, never keywords.
  const typed =
    message.type === "text" || message.type === "media" ? keywordOf(message.text) : undefined;
  const registered = autoresponseKind(message.autoresponse);
  const optOut = typed?.kind === "opt_out" || registered === "opt_out";
  // Opt-in: on SMS/MMS only Telnyx's START flag (its record is the one that blocks); on WhatsApp
  // and RCS a strict START / UNSTOP text (D-114). Anything else is an ordinary message.
  const optIn =
    !optOut &&
    (registered === "opt_in" ||
      (message.channel !== "sms" && message.type === "text" && isOptInWord(message.text)));

  // The rate limit (D-113), before masking (CLAUDE.md "Inbound pipeline"). Opt-out words, and an
  // opt-in from a number that is opted out, are never limited, so our record follows Telnyx's.
  const hash = await phoneHash(deps.optOutKey, message.fromE164);
  const exempt =
    optOut ||
    (optIn &&
      (await deps.store
        .tx((tx) => tx.optedOutAt(hash))
        .then((at) => at !== undefined)
        .catch(() => false)));
  if (!exempt && deps.limiter !== undefined) {
    let allowed = true;
    try {
      allowed = (await deps.limiter.limit({ key: `inbound|${hash}` })).success;
    } catch {
      log.warn("rate_limit_unavailable");
    }
    if (!allowed) {
      log.warn("rate_limited", { channel: message.channel });
      return ack(correlationId);
    }
  }

  const tagged = stripSourceTag(message.text);
  // shortcut: whether the sender has an open PIN link (§15 rule d) has no contract yet.
  const context = { openPinLink: false, choosingPin: false };
  const check = deps.check ?? notBuiltCheck;
  const masked = await maskSecrets(tagged.text, context, check);
  const text = fit(masked.text, MAX_TEXT);
  // Reply ids are words someone could type into a payload too (§23): masked the same way.
  const rawReplyId = message.buttonId ?? message.listRowId;
  const maskedReply =
    rawReplyId === undefined ? undefined : await maskSecrets(rawReplyId, context, check);
  const replyId = maskedReply === undefined ? undefined : fit(maskedReply.text, MAX_REPLY_ID);
  const redactions = [...new Set([...masked.redactions, ...(maskedReply?.redactions ?? [])])];
  const exposed = new Set([...masked.exposed, ...(maskedReply?.exposed ?? [])]);
  const row: InboundRow = {
    id: uuidv7(deps.now()),
    providerMessageId: message.providerMessageId,
    fromE164: message.fromE164,
    channel: message.channel,
    type: message.type,
    // A vendor's button token is live until auth-security checks it: never stored here (it
    // travels in the outbox row until published, CLAUDE.md "Built").
    buttonId:
      replyId === undefined ? undefined : VENDOR_TOKEN.test(replyId) ? "va:[REDACTED]" : replyId,
    textRedacted: text,
    redactionKinds: redactions,
    sourceTag: tagged.tag,
    mediaKeys: [],
    mediaPending: false,
    receivedAt: new Date(deps.now()),
  };

  const emit = <Type extends string, Data extends z.ZodType>(
    tx: Tx,
    def: EventDef<Type, Data>,
    data: z.input<Data>,
    step: string,
  ) =>
    tx.writeEvent(
      buildEnvelope(
        def,
        {
          data,
          correlationId,
          idempotencyKey: eventKey(source, message.providerMessageId, step),
          actor: { kind: "system", via: message.channel },
        },
        deps.now,
      ),
    );
  const events = messagingGatewayEvents;
  // The keyword of the kind that won (L3): a typed START with Telnyx's stop is a STOP.
  const keyword = optOut ? (typed?.kind === "opt_out" ? typed.keyword : "STOP") : "START";

  let outcome: string;
  try {
    outcome = await deps.store.tx(async (tx) => {
      // An opt-in word counts only from a number that is opted out; otherwise it is a message
      // (and a photo with it is copied like any other).
      const optingIn = optIn && (await tx.optedOutAt(hash)) !== undefined;
      const pending = message.media.length > 0 && !optOut && !optingIn;
      if (!(await tx.insertInbound({ ...row, mediaPending: pending }))) return "duplicate";
      if (optOut) {
        // Telnyx's reply is the one reply (D-111): no message.received, nothing sent by Dovo.
        if (!(await tx.optOut(hash, keyword, row.receivedAt))) return "already_opted_out";
        await emit(
          tx,
          events["messaging.opted_out"],
          { phoneE164: message.fromE164, keyword },
          "opted_out",
        );
        return "opted_out";
      }
      // The routing rule's record (CLAUDE.md "Routing rule"): every message but an opt-out word.
      await tx.touchContact(message.fromE164, message.channel, row.receivedAt);
      if (optingIn && (await tx.optIn(hash))) {
        await emit(
          tx,
          events["messaging.opted_in"],
          { phoneE164: message.fromE164, keyword },
          "opted_in",
        );
        return "opted_in";
      }
      if (!pending) {
        await tx.writeEvent(
          receivedEvent(
            {
              fromE164: message.fromE164,
              channel: message.channel,
              type: message.type,
              textRedacted: text,
              redactionKinds: redactions,
              buttonId: message.type === "button" ? replyId : undefined,
              listRowId: message.type === "list" ? replyId : undefined,
            },
            [],
            message.providerMessageId,
            correlationId,
            deps.now,
            source,
          ),
        );
      }
      for (const kind of exposed) {
        await emit(
          tx,
          events["security.secret_exposed"],
          { phoneE164: message.fromE164, kind },
          `exposed_${kind}`,
        );
      }
      return pending ? "media_pending" : "received";
    });
  } catch (error) {
    const sqlstate = sqlstateOf(error);
    if (deterministic(error, sqlstate)) {
      log.warn("webhook_dropped", { reason: "refused_data", sqlstate });
      return ack(correlationId);
    }
    log.error("webhook_store_failed", {
      errorType: error instanceof Error ? error.name : "unknown",
      sqlstate,
    });
    return refused(new AppError("UNAVAILABLE", 500, "Try again"), correlationId);
  }
  log.info("webhook_received", {
    outcome,
    channel: message.channel,
    type: message.type,
    redactions: redactions.length,
  });
  const media = deps.media;
  const later =
    outcome === "media_pending" && media !== undefined
      ? copyMedia({ ...deps, media }, message.media, message.providerMessageId, correlationId)
      : undefined;
  if (later !== undefined) {
    if (deps.defer === undefined) await later;
    else deps.defer(later);
  }
  return ack(correlationId);
}

/** After the ack: copies the photos, then writes message.received with their keys (once). */
async function copyMedia(
  deps: Pick<WebhookDeps, "store" | "now" | "log" | "media">,
  items: readonly MediaItem[],
  providerMessageId: string,
  correlationId: string,
): Promise<void> {
  try {
    const keys = await storeMedia(items, providerMessageId, deps.media);
    await deps.store.tx(async (tx) => {
      const done = await tx.finishMedia(providerMessageId, keys);
      if (done === undefined) return;
      await tx.writeEvent(receivedEvent(done, keys, providerMessageId, correlationId, deps.now));
    });
  } catch (error) {
    // The sweep publishes it without photos.
    deps.log.warn("media_copy_failed", { errorType: (error as Error).name });
  }
}

/**
 * The sweep (every minute): a message whose photo copy never finished (the Worker stopped) is
 * published without photos, so the person's words still reach the agent. Returns how many.
 * One row at a time, each in its own transaction: a row that fails never stops the others. A
 * failure the next run would repeat (`deterministic`) ends that row without an event (error,
 * `media_sweep_given_up`), so it is not tried every minute for ever and erasure can delete it; any
 * other failure leaves it for the next minute.
 */
export async function sweepMedia(
  deps: Pick<WebhookDeps, "store" | "now" | "log">,
): Promise<number> {
  const correlationId = uuidv7(deps.now());
  const ids = await deps.store.tx((tx) =>
    tx.staleMedia(new Date(deps.now() - MEDIA_SWEEP_AFTER_MS), 50),
  );
  let published = 0;
  let failed = 0;
  let givenUp = 0;
  for (const id of ids) {
    try {
      const done = await deps.store.tx(async (tx) => {
        const row = await tx.finishMedia(id, []);
        if (row !== undefined)
          await tx.writeEvent(receivedEvent(row, [], id, correlationId, deps.now));
        return row !== undefined;
      });
      if (done) published += 1;
    } catch (error) {
      const settled =
        deterministic(error, sqlstateOf(error)) &&
        (await deps.store
          .tx((tx) => tx.finishMedia(id, []))
          .then(() => true)
          .catch(() => false));
      if (settled) givenUp += 1;
      else failed += 1;
    }
  }
  if (published > 0) deps.log.warn("media_swept", { count: published });
  if (givenUp > 0) deps.log.error("media_sweep_given_up", { count: givenUp });
  if (failed > 0) deps.log.error("media_sweep_failed", { count: failed });
  return published;
}

/**
 * A receipt of one of our sends (`message.sent`, `message.finalized`): records the channel that
 * carried it and moves its status forward only, so a redelivered receipt changes nothing and
 * publishes nothing. `message.delivered` on delivery, `message.failed` on a final failure (its
 * code only; a 40300 here is never an opt-out). `delivery_unconfirmed` publishes nothing and is
 * not final: a later delivered or failed receipt still moves it and publishes once. A receipt for a message we hold no Telnyx id for (not
 * ours, or arriving before our record of the send) is acked and dropped.
 */
async function handleReceipt(
  deps: Pick<WebhookDeps, "store" | "now" | "log">,
  receipt: ReceiptEvent,
  correlationId: string,
  source: Source = "telnyx",
): Promise<Response> {
  const { log } = deps;
  const at = new Date(deps.now());
  // A receipt's 40300 is a delivery failure, never an opt-out: only Telnyx's synchronous STOP
  // refusal records one (src/outbound.ts), since its docs also use 40300 for other failures.
  const error =
    receipt.status !== "failed" ? undefined : `${source}_${receipt.errorCode ?? "failed"}`;
  let outcome: string;
  try {
    outcome = await deps.store.tx(async (tx) => {
      const moved = await tx.receipt(
        receipt.providerMessageId,
        receipt.status,
        receipt.channel,
        error,
        at,
      );
      if (moved === undefined) return "unchanged";
      const channel = receipt.channel ?? moved.channel;
      if (receipt.status === "delivered" && channel !== undefined) {
        await tx.writeEvent(
          buildEnvelope(
            messagingGatewayEvents["message.delivered"],
            {
              data: { messageId: moved.id, channel },
              correlationId,
              idempotencyKey: `${moved.id}:delivered`,
              actor: { kind: "system" },
            },
            deps.now,
          ),
        );
      }
      if (receipt.status === "failed") {
        await tx.writeEvent(
          buildEnvelope(
            messagingGatewayEvents["message.failed"],
            {
              data: { messageId: moved.id, error: error ?? "failed" },
              correlationId,
              idempotencyKey: `${moved.id}:failed`,
              actor: { kind: "system" },
            },
            deps.now,
          ),
        );
      }
      return receipt.status;
    });
  } catch (error_) {
    const sqlstate = sqlstateOf(error_);
    if (deterministic(error_, sqlstate)) {
      log.warn("receipt_dropped", { reason: "refused_data", sqlstate });
      return ack(correlationId);
    }
    log.error("receipt_store_failed", { sqlstate });
    return refused(new AppError("UNAVAILABLE", 500, "Try again"), correlationId);
  }
  log.info("receipt", { outcome, channel: receipt.channel, code: receipt.errorCode });
  return ack(correlationId);
}

export interface BlooioWebhookDeps extends Omit<TakeDeps, "media"> {
  /** IMESSAGE_ENABLED (D-162). Off: a signed event is acked and nothing is taken. */
  enabled: boolean;
  /** BLOOIO_WEBHOOK_SECRET as a key; without it the route does not exist (404). */
  key: CryptoKey | undefined;
  /** BLOOIO_CHANNEL_ID: the only line whose events are taken. */
  channelId: string | undefined;
}

/**
 * The Blooio iMessage line's webhook (D-162; docs/SECURITY.md, the webhook rule): the body capped,
 * the signature checked on the raw bytes before any parse (401 otherwise), then, only with the flag
 * on, the event read: an iMessage from an E.164 sender on our line goes through `takeMessage` like
 * any text; everything else is acked with a reason and never answered. Blooio retries anything but
 * a 2xx, so a database failure answers 500 and the redelivery is deduped by its message id.
 */
export async function handleBlooioWebhook(
  deps: BlooioWebhookDeps,
  request: Request,
  correlationId: string,
): Promise<Response> {
  const { log } = deps;
  if (deps.key === undefined) {
    return refused(new AppError("NOT_FOUND", 404, "Not found"), correlationId);
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) {
    return refused(new AppError("PAYLOAD_TOO_LARGE", 413, "Payload too large"), correlationId);
  }
  const raw = await readCapped(request);
  if (raw === undefined) {
    return refused(new AppError("PAYLOAD_TOO_LARGE", 413, "Payload too large"), correlationId);
  }
  const signature = await verifyBlooioSignature(deps.key, request.headers, raw, deps.now());
  if (signature !== "ok") {
    log.warn("blooio_signature_refused", { reason: signature });
    return refused(new AppError("UNAUTHORIZED", 401, "Unauthorized"), correlationId);
  }
  if (!deps.enabled || deps.channelId === undefined) {
    log.info("blooio_ignored", { reason: "flag_off" });
    return ack(correlationId);
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    body = undefined;
  }
  const parsed = parseBlooioEvent(body, deps.channelId);
  if (parsed.kind === "receipt") {
    if (parsed.fellBackToSms) log.info("imessage_fell_back_to_sms");
    return handleReceipt(deps, parsed.receipt, correlationId, "blooio");
  }
  if (parsed.kind === "ignore") {
    // A shape or version that no longer reads would drop every customer message: a warning.
    if (DRIFT_REASONS.has(parsed.reason)) log.warn("blooio_ignored", { reason: parsed.reason });
    else log.info("blooio_ignored", { reason: parsed.reason });
    return ack(correlationId);
  }
  return takeMessage(deps, parsed.message, "blooio", correlationId);
}
