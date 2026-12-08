import type { Envelope, EventDef, Locale, VendorStaffRole } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import type { EmailHasher } from "./email-hash";
import { hex } from "./lib/bytes";
import type { Logger } from "./lib/logger";
import type { PushSubscriptionRow, Store, Tx } from "./store";

/** One email as Cloudflare Email Service sends it (src/mailer.ts). */
export interface Email {
  from: string;
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  /**
   * Throws `MailRefused` (src/mailer.ts) when Email Service definitely did not take the email; any
   * other throw is unclear (it may have been taken).
   */
  send(email: Email): Promise<{ messageId: string }>;
}

export type Which = "confirmed" | "previous" | "pending";

/** user-service's `getSecurityEmail` (its NotificationEmailApi entrypoint, D-096 item 8). */
export interface AddressBook {
  /** The address, or undefined when user-service has none (NOT_FOUND); throws on any other failure. */
  get(
    request: { userId: string; which: Which; pendingId?: string; removed?: true },
    correlationId: string,
  ): Promise<string | undefined>;
}

export interface Recipient {
  staffId: string;
  role: z.infer<typeof VendorStaffRole>;
  phoneE164: string;
  locale?: Locale | undefined;
}

/** vendor-service's `getAlertRecipients` (§17, step 9). Throws when it cannot answer. */
export interface AlertRecipients {
  list(locationId: string, kind: "new_order", correlationId: string): Promise<Recipient[]>;
}

/** auth-security's `issueActionCode` (§17): the button token, or `blocked` (a frozen staff phone). */
export interface ActionTokens {
  issue(
    request: {
      phoneE164: string;
      staffId: string;
      actions: ("accept" | "decline" | "ready")[];
      /** auth-security refuses one without the other (VALIDATION_FAILED). */
      refType: "order";
      refId: string;
      idempotencyKey: string;
    },
    correlationId: string,
  ): Promise<{ buttonToken: string } | "blocked">;
}

/** auth-security's `createSecureLink` for this service's purposes (`not_me` here). */
export interface SecureLinks {
  create(
    request: { purpose: "not_me"; userId: string; idempotencyKey: string },
    correlationId: string,
  ): Promise<{ url: string }>;
}

/** One Web Push request (src/web-push.ts): `gone` when the push service forgot the subscription. */
export interface PushSender {
  send(
    subscription: PushSubscriptionRow,
    message: Record<string, string>,
  ): Promise<"sent" | "gone" | "failed">;
}

/**
 * Feature flags (definition of done: new behaviour ships off). Worker variables until
 * admin-service's flags exist (step 19); read once per isolate.
 */
export interface Flags {
  /** NEW_ORDER_ALERTS: the vendor's new-order alert and its reminder (§17). Off by default. */
  newOrderAlerts: boolean;
  /** PIN_RESET_EMAIL: the "Your PIN was reset. Not you?" email on `pin.reset`. Off by default. */
  pinResetEmail: boolean;
  /** READY_PROMPTS: the "accepted, tell me when it's ready" text on `order.accepted`. Off by default. */
  readyPrompts: boolean;
}

export interface Deps {
  flags: Flags;
  store: Store;
  now: () => number;
  logger: (correlationId: string) => Logger;
  /** Without EMAIL_HASH_KEY_V<n> the security emails answer UNAVAILABLE. */
  hasher: EmailHasher | undefined;
  /** Without the EMAIL binding every email answers UNAVAILABLE. */
  mailer: Mailer | undefined;
  addresses: AddressBook;
  recipients: AlertRecipients;
  actions: ActionTokens;
  links: SecureLinks;
  /** Without the VAPID keys no push is sent (docs/ENV.md). */
  push: PushSender | undefined;
}

const notYet = (what: string) => () => Promise.reject(new Error(`${what} is not built yet`));

/**
 * shortcut: a stand-in until auth-security exposes `issueActionCode` on an entrypoint this Worker
 * may bind (an allow-list row the owner approves first, and auth-security's own step). It fails
 * closed: a new-order event is retried by the queue and dead-lettered, never half-sent; the
 * NEW_ORDER_ALERTS flag stays off until it is replaced.
 */
export const noActionTokens: ActionTokens = { issue: notYet("auth-security's action tokens") };

/**
 * shortcut: the same for `createSecureLink` (`not_me`, the PIN-reset email): no auth-security
 * entrypoint for this Worker yet. It fails closed (the event is retried, nothing is sent);
 * PIN_RESET_EMAIL stays off until it is replaced.
 */
export const noSecureLinks: SecureLinks = { create: notYet("auth-security's secure links") };

/** Writes an event to the outbox in the transaction that made the change. */
export async function emit<Type extends string, Data extends z.ZodType>(
  tx: Tx,
  now: () => number,
  def: EventDef<Type, Data>,
  event: {
    data: z.input<Data>;
    actor: Envelope["actor"];
    correlationId: string;
    idempotencyKey: string;
  },
): Promise<Envelope> {
  const envelope = buildEnvelope(def, event, now);
  await tx.writeEvent(envelope);
  return envelope;
}

/** SHA-256 of the fields given, keys sorted: the caller passes only fields that hold no secret. */
export async function requestHash(fields: Record<string, string | number>): Promise<string> {
  const canonical = Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1));
  const bytes = new TextEncoder().encode(JSON.stringify(canonical));
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}
