import { authSecurityMethods } from "@heydovo/contracts";
import type { Locale } from "@heydovo/contracts";

import type { Defer } from "./email-codes";
import type { EmailHasher } from "./email-hash";
import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import { sha256Hex } from "./links";
import type { EmailStore } from "./email-store";
import { factorsNow, refuseIfHeld } from "./passkeys";
import type { RegistrationDeps } from "./passkeys";
import { invariant, refuse } from "./refuse";
import { factorAdded } from "./outbox-events";
import { newLinkToken } from "./secure-links";
import type { SetupEmailStore } from "./setup-email-store";
import type { UserProfileSource } from "./sources";
import type { EmailAddressSink } from "./user-service";

/**
 * The email on the setup page and its confirm link (step 6 slice 6 part 3b-1; D-079, D-081 C8,
 * C15, D-094 item 3, D-095 item 1, D-096 items 1, 2 and 7):
 * - `addEmail` takes the registration ticket `setPin` answered that page (D-096 item 2): only the
 *   browser that set the PIN gives the email, once per ticket. The address goes to user-service as
 *   pending (D-095 item 1, D-096 item 7); only its keyed hash, with the key's version, is kept here.
 *   The email waits (counts for nothing) until its confirm link's button is used.
 * - The confirm link (24 hours, one use) is sent to that address through notification-service's
 *   private `sendEmailConfirm` (D-096 item 1), after the answer, so the page answers the same
 *   whether or not it was sent; a failed send is logged without the person or the address.
 * - `confirmEmail` is the confirm page's button (opening the link does nothing, D-081 C8): the
 *   link used once, user-service swaps the address in, and the email counts from then: given on
 *   the setup page, it counts at once when confirmed within its link's 24 hours (D-081 C15).
 * - Refused (FORBIDDEN) while Frozen, locked, reset-required or under a SIM-change or
 *   `inactive_reset` block (no factor while Frozen, D-079), when a confirmed email is on file
 *   (changing it is the factor page's, part 3c), and while an email from the factor page still
 *   waits its 72 hours, confirmed or not (one change at a time, D-104 item 7). A freeze voids the ticket's email use and the confirm link and
 *   cancels the waiting email (src/freeze.ts).
 * - Save now, confirm later (D-146): without notification-service (until step 17) the address is
 *   still saved, here and at user-service, but no confirm link is made (nobody would receive it)
 *   and none is sent; the skip is logged at warn. The email stays unconfirmed and counts for
 *   nothing (D-105 items 1 and 3) until a confirmation is sent and used (docs/PENDING.md).
 * Fails closed: without the address key, user-service, the link base URL or the store, UNAVAILABLE.
 */

export const EMAIL_CONFIRM_MINUTES = 24 * 60;

/** What notification-service's `sendEmailConfirm` receives (packages/contracts). */
export interface EmailConfirmMessage {
  userId: string;
  pendingId: string;
  addressHash: string;
  addressKeyVersion: number;
  confirmUrl: string;
  expiresAt: string;
  locale: Locale;
  idempotencyKey: string;
}

/** Sends the confirm link. Throws when it was not sent; never logs the link or the address. */
export interface EmailConfirmSender {
  send(message: EmailConfirmMessage, correlationId: string): Promise<void>;
}

export interface SetupEmailDeps extends Pick<
  RegistrationDeps,
  "passkeys" | "pinStore" | "now" | "webauthn"
> {
  emails?: EmailStore | undefined;
  setupEmails: SetupEmailStore | undefined;
  emailHasher: EmailHasher | undefined;
  emailAddresses: EmailAddressSink | undefined;
  emailConfirmSender: EmailConfirmSender | undefined;
  linkBaseUrl: string | undefined;
  profiles: UserProfileSource;
  logger: (correlationId: string) => Logger;
}

const methods = authSecurityMethods;

/** The ticket's email use: unknown is LINK_INVALID, used LINK_USED, past its time LINK_EXPIRED. */
async function liveEmailTicket(deps: SetupEmailDeps, token: string) {
  const ticket = await deps.passkeys.findTicketByHash(await sha256Hex(token));
  if (ticket === undefined) throw refuse("LINK_INVALID");
  if (ticket.emailUsedAt !== undefined) throw refuse("LINK_USED");
  if (ticket.expiresAt.getTime() <= deps.now()) throw refuse("LINK_EXPIRED");
  return ticket;
}

