import { messagingGatewayEvents, money } from "@heydovo/contracts";
import { buildEnvelope, parseEvent, stepKey } from "@heydovo/sdk";
import type { z } from "zod";

import type { LineSender } from "./blooio-send";
import type { WhatsAppTemplates } from "./config";
import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import { DAY_MS, dailyLimit } from "./limits";
import { maskOutbound } from "./mask-outbound";
import type { Channel, Contact, SendResult, Store, Tx } from "./store";
import type { Outgoing, Sender, SendOutcome, WhatsAppTemplate } from "./telnyx-send";
import { phoneHash } from "./webhook";

/**
 * The `message.send` consumer (CLAUDE.md "Outbound", "Routing rule"): one send per idempotency
 * key → the opt-out rule → the routing rule → Telnyx → the record → `message.failed` at once, or
 * `message.delivered` / `message.failed` later from Telnyx's receipts (src/webhook.ts).
 * - **One send per key.** The key is claimed in a transaction before the provider call, under a
 *   random token; the row keeps the id of the event that first claimed it, and every later step
 *   uses that id and token. A redelivery of a finished send is acked; one whose try still holds
 *   it is retried later. A try that has held its claim over a minute (it died, or its record
 *   failed after Telnyx took the text) is ended `unknown` (`send_unknown`) by the next delivery,
 *   never sent again; only a released try (Telnyx did not take it) is retried. A database
 *   refusal of the message itself fails it `invalid_message`. No answer from Telnyx (or a 5xx
 *   but 503) is ambiguous: recorded `unknown`, failed `send_unknown`, never resent (Telnyx
 *   documents no idempotency key for sends). Sends the queue gave up on are ended by the sweep
 *   (`reapSends`) with `message.failed`, never left silent; a send with no final receipt after
 *   24 h is marked `unconfirmed` and logged (`receipt_missing`), publishing nothing.
 * - **Our own numbers.** A message to one of them is refused once (`invalid_message`), whatever its
 *   priority: Dovo must never text itself.
 * - **The daily stop.** One number gets at most 200 answers in 24 hours, on every channel
 *   together, and at most 200 updates about an event (src/limits.ts `dailyLimit`): the next is
 *   recorded `failed` (`rate_limited`), never sent and never retried. Codes, alerts and an answer
 *   with a secure link are never stopped. Sends handled at the same moment each count before the other is recorded, so it can
 *   be passed by the few in flight.
 * - **Opt-outs.** A `low` (non-essential) message is never sent to a number that opted out (the
 *   contract's rule), whatever the number wrote since. Anything else goes to Telnyx, which refuses
 *   a number that sent STOP with 40300 (D-111: nothing can be sent after an opt-out); only that
 *   synchronous refusal, titled STOP, records the opt-out here, publishes `messaging.opted_out`
 *   and fails the message `opted_out`.
 * - **Routing.** The channel asked for, else the channel the number last wrote from (SMS: plain
 *   SMS; RCS or no record: RCS with SMS fallback, SMS until the RCS agent is approved). WhatsApp only inside the 24-hour
 *   window (now before `whatsapp_window_expires_at`; exactly 24 h is closed), else an approved
 *   template, else RCS/SMS; a WhatsApp refusal for the window or the template (40008, 40335)
 *   falls back to RCS/SMS the same way. A number that never wrote on WhatsApp gets no template
 *   (we do not know it uses WhatsApp).
 * - **The iMessage line** (D-162 reading 3, with `line` set: IMESSAGE_ENABLED on): only for a
 *   number whose last message came from the line (asking for `imessage` for any other number
 *   routes as if no channel were named). Nothing goes on the line to a number opted out on our
 *   record, whatever the priority (Blooio may not know our opt-outs), and Blooio's own opt-out
 *   refusal is a STOP: recorded, never sent by Telnyx instead. Vendor messages (`vendor.*`
 *   templates) never go on the line (D-162 item 3). Blooio not answering is
 *   retried once on the line (its idempotency key makes that safe); any other refusal, or no answer
 *   twice, falls back to Telnyx's RCS with SMS fallback. No answer twice may mean Blooio took it
 *   after all, so the person can then get the message twice: a duplicate rather than a loss.
 * - **Storage.** Only the masked copy (src/mask-outbound.ts). Logs hold outcomes, channels and
 *   error codes only.
 */

const SEND = messagingGatewayEvents["message.send"];
type SendData = z.output<typeof SEND.data>;

/** Deliveries of one message before it is failed `provider_unavailable` (wrangler.jsonc max_retries + 1). */
export const MAX_ATTEMPTS = 5;
/** A send still `sending` this long after its last claim is ended by the sweep. */
export const REAP_AFTER_MS = 15 * 60 * 1000;
/** A try holding its claim longer than this is taken to have died (it may have reached Telnyx). */
const HELD_MS = 60 * 1000;
/**
 * A send `sent` this long with no final receipt is marked `unconfirmed` (logged, nothing
 * published). Telnyx's docs give no bound for `message.finalized`; 24 h is our choice.
 */
