import { EMAIL_SENDERS, EMAIL_TEMPLATES, renderEmail } from "@heydovo/contracts";
import type { EmailTemplateDef, Locale, RenderedEmail } from "@heydovo/contracts";
import { stepKey } from "@heydovo/sdk";

import type { Deps, Which } from "./deps";
import { requestHash } from "./deps";
import { sameBytes } from "./lib/bytes";
import { uuidv7 } from "./lib/ids";
import { MailRefused } from "./mailer";
import { refuse } from "./refuse";
import { SYSTEM } from "./store";

/**
 * The two direct sends auth-security asks for (D-081 C8, D-094 item 4, D-096 item 1), on the
 * AuthSecurityEmailApi entrypoint only it binds. Each one:
 * - reads the address from user-service (`getSecurityEmail`, D-096 item 8), never keeps it;
 * - sends only to an address whose keyed hash, with the key of the version sent, equals
 *   `addressHash` (compared in constant time; FORBIDDEN otherwise, NOT_FOUND with no address,
 *   an unknown key version FORBIDDEN), never saying which part differed;
 * - goes straight to Cloudflare Email Service: never an event, a queue or the outbox, no retry;
 * - sends once per idempotency key: the key is claimed before the send and the claim dropped only
 *   if Email Service definitely refused it (so auth-security's retry may send); an unclear failure
 *   (a timeout) keeps the claim, as does a crash mid-send: such a claim answers
 *   UNAVAILABLE for good rather than risk a second email (auth-security then makes a new code);
 *   a send Email Service took whose record then fails still answers `sent` (the claim stays);
 * - states the time left from `expiresAt` and never sends one already expired (VALIDATION_FAILED);
 * - keeps one log row (who, which template, when, Email Service's id): no code, link, hash or
 *   address, and the request's fingerprint covers only the fields that hold no secret.
 */

const MINUTE = 60_000;

/**
 * Whether Email Service reported this address (a hard bounce or a complaint, src/email-events.ts):
 * looked up by its keyed hash with the current key version, never by the address.
 */
export async function suppressed(deps: Deps, address: string): Promise<boolean> {
  if (deps.hasher === undefined) throw refuse("UNAVAILABLE");
  const { keyVersion, addressHash } = await deps.hasher.hash(address);
  return deps.store.tx(SYSTEM, (tx) => tx.isSuppressed(keyVersion, addressHash));
}
const HOUR = 3_600_000;

interface DirectSend {
  method: "sendSecurityCode" | "sendEmailConfirm";
  userId: string;
  idempotencyKey: string;
  /** The request's fields that hold no secret: a reused key with other fields is refused. */
  fingerprint: Record<string, string | number>;
  /** Where to look, in order: the first address whose hash matches gets the email. */
  reads: { which: Which; pendingId?: string }[];
  addressHash: string;
  addressKeyVersion: number;
  def: EmailTemplateDef;
  /** When the code or link stops working: an expired one is never sent (VALIDATION_FAILED). */
  expiresAt: number;
  /** The email, given the time left until `expiresAt` (stated from it, never a fixed lifetime). */
  render: (leftMs: number) => RenderedEmail;
}

