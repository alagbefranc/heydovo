import { messagingGatewayEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { buildEnvelope, maskSecrets } from "@heydovo/sdk";
import type { ExposureCheck } from "@heydovo/sdk";
import type { z } from "zod";

import { autoresponseKind, keywordOf } from "./keywords";
import { AppError, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import { stripSourceTag } from "./source-tag";
import type { InboundRow, Store, Tx } from "./store";
import { parseInbound } from "./telnyx";
import { verifySignature } from "./verify";

/**
 * The messaging profile's webhook (CLAUDE.md "Inbound pipeline", docs/ALGORITHMS.md §15):
 * verify the signature on the raw bytes → read the event (our own receipts dropped) → mask in
 * memory → in one transaction: store the masked message (a redelivery stops here), handle the
 * keyword, write the events to the outbox → ack. Telnyx retries anything but a 2xx, so a database
 * failure answers 500 and the redelivery is deduped. The raw body and the person's words never
 * reach a log, an error or the outbox; only the masked text does.
 */

export interface WebhookDeps {
  store: Store;
  now: () => number;
  log: Logger;
  publicKey: CryptoKey;
  /** The opt-outs' keyed-hash key (OPT_OUT_HASH_KEY). */
  optOutKey: string;
  /** auth-security's `checkSecretExposure` (§15). Until it is built: every candidate unavailable. */
  check?: ExposureCheck;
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
    if (parsed.reason === "not_inbound") log.info("webhook_ignored", { reason: parsed.reason });
    else log.warn("webhook_dropped", { reason: parsed.reason });
    return ack(correlationId);
  }
  const message = parsed.message;

  // A typed word, or an MMS photo's caption (L2): replies are taps, never keywords.
  const typed =
    message.type === "text" || message.type === "media" ? keywordOf(message.text) : undefined;
  const registered = autoresponseKind(message.autoresponse);
  const optOut = typed?.kind === "opt_out" || registered === "opt_out";
  const optIn = !optOut && (typed?.kind === "opt_in" || registered === "opt_in");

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
  const hash = optOut || optIn ? await phoneHash(deps.optOutKey, message.fromE164) : undefined;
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
          idempotencyKey: `telnyx:${message.providerMessageId}:${step}`,
          actor: { kind: "system", via: message.channel },
        },
        deps.now,
      ),
    );
  const events = messagingGatewayEvents;
  // The keyword of the kind that won (L3): a typed START with Telnyx's stop is a STOP.
  const keyword = optOut
    ? typed?.kind === "opt_out"
      ? typed.keyword
      : "STOP"
    : typed?.kind === "opt_in"
      ? typed.keyword
      : "START";

  let outcome: string;
  try {
    outcome = await deps.store.tx(async (tx) => {
      if (!(await tx.insertInbound(row))) return "duplicate";
      if (optOut && hash !== undefined) {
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
      if (optIn && hash !== undefined && (await tx.optIn(hash))) {
        await emit(
          tx,
          events["messaging.opted_in"],
          { phoneE164: message.fromE164, keyword },
          "opted_in",
        );
        return "opted_in";
      }
      await emit(
        tx,
        events["message.received"],
        {
          fromE164: message.fromE164,
          channel: message.channel,
          type: message.type,
          textRedacted: text,
          redactions,
          ...(replyId !== undefined && message.type === "button" ? { buttonId: replyId } : {}),
          ...(replyId !== undefined && message.type === "list" ? { listRowId: replyId } : {}),
          mediaRefs: [],
          providerMessageId: message.providerMessageId,
        },
        "received",
      );
      for (const kind of exposed) {
        await emit(
          tx,
          events["security.secret_exposed"],
          { phoneE164: message.fromE164, kind },
          `exposed_${kind}`,
        );
      }
      return "received";
    });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const sqlstate = typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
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
  return ack(correlationId);
}
