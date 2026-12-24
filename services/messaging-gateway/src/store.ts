import type { Envelope } from "@heydovo/contracts";

/**
 * What the webhook and the send consumer need from the database, one transaction at a time
 * (src/db.ts is the Postgres implementation; test/helpers.ts the in-memory one). Every write runs
 * as actor kind `system`: neither acts for a known person (docs/RLS_POLICIES.md).
 */

/** `imessage`: the Blooio iMessage line (D-162). */
export type Channel = "sms" | "rcs" | "whatsapp" | "imessage";
export type DeliveredChannel = "rcs" | "sms" | "mms" | "whatsapp" | "imessage";
export type InboundType = "text" | "button" | "list" | "media";
export type Priority = "high" | "normal" | "low";
export type OutboundStatus =
  "sending" | "sent" | "delivered" | "failed" | "unconfirmed" | "refused" | "unknown";

/** One inbound message, as stored: masked text only, never the raw body or a provider URL. */
export interface InboundRow {
  id: string;
  /** Telnyx's message id (`data.payload.id`): the same on every redelivery. */
  providerMessageId: string;
  fromE164: string;
  channel: Channel;
  type: InboundType;
  /** A button or list-row id; a vendor's live `va:` token is stored as `va:[REDACTED]`. */
  buttonId?: string | undefined;
  textRedacted: string;
  redactionKinds: string[];
  /** A valid `(ref <tag>)` from a start message, for attribution. */
  sourceTag?: string | undefined;
  /** Private R2 keys of the message's photos (never a provider URL). */
  mediaKeys: string[];
  /** Its photos are being copied after the ack; message.received waits for them. */
  mediaPending: boolean;
  receivedAt: Date;
}

/** A stored message whose photos are done: what message.received is built from. */
export interface MediaDone {
  fromE164: string;
  channel: Channel;
  type: InboundType;
  textRedacted: string;
  redactionKinds: string[];
}

/** Where a number last wrote from, for the routing rule. */
export interface Contact {
  lastInboundChannel: Channel;
  lastInboundAt: Date;
  whatsappWindowExpiresAt?: Date | undefined;
}

/** A message.send being handled; `id` is the send event's id (message.delivered's messageId). */
export interface OutboundRow {
  id: string;
  idempotencyKey: string;
  toE164: string;
  priority: Priority;
  /** pickup codes, one-time codes and link paths masked (src/mask-outbound.ts). */
  textRedacted: string;
  createdAt: Date;
}

export interface SendResult {
  status: OutboundStatus;
  channelRequested?: Channel | undefined;
  channelDelivered?: DeliveredChannel | undefined;
  providerMessageId?: string | undefined;
  error?: string | undefined;
  at: Date;
}

/** A receipt that moved a message forward (status webhooks). */
export interface Receipt {
  id: string;
  toE164: string;
  /** The channel that carried it, as now recorded. */
  channel?: DeliveredChannel | undefined;
}

export interface SendCounts {
  /** Every text that went out (or was tried), to everyone. */
  total: number;
  /** The most of them to one number. */
  most: number;
  /** Answers the daily stop did not send (src/outbound.ts, `rate_limited`). */
  stopped: number;
}