async function directSend(deps: Deps, send: DirectSend, correlationId: string) {
  const { hasher, mailer } = deps;
  if (hasher === undefined || mailer === undefined) throw refuse("UNAVAILABLE");
  const key = `${send.method}:${send.idempotencyKey}`;
  const hash = await requestHash({ method: send.method, userId: send.userId, ...send.fingerprint });
  const replay = (prior: { requestHash?: string | undefined; status: string } | undefined) => {
    if (prior === undefined) return undefined;
    if (prior.requestHash !== hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
    if (prior.status === "sent") return { sent: true as const };
    throw refuse("UNAVAILABLE");
  };
  const first = replay(await deps.store.tx(SYSTEM, (tx) => tx.logByKey(key)));
  if (first !== undefined) return first;
  if (send.expiresAt <= deps.now()) throw refuse("VALIDATION_FAILED");
  const rendered = send.render(send.expiresAt - deps.now());

  const found: string[] = [];
  for (const read of send.reads) {
    const address = await deps.addresses.get({ userId: send.userId, ...read }, correlationId);
    if (address !== undefined) found.push(address);
  }
  if (found.length === 0) throw refuse("NOT_FOUND");
  let to: string | undefined;
  for (const address of found) {
    const computed = await hasher.hashWith(send.addressKeyVersion, address);
    if (computed === undefined) throw refuse("FORBIDDEN");
    // Every candidate is compared, so the time taken does not say which one matched.
    if (sameBytes(computed, send.addressHash) && to === undefined) to = address;
  }
  if (to === undefined) throw refuse("FORBIDDEN");
  if (await suppressed(deps, to)) {
    deps.logger(correlationId).warn("email_suppressed", { method: send.method });
    throw refuse("UNAVAILABLE");
  }

  const claimed = await deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey(key);
      const again = replay(await tx.logByKey(key));
      if (again !== undefined) return again;
      await tx.insertLog({
        id: uuidv7(deps.now()),
        recipientType: "user",
        recipientId: send.userId,
        channel: "email",
        templateKey: send.def.key,
        status: "sending",
        idempotencyKey: key,
        requestHash: hash,
        createdAt: new Date(deps.now()),
      });
      return undefined;
    },
    "write",
  );
  if (claimed !== undefined) return claimed;

  const log = deps.logger(correlationId);
  let messageId: string;
  try {
    ({ messageId } = await mailer.send({
      from: EMAIL_SENDERS[send.def.from],
      to,
      subject: rendered.subject,
      text: rendered.text,
    }));
  } catch (error) {
    if (!(error instanceof MailRefused)) {
      // Email Service may have taken it: the claim stays, so this key never sends a second email.
      log.warn("email_send_unclear", { method: send.method });
      throw refuse("UNAVAILABLE");
    }
    log.warn("email not sent", { method: send.method });
    await deps.store
      .tx(SYSTEM, (tx) => tx.dropClaim(key), "write")
      .catch(() => {
        // The claim stays: this key answers UNAVAILABLE from now on (decision 8), never a 2nd email.
        log.warn("claim_stuck", { method: send.method });
      });
    throw refuse("UNAVAILABLE");
  }
  try {
    await deps.store.tx(SYSTEM, (tx) => tx.markSent(key, messageId.slice(0, 200)), "write");
  } catch {
    // Email Service took it: say so. The claim stays `sending`, so a retry sends nothing.
    log.warn("email_sent_unrecorded", { method: send.method });
  }
  return { sent: true as const };
}

export async function sendSecurityCode(
  deps: Deps,
  input: {
    userId: string;
    addressHash: string;
    addressKeyVersion: number;
    purpose: "pin_reset" | "unfreeze" | "factor";
    code: string;
    expiresAt: string;
    locale: Locale;
    idempotencyKey: string;
  },
  correlationId: string,
) {
  const def = EMAIL_TEMPLATES["email.security_code"];
  return directSend(
    deps,
    {
      method: "sendSecurityCode",
      userId: input.userId,
      idempotencyKey: input.idempotencyKey,
      fingerprint: {
        purpose: input.purpose,
        expiresAt: input.expiresAt,
        locale: input.locale,
        addressKeyVersion: input.addressKeyVersion,
      },
      // During a change the old address still counts (D-100 item 1).
      reads: [{ which: "confirmed" }, { which: "previous" }],
      addressHash: input.addressHash,
      addressKeyVersion: input.addressKeyVersion,
      def,
      expiresAt: Date.parse(input.expiresAt),
      render: (leftMs) =>
        renderEmail(def, input.locale, {
          purpose: input.purpose,
          code: input.code,
          minutes: Math.min(60, Math.max(1, Math.ceil(leftMs / MINUTE))),
        }),
    },
    correlationId,
  );
}

export async function sendEmailConfirm(
  deps: Deps,
  input: {
    userId: string;
    pendingId: string;
    addressHash: string;
    addressKeyVersion: number;
    confirmUrl: string;
    expiresAt: string;
    locale: Locale;
    idempotencyKey: string;
  },
  correlationId: string,
) {
  const def = EMAIL_TEMPLATES["email.email_confirm"];
  return directSend(
    deps,
    {
      method: "sendEmailConfirm",
      userId: input.userId,
      idempotencyKey: input.idempotencyKey,
      fingerprint: {
        pendingId: input.pendingId,
        expiresAt: input.expiresAt,
        locale: input.locale,
        addressKeyVersion: input.addressKeyVersion,
      },
      reads: [{ which: "pending", pendingId: input.pendingId }],
      addressHash: input.addressHash,
      addressKeyVersion: input.addressKeyVersion,
      def,
      expiresAt: Date.parse(input.expiresAt),
      render: (leftMs) =>
        renderEmail(def, input.locale, {
          confirmUrl: input.confirmUrl,
          hours: Math.min(72, Math.max(1, Math.ceil(leftMs / HOUR))),
        }),
    },
    correlationId,
  );
}

