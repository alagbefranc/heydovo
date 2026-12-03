import type { Envelope } from "@heydovo/contracts";

/**
 * What the webhook needs from the database, one transaction at a time (src/db.ts is the Postgres
 * implementation; test/helpers.ts the in-memory one). Every write runs as actor kind `system`:
 * a webhook acts for no known person (docs/RLS_POLICIES.md).
 */

export type Channel = "sms" | "rcs" | "whatsapp";
export type InboundType = "text" | "button" | "list" | "media";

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
  receivedAt: Date;
}

export interface Tx {
  /** False when this provider message id is already stored (a redelivery): nothing is written. */
  insertInbound(row: InboundRow): Promise<boolean>;
  /** True only when the number was not opted out before. */
  optOut(phoneHash: string, keyword: string, at: Date): Promise<boolean>;
  /** True only when the number was opted out (its record is removed). */
  optIn(phoneHash: string): Promise<boolean>;
  writeEvent(envelope: Envelope): Promise<void>;
}

export interface Store {
  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
}