export interface Tx {
  /** False when this provider message id is already stored (a redelivery): nothing is written. */
  insertInbound(row: InboundRow): Promise<boolean>;
  /** True only when the number was not opted out before. */
  optOut(phoneHash: string, keyword: string, at: Date): Promise<boolean>;
  /** True only when the number was opted out (its record is removed). */
  optIn(phoneHash: string): Promise<boolean>;
  /** When the number opted out, if it did. */
  optedOutAt(phoneHash: string): Promise<Date | undefined>;
  /** Records the channel a number wrote from (never moves back in time). */
  touchContact(phoneE164: string, channel: Channel, at: Date): Promise<void>;
  contact(phoneE164: string): Promise<Contact | undefined>;
  /** Records the photo keys of a pending message once; undefined if it was not pending. */
  finishMedia(providerMessageId: string, keys: readonly string[]): Promise<MediaDone | undefined>;
  /** Provider ids of messages whose photos have been pending since before `before`. */
  staleMedia(before: Date, limit: number): Promise<string[]>;
  /**
   * Takes the send of this idempotency key under `token`: the stored row's id for a new key, or
   * one whose earlier try was released (Telnyx did not take it); the row keeps the id of the event
   * that first claimed it. Undefined: done, or a try holds it.
   */
  claimSend(row: OutboundRow, at: Date, token: string): Promise<string | undefined>;
  /**
   * Ends a send whose try has held it since before `before` (it may have reached Telnyx): status
   * `unknown`, error `send_unknown`; never sent again. Its id, or undefined.
   */
  abandonSend(idempotencyKey: string, before: Date): Promise<string | undefined>;
  /** Marks sends `sent` since before `before` with no final receipt `unconfirmed`; how many. */
  unconfirmSends(before: Date): Promise<number>;
  /** The status of a key's send, if any. */
  sendStatus(idempotencyKey: string): Promise<OutboundStatus | undefined>;
  /** Records a send's outcome if `token` still holds the claim (true); the claim ends. */
  finishSend(id: string, token: string, result: SendResult): Promise<boolean>;
  /** Stores Telnyx's id on a send that has none (a try that lost its claim), so receipts match. */
  setProviderId(id: string, providerMessageId: string): Promise<void>;
  /**
   * Answers to this number since `since`, on every channel, this transaction's own included, or
   * with `updates` the texts about an event (src/limits.ts `dailyLimit`): not `high` priority, not
   * one we refused or stopped.
   */
  countDay(phoneE164: string, since: Date, updates: boolean): Promise<number>;
  /** Texts created since `since`, whatever their kind (src/watch.ts). */
  sendCounts(since: Date): Promise<SendCounts>;
  /** Lets the next try take the send at once (a provider outage), if `token` holds the claim. */
  releaseSend(id: string, token: string): Promise<void>;
  /**
   * Ends sends left `sending` since before `before` (the queue gave up, or a try died): a claimed
   * one `unknown` (`send_unknown`: Telnyx may have sent it), a released one `failed`
   * (`provider_unavailable`).
   */
  reapSends(before: Date): Promise<{ id: string; error: string }[]>;
  /**
   * Moves the message with this provider id forward (never back): from `sending`, `sent` or
   * `unconfirmed` only, so a final status counts once. Undefined when nothing changed or the id
   * is not ours.
   */
  receipt(
    providerMessageId: string,
    status: OutboundStatus,
    channel: DeliveredChannel | undefined,
    error: string | undefined,
    at: Date,
  ): Promise<Receipt | undefined>;
  writeEvent(envelope: Envelope): Promise<void>;

  // --- Erasure and retention (slice 6, src/privacy.ts; docs/ALGORITHMS.md §22) ----------------
  /**
   * The number's inbound messages received up to the closing: Telnyx's id (its photos' key
   * prefix) and whether its photos are still being copied.
   */
  inboundFrom(
    phoneE164: string,
    closedAt: Date,
  ): Promise<{ providerMessageId: string; mediaPending: boolean }[]>;
  /**
   * Deletes this number's part up to the closing (never its opt-out, never anything later: the
   * number may be someone's again): inbound messages received up to `closedAt`, outbound messages
   * created up to `outboundUntil` (our own copies; closedAt + 24 h), its contact_channels row if
   * its last inbound message was up to `closedAt`, its relay_usage rows (by the keyed hash) up to
   * closedAt's UTC day, and its unpublished outbox events: `message.received` of the
   * inbound messages deleted here (by Telnyx's id, however late the photo copy wrote it) and
   * `security.secret_exposed` written up to `closedAt`; its opt-out and opt-in events are kept
   * for their consumers. The inbound rows' Telnyx ids.
   */
  eraseNumber(
    phoneE164: string,
    phoneHash: string,
    bounds: ErasureBounds,
  ): Promise<ErasedCounts & { inboundIds: string[] }>;
  /** Telnyx ids of the oldest inbound messages received before `before`, photos settled. */
  oldInbound(before: Date, limit: number): Promise<string[]>;
  /** Deletes those of `ids` still received before `before` with photos settled; how many. */
  deleteInbound(ids: readonly string[], before: Date): Promise<number>;
  /** Deletes up to `limit` sends created before `before` in a final status; how many. */
  deleteOldOutbound(before: Date, limit: number): Promise<number>;
  /** Deletes up to `limit` contact_channels rows whose last inbound was before `before`; how many. */
  deleteOldContacts(before: Date, limit: number): Promise<number>;
  /** Deletes up to `limit` relay_usage rows of days before `beforeDay` (YYYY-MM-DD); how many. */
  deleteOldRelayUsage(beforeDay: string, limit: number): Promise<number>;
}

export interface ErasureBounds {
  closedAt: Date;
  /** Outbound copies up to here: closedAt + 24 h (src/privacy.ts OUTBOUND_AFTER_CLOSE_MS). */
  outboundUntil: Date;
}

export interface ErasedCounts {
  inbound: number;
  outbound: number;
  contacts: number;
  relayUsage: number;
  outbox: number;
}

export interface Store {
  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
}