/**
 * The owner's limit for late PIN and payment messages (D-158 item 4). A security warning may well
 * deserve longer; that is the owner's to say (CLAUDE.md, Open).
 */
const PIN_RESET_MAX_AGE_MS = 30 * 60_000;

/**
 * `pin.reset` (CLAUDE.md, Events; §18): "Your Hey Dovo PIN was reset. Not you? Tap here." to the
 * person's confirmed address, with a `not_me` link from auth-security, in English and French (the
 * event carries no language). Behind PIN_RESET_EMAIL. No confirmed address, an erased person, a
 * suppressed address or a reset 30 minutes ago or more: nothing is sent and the event is done. One
 * email per event: the event's key is claimed before the send; a definite refusal drops the claim
 * and retries the event, an unclear failure or a crash keeps it (never a second email). Nothing of
 * the address or the link is kept or logged.
 */
export async function pinResetEmail(
  deps: Deps,
  event: { id: string; correlationId: string; occurredAt: string; userId: string },
): Promise<"processed" | "duplicate" | "ignored" | "stale"> {
  if (!deps.flags.pinResetEmail) return "ignored";
  if (deps.now() - Date.parse(event.occurredAt) >= PIN_RESET_MAX_AGE_MS) return "stale";
  const { hasher, mailer } = deps;
  if (hasher === undefined || mailer === undefined) throw new Error("email is not configured");
  const key = `pin.reset:${event.id}`;
  const log = deps.logger(event.correlationId);
  const known = await deps.store.tx(
    SYSTEM,
    async (tx) =>
      (await tx.logByKey(key)) !== undefined || (await tx.hasTombstone("user", event.userId)),
  );
  if (known) return "duplicate";
  const to = await deps.addresses.get(
    { userId: event.userId, which: "confirmed" },
    event.correlationId,
  );
  if (to === undefined) return "processed";
  if (await suppressed(deps, to)) {
    log.warn("email_suppressed", { template: "email.pin_reset" });
    return "processed";
  }
  const { url } = await deps.links.create(
    { purpose: "not_me", userId: event.userId, idempotencyKey: stepKey(event.id, "not_me") },
    event.correlationId,
  );
  const def = EMAIL_TEMPLATES["email.pin_reset"];
  const en = renderEmail(def, "en", { notMeUrl: url });
  const fr = renderEmail(def, "fr", { notMeUrl: url });

  const claimed = await deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey(key);
      if ((await tx.logByKey(key)) !== undefined) return false;
      await tx.insertLog({
        id: uuidv7(deps.now()),
        recipientType: "user",
        recipientId: event.userId,
        channel: "email",
        templateKey: def.key,
        status: "sending",
        idempotencyKey: key,
        requestHash: await requestHash({ event: event.id, userId: event.userId }),
        createdAt: new Date(deps.now()),
      });
      return true;
    },
    "write",
  );
  if (!claimed) return "duplicate";
  let messageId: string;
  try {
    ({ messageId } = await mailer.send({
      from: EMAIL_SENDERS[def.from],
      to,
      subject: `${en.subject} / ${fr.subject}`,
      text: `${en.text}\n\n---\n\n${fr.text}`,
    }));
  } catch (error) {
    if (!(error instanceof MailRefused)) {
      log.warn("email_send_unclear", { template: def.key });
      return "processed";
    }
    await deps.store.tx(SYSTEM, (tx) => tx.dropClaim(key), "write");
    throw new Error("Email Service refused the email", { cause: error });
  }
  await deps.store
    .tx(SYSTEM, (tx) => tx.markSent(key, messageId.slice(0, 200)), "write")
    .catch(() => {
      log.warn("email_sent_unrecorded", { template: def.key });
    });
  return "processed";
}