export async function addEmail(
  deps: SetupEmailDeps,
  input: unknown,
  correlationId: string,
  defer: Defer,
): Promise<{ ok: true }> {
  const parsed = methods.addEmail.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const { setupEmails, emailHasher, emailAddresses, emailConfirmSender, linkBaseUrl } = deps;
  if (
    setupEmails === undefined ||
    emailHasher === undefined ||
    emailAddresses === undefined ||
    linkBaseUrl === undefined
  ) {
    throw invariant("UNAVAILABLE", "setup email: not configured");
  }
  const ticket = await liveEmailTicket(deps, parsed.data.token);
  // D-146 covers the setup page only: an email from the factor page with no sender would announce
  // a factor (`security.factor_added`/`_changed`) that can never be confirmed.
  // A resumed setup's email is saved as on the setup page (D-147), with or without a sender.
  if (ticket.waits && !ticket.emailOnly && emailConfirmSender === undefined) {
    throw invariant("UNAVAILABLE", "factor page email: no confirm sender");
  }
  await refuseIfHeld(deps, ticket.userId);
  const { addressHash, keyVersion } = await emailHasher.hash(parsed.data.email);

  // The ticket is claimed first, so a double submit saves only the winner's address (user-service
  // keeps one pending slot). The save and the send run after the answer; either failing leaves
  // an email that waits and never counts, as a failed send does.
  const factorId = uuidv7();
  const token = emailConfirmSender === undefined ? undefined : newLinkToken();
  const linkId = uuidv7();
  // No sender (D-146): no link nobody receives.
  const link =
    token === undefined
      ? undefined
      : { id: linkId, tokenHash: await sha256Hex(token), minutes: EMAIL_CONFIRM_MINUTES };
  const added = await setupEmails.add({
    ticketId: ticket.id,
    userId: ticket.userId,
    factorId,
    factorStateId: uuidv7(),
    addressHash,
    keyVersion,
    link,
    ...(ticket.emailOnly ? { keepConfirmed: true } : {}),
    ...(ticket.waits
      ? {
          added: factorAdded(
            deps.now,
            ticket.userId,
            "email",
            factorId,
            correlationId,
            await factorsNow(deps, ticket.userId),
          ),
        }
      : {}),
  });
  if (added === "used") throw refuse("LINK_USED");
  // A confirmed email on a setup ticket, or a replacement still waiting its 72 hours (one change
  // at a time, D-104 item 7: the customer cancels the waiting one first, with its cancel link).
  if (added === "confirmed" || added === "waiting") throw refuse("FORBIDDEN");

  if (emailConfirmSender === undefined || token === undefined) {
    defer(
      saveOnly(deps, emailAddresses, parsed.data.email, ticket.userId, factorId, correlationId),
    );
    return { ok: true };
  }
  const { expiresAt } = added;
  if (expiresAt === undefined) throw invariant("UNAVAILABLE", "setup email: link without expiry");
  defer(
    saveAndSend(
      deps,
      emailAddresses,
      emailConfirmSender,
      parsed.data.email,
      {
        userId: ticket.userId,
        pendingId: factorId,
        addressHash,
        addressKeyVersion: keyVersion,
        confirmUrl: `${linkBaseUrl}${token}`,
        expiresAt: expiresAt.toISOString(),
        idempotencyKey: `email-confirm:${linkId}`,
      },
      correlationId,
    ),
  );
  return { ok: true };
}

/**
 * After the answer, with no sender (D-146): the skipped confirmation logged at warn, then the address
 * to user-service as pending (a failure logged as `email_save_failed`). Never rejects; logs never name the person, the address or its hash.
 */
async function saveOnly(
  deps: SetupEmailDeps,
  addresses: EmailAddressSink,
  email: string,
  userId: string,
  pendingId: string,
  correlationId: string,
): Promise<void> {
  deps.logger(correlationId).warn("email_confirm_skipped", { reason: "no_sender" });
  try {
    await addresses.save(
      { userId, pendingId, email, idempotencyKey: `email-save:${pendingId}` },
      correlationId,
    );
  } catch (error) {
    deps.logger(correlationId).error("email_save_failed", {
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}

/**
 * After the answer: the address to user-service as pending (D-095 item 1, D-096 item 7), then the
 * confirm email. Never rejects; a failure is logged without the person, the address, its hash or
 * the link.
 */
async function saveAndSend(
  deps: SetupEmailDeps,
  addresses: EmailAddressSink,
  sender: EmailConfirmSender,
  email: string,
  message: Omit<EmailConfirmMessage, "locale">,
  correlationId: string,
): Promise<void> {
  try {
    await addresses.save(
      {
        userId: message.userId,
        pendingId: message.pendingId,
        email,
        idempotencyKey: `email-save:${message.pendingId}`,
      },
      correlationId,
    );
    const profile = await deps.profiles.get(message.userId, correlationId);
    await sender.send({ ...message, locale: profile?.locale ?? "en" }, correlationId);
  } catch (error) {
    deps.logger(correlationId).error("email_confirm_send_failed", {
      error: error instanceof Error ? error.name : "unknown",
    });
  }
}

export async function confirmEmail(
  deps: SetupEmailDeps,
  input: unknown,
  correlationId: string,
): Promise<{ ok: true }> {
  const parsed = methods.confirmEmail.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const { setupEmails, emailAddresses } = deps;
  if (setupEmails === undefined || emailAddresses === undefined) {
    throw invariant("UNAVAILABLE", "setup email: not configured");
  }
  const row = await setupEmails.findConfirm(await sha256Hex(parsed.data.token));
  if (row === undefined) throw refuse("LINK_INVALID");
  if (row.usedAt !== undefined) throw refuse("LINK_USED");
  if (row.expiresAt.getTime() <= deps.now()) throw refuse("LINK_EXPIRED");
  // Replaced, or cancelled (by a freeze or a newer email).
  if (!row.open) throw refuse("FORBIDDEN");
  // shortcut: a block other than a freeze set after this check and before the confirm transaction
  // does not stop it; upgrade by checking blocks inside that transaction.
  await refuseIfHeld(deps, row.userId);

  // user-service swaps the address in first (D-096 item 7; retried with the same key): if it
  // refuses, the link stays live and nothing counts. Then the link is used and the email counts.
  await emailAddresses.confirm(
    {
      userId: row.userId,
      pendingId: row.factorId,
      idempotencyKey: `email-confirm:${row.linkId}`,
    },
    correlationId,
  );
  const outcome = await setupEmails.confirm(row.linkId, row.factorId);
  if (outcome !== "confirmed") {
    // shortcut: user-service already swapped the address in, but a freeze or the expiry in between
    // refused it here, so the two disagree until staff look; upgrade with a user-service
    // method that reverts a swap.
    deps.logger(correlationId).error("email_confirm_disagrees", { outcome });
    throw refuse(outcome === "used" ? "LINK_USED" : "FORBIDDEN");
  }
  return { ok: true };
}