export const RECEIPT_MISSING_AFTER_MS = 24 * 60 * 60 * 1000;
const WINDOW_OR_TEMPLATE = new Set(["40008", "40335"]);
/**
 * Deliveries tried on the iMessage line before falling back to Telnyx when Blooio does not answer:
 * one retry (about 40 s), since PIN and payment links should not wait minutes.
 */
const LINE_TRIES = 2;
const OPTED_OUT = "40300";
/** The keyword recorded when Blooio itself refuses a number that opted out (D-162 reading 4). */
const LINE_OPTED_OUT = "blooio_opted_out";
const MAX_TEXT = 4096;

export interface SendDeps {
  store: Store;
  now: () => number;
  log: Logger;
  optOutKey: string;
  sender: Sender;
  templates: WhatsAppTemplates;
  /** Dovo's own numbers (src/config.ts `ownNumbers`): nothing is sent to one. */
  ownNumbers: readonly string[];
  /** The Blooio iMessage line (src/blooio-send.ts), only while IMESSAGE_ENABLED is on (D-162). */
  line?: LineSender;
}

export type Step =
  | { kind: "whatsapp" }
  | { kind: "template"; template: WhatsAppTemplate }
  | { kind: "text" }
  | { kind: "sms" }
  | { kind: "imessage" };

/** The routing rule, as a list of tries in order (pure; tested on its own). */
export function route(
  data: Pick<SendData, "channel" | "templateKey" | "templateVars" | "locale">,
  contact: Contact | undefined,
  now: number,
  templates: WhatsAppTemplates,
  lineOn = false,
): { requested: Channel; steps: Step[] } {
  const last = contact?.lastInboundChannel;
  // The line only for a number whose last message came from it (D-162 reading 3).
  const channel =
    data.channel === "imessage" && last !== "imessage" ? last : (data.channel ?? last);
  const vendor = data.templateKey?.startsWith("vendor.") === true;
  if (channel === "imessage" && lineOn && !vendor) {
    return { requested: "imessage", steps: [{ kind: "imessage" }, { kind: "text" }] };
  }
  if (channel === "sms") return { requested: "sms", steps: [{ kind: "sms" }] };
  if (channel !== "whatsapp") return { requested: "rcs", steps: [{ kind: "text" }] };
  const expires = contact?.whatsappWindowExpiresAt?.getTime();
  if (expires !== undefined && now < expires) {
    return { requested: "whatsapp", steps: [{ kind: "whatsapp" }, { kind: "text" }] };
  }
  const template = contact === undefined ? undefined : templateFor(data, templates);
  return {
    requested: "whatsapp",
    steps:
      template === undefined
        ? [{ kind: "text" }]
        : [{ kind: "template", template }, { kind: "text" }],
  };
}

/** The approved template for this key and language, with every variable it needs; else none. */
function templateFor(
  data: Pick<SendData, "templateKey" | "templateVars" | "locale">,
  templates: WhatsAppTemplates,
): WhatsAppTemplate | undefined {
  if (data.templateKey === undefined || !Object.hasOwn(templates, data.templateKey))
    return undefined;
  const language = data.locale ?? "en";
  const ref = templates[data.templateKey]?.[language];
  if (ref === undefined) return undefined;
  const vars = data.templateVars ?? {};
  const params: string[] = [];
  for (const name of ref.vars) {
    if (!Object.hasOwn(vars, name)) return undefined;
    const value = vars[name];
    params.push(typeof value === "number" ? money(value, language) : String(value));
  }
  return { name: ref.name, language, params };
}

function fit(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * Handles one delivery of a queue message. "retry": leave it for a later delivery (an invalid
 * message ends in the dead-letter queue that way); "ack": done.
 */
export async function handleSend(
  deps: SendDeps,
  body: unknown,
  attempts: number,
): Promise<"ack" | "retry"> {
  const { log } = deps;
  const parsed = parseEvent(SEND, body);
  if (!parsed.ok) {
    log.error("send_invalid", { fields: parsed.fields });
    return "retry";
  }
  const event = parsed.event;
  const data = event.data;
  if (data.toE164 === undefined) {
    // shortcut: BSUID senders are not built (slice 1), so no BSUID can be sent to yet.
    log.warn("send_dropped", { reason: "bsuid_not_supported" });
    return "ack";
  }
  const to = data.toE164;
  if ((data.mediaRefs?.length ?? 0) > 0) {
    // shortcut: outbound media needs a URL Telnyx can fetch; R2 is private. The text goes alone.
    log.warn("send_media_not_sent");
  }
  const at = new Date(deps.now());
  const row = {
    id: event.id,
    idempotencyKey: event.idempotencyKey,
    toE164: to,
    priority: data.priority,
    textRedacted: fit(maskOutbound(data.text), MAX_TEXT),
    createdAt: at,
  };
  const token = crypto.randomUUID();
  const hash = await phoneHash(deps.optOutKey, to);
  const failed = (tx: Tx, id: string, error: string) =>
    tx.writeEvent(failedEvent(id, error, event.correlationId, deps.now));

  let start: Awaited<ReturnType<typeof claim>>;
  const claim = () =>
    deps.store.tx(async (tx) => {
      const id = await tx.claimSend(row, at, token);
      if (id === undefined) {
        if ((await tx.sendStatus(row.idempotencyKey)) !== "sending") return "done";
        // A try that has held it over a minute may have reached Telnyx: ended, never resent.
        const abandoned = await tx.abandonSend(
          row.idempotencyKey,
          new Date(at.getTime() - HELD_MS),
        );
        if (abandoned === undefined) return "in_flight";
        await failed(tx, abandoned, "send_unknown");
        return "abandoned";
      }
      // Refused here: recorded once with its reason, never sent and never retried.
      const refuse = async (
        reason: "opted_out" | "own_number" | "daily_limit",
        error: string,
        status: "refused" | "failed" = "refused",
      ) => {
        if (await tx.finishSend(id, token, { status, error, at })) await failed(tx, id, error);
        return { refused: reason };
      };
      if (deps.ownNumbers.includes(to)) return refuse("own_number", "invalid_message");
      if (data.priority === "low" && (await tx.optedOutAt(hash)) !== undefined) {
        return refuse("opted_out", "opted_out");
      }
      const daily = dailyLimit(event.idempotencyKey, data);
      const dayAgo = new Date(at.getTime() - DAY_MS);
      if (daily !== undefined && (await tx.countDay(to, dayAgo, daily.updates)) > daily.limit) {
        return refuse("daily_limit", "rate_limited", "failed");
      }
      const routed = route(
        data,
        await tx.contact(to),
        at.getTime(),
        deps.templates,
        deps.line !== undefined,
      );
      // Blooio does not know our opt-outs: nothing on the line to an opted-out number (D-162).
      if (routed.requested === "imessage" && (await tx.optedOutAt(hash)) !== undefined) {
        return refuse("opted_out", "opted_out");
      }
      return { id, ...routed };
    });
  try {
    start = await claim();
  } catch (error) {
    // The database refusing the message itself (SQLSTATE class 22 or 23, e.g. a NUL in the text)
    // would refuse every redelivery too: failed `invalid_message` now, not a silent dead letter.
    const { code, constraint } = (error ?? {}) as { code?: unknown; constraint?: unknown };
    if (code === "23505" && constraint === "outbound_messages_pkey") {
      // This event's id is already a row (under another key): a duplicate, not a bad message.
      log.warn("send_duplicate_id");
      return "ack";
    }
    if (typeof code !== "string" || !/^2[23][0-9A-Z]{3}$/.test(code)) throw error;
    // A final row for the key when it can be stored, so a redelivery publishes nothing more.
    const terminal = { ...row, textRedacted: "" };
    const final = (tx: Tx) =>
      tx.finishSend(event.id, token, { status: "failed", error: "invalid_message", at });
    await deps.store
      .tx(async (tx) => {
        if ((await tx.claimSend(terminal, at, token)) !== event.id || !(await final(tx))) return;
        await failed(tx, event.id, "invalid_message");
      })
      .catch(() => deps.store.tx((tx) => failed(tx, event.id, "invalid_message")));
    log.warn("send_refused_data", { sqlstate: code });
    return "ack";
  }
  if (start === "done" || start === "abandoned") return "ack";
  if (start === "in_flight") return "retry";
  if ("refused" in start) {
    if (start.refused === "opted_out") log.info("send_refused", { reason: start.refused });
    else log.warn("send_refused", { reason: start.refused });
    return "ack";
  }
  const id = start.id;

  const message: Outgoing = {
    to,
    text: data.text,
    buttons: data.buttons,
    linkButton: data.linkButton,
    list: data.list,
    locationRequest: data.locationRequest,
  };
  let outcome: SendOutcome = { ok: false, code: "no_route", transient: false };
  for (const step of start.steps) {
    if (step.kind === "imessage") {
      const line = deps.line;
      outcome =
        line === undefined
          ? { ok: false, code: "line_off", transient: false }
          : await line.imessage(message, id);
      // Blooio not answering: try the line once more later. Its own opt-out refusal: no fallback.
      if (outcome.ok || outcome.stop === true || (outcome.transient && attempts < LINE_TRIES)) {
        break;
      }
      log.info("send_fallback", { from: step.kind, code: outcome.code });
      continue;
    }
    outcome =
      step.kind === "whatsapp"
        ? await deps.sender.whatsapp(message, id)
        : step.kind === "template"
          ? await deps.sender.whatsappTemplate(to, step.template, id)
          : step.kind === "sms"
            ? await deps.sender.sms(message)
            : await deps.sender.rcs(message);
    const last = step.kind === "text" || step.kind === "sms";
    if (outcome.ok || last || !WINDOW_OR_TEMPLATE.has(outcome.code)) break;
    log.info("send_fallback", { from: step.kind, code: outcome.code });
  }

  const done = new Date(deps.now());
  if (!outcome.ok && outcome.transient && attempts < MAX_ATTEMPTS) {
    await deps.store.tx((tx) => tx.releaseSend(id, token));
    log.warn("send_retry", { code: outcome.code, attempts });
    return "retry";
  }
  const result: SendResult = outcome.ok
    ? {
        status: "sent",
        channelRequested: start.requested,
        channelDelivered: outcome.channel,
        providerMessageId: outcome.providerMessageId,
        at: done,
      }
    : {
        status: outcome.ambiguous === true ? "unknown" : "failed",
        channelRequested: start.requested,
        error:
          outcome.stop === true
            ? "opted_out"
            : outcome.ambiguous === true
              ? "send_unknown"
              : outcome.transient
                ? "provider_unavailable"
                : `telnyx_${outcome.code}`,
        at: done,
      };
  const recorded = await deps.store.tx(async (tx) => {
    const owned = await tx.finishSend(id, token, result);
    // What Telnyx told us holds even when the claim was lost (the row was abandoned meanwhile):
    // its id, so receipts match, and a STOP refusal (idempotent).
    if (!owned && outcome.ok && outcome.providerMessageId !== undefined) {
      await tx.setProviderId(id, outcome.providerMessageId);
    }
    if (!outcome.ok && outcome.stop === true) {
      await recordStop(tx, {
        hash,
        to,
        id,
        correlationId: event.correlationId,
        now: deps.now,
        keyword: outcome.code === "recipient_opted_out" ? LINE_OPTED_OUT : OPTED_OUT,
      });
    }
    if (!owned) return false;
    if (!outcome.ok) await failed(tx, id, result.error ?? "failed");
    return true;
  });
  if (!recorded) log.warn("send_claim_lost");
  else if (outcome.ok) {
    log.info("send_sent", { channel: outcome.channel, requested: start.requested });
  } else log.warn("send_failed", { error: result.error });
  return "ack";
}

/**
 * Telnyx's synchronous STOP refusal of send `id` (40300, titled STOP): records the opt-out and, the
 * first time, publishes `messaging.opted_out`, as an opt-out word would (src/webhook.ts).
 */
export async function recordStop(
  tx: Tx,
  stop: {
    hash: string;
    to: string;
    id: string;
    correlationId: string;
    now: () => number;
    keyword?: string;
  },
): Promise<void> {
  const keyword = stop.keyword ?? OPTED_OUT;
  if (!(await tx.optOut(stop.hash, keyword, new Date(stop.now())))) return;
  await tx.writeEvent(
    buildEnvelope(
      messagingGatewayEvents["messaging.opted_out"],
      {
        data: { phoneE164: stop.to, keyword },
        correlationId: stop.correlationId,
        idempotencyKey: stepKey(stop.id, "opted_out"),
        actor: { kind: "system" },
      },
      stop.now,
    ),
  );
}

function failedEvent(id: string, error: string, correlationId: string, now: () => number) {
  return buildEnvelope(
    messagingGatewayEvents["message.failed"],
    {
      data: { messageId: id, error },
      correlationId,
      idempotencyKey: stepKey(id, "failed"),
      actor: { kind: "system" },
    },
    now,
  );
}

/**
 * The sweep (every minute): ends each send left `sending` for REAP_AFTER_MS since its last
 * claim, so a message the queue gave up on (its last try, the dead-letter queue) or whose try
 * died is failed with `message.failed`, never left silent. Returns how many it ended.
 */
export async function reapSends(deps: Pick<SendDeps, "store" | "now" | "log">): Promise<number> {
  const correlationId = uuidv7(deps.now());
  const missing = await deps.store.tx((tx) =>
    tx.unconfirmSends(new Date(deps.now() - RECEIPT_MISSING_AFTER_MS)),
  );
  if (missing > 0) deps.log.warn("receipt_missing", { count: missing });
  const reaped = await deps.store.tx(async (tx) => {
    const rows = await tx.reapSends(new Date(deps.now() - REAP_AFTER_MS));
    for (const row of rows) {
      await tx.writeEvent(failedEvent(row.id, row.error, correlationId, deps.now));
    }
    return rows;
  });
  if (reaped.length > 0) deps.log.warn("send_reaped", { count: reaped.length });
  return reaped.length;
}
