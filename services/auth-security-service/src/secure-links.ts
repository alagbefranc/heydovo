import {
  authSecurityMethods,
  BOOKING_LINK_MINUTES,
  SECURE_LINK_PURPOSES_BY_CALLER,
} from "@heydovo/contracts";
import type { LinkPurpose, ServiceName, Settings } from "@heydovo/contracts";
import type { z } from "zod";

import { isConsumptionKeyTaken } from "./db";
import type { Logger } from "./lib/logger";
import { sha256Hex } from "./links";
import type { KeptConsumption } from "./pin-store";
import { uuidv7 } from "./lib/ids";
import type { PinDeps } from "./pins";
import { ALLOWANCE_REFUSAL, allowanceIn } from "./pins";
import { invariant, refuse } from "./refuse";
import { base64Url } from "./lib/bytes";

/**
 * `createSecureLink` (docs/ALGORITHMS.md §8; D-021, D-081 C12, C13, D-082 3.11).
 * services/auth-security-service/CLAUDE.md, "Built (step 6, slice 3)".
 * - The token is 32 random bytes, base64url (43 characters); only its SHA-256 is stored. The URL is
 *   SECURE_LINK_BASE_URL + token, returned once to the caller that texts it, never logged.
 * - Each caller may create only its own purposes (`SECURE_LINK_PURPOSES_BY_CALLER`); the caller is
 *   the entrypoint the call came through, never a field. An entrypoint may narrow that further
 *   (`only`: AgentApi's `AUTH_AGENT_ENTRYPOINT.linkPurposes`, D-128 item 2), checked before
 *   anything else, so another purpose is FORBIDDEN whatever else the input holds.
 * - Bound to purpose and user; a `pin_approve` link also to ref, amount and summary hash (the
 *   contract requires them). Lifetimes from `linkTtl` (§8); `pay_link` and `privacy` 30 minutes
 *   each (D-087 item 4).
 * - `pin_approve` is refused before a link exists when the wallet could not spend: no PIN
 *   (NOT_FOUND), LOCKED, RESET_REQUIRED, Frozen (ACCOUNT_FROZEN), an `inactive_reset` or SIM-change
 *   block (BLOCKED), or an amount above what the post-reset cap leaves (PIN_RESET_HOLD). The same
 *   rule as `getSpendAllowance` and `verifyPin`.
 * - While Frozen, no new `muse_link`, `topup`, `setup`, `privacy` or `clients` link either
 *   (ACCOUNT_FROZEN): the freeze voids them.
 * - The cap on links texted on words nobody verified (D-081 C13), as far as it is decided: links
 *   agent-orchestrator asks for (each answers something a person wrote) count, 5 per user per hour
 *   per purpose (RATE_LIMITED); links the system raises for its own alerts (notification-service)
 *   never count. Recovery links (`unfreeze`, `setup` asked for again, `pin_reset`, D-082 3.11):
 *   while a live one of that purpose exists, a request neither voids it nor
 *   creates another (CONFLICT), and at most 10 per user per day in total across them (RATE_LIMITED:
 *   the caller sends the person to support, D-082 3.11). Only links created are counted.
 *   [CONFIRM] whether the 10 is C13's total across every purpose or a separate recovery total, the
 *   exact C13 daily total ("about 10") across purposes, and whether a refused request counts.
 * - A resent `not_me` (agent-orchestrator, `report_not_me`) voids the earlier resent ones, never a
 *   link the system sent for its own alert (D-081 C12, D-082 3.4).
 * - Retry: the same caller and idempotency key with the same binding gives the same link a new
 *   token (the old URL dies), while nobody has used or confirmed it; anything else under that key
 *   is IDEMPOTENCY_KEY_REUSED. A retry is not counted again.
 */

const def = authSecurityMethods.createSecureLink;
type Output = z.output<typeof def.output>;

export type LinkTtl = Settings["linkTtl"];

export interface LinkCreationDeps extends PinDeps {
  linkTtl: LinkTtl;
  /** SECURE_LINK_BASE_URL; undefined when not configured (UNAVAILABLE). */
  linkBaseUrl: string | undefined;
}

/**
 * D-087 item 4: `pay_link` and `privacy` live 30 minutes. Constants, not settings: `linkTtl` has no
 * key for them, and adding one is a settings contract change (a `settings:v2` key, D-057).
 */
export const PAY_LINK_MINUTES = 30;
export const PRIVACY_LINK_MINUTES = 30;
/** D-094 item 5 and D-096 item 4: the factor page 15 minutes, its cancel link 72 hours. */
export const FACTOR_LINK_MINUTES = 15;
export const FACTOR_CANCEL_MINUTES = 72 * 60;
/** D-091 item 2 (D-156): the Vault page 15 minutes, fixed here like the factor page's. */
export const VAULT_LINK_MINUTES = 15;

/** Minutes each purpose lives (§8). Undefined: not decided. */
export function lifetimeMinutes(purpose: LinkPurpose, ttl: LinkTtl): number | undefined {
  switch (purpose) {
    case "pin_approve":
      return ttl.pinApproveMin;
    case "setup":
      return ttl.setupMin;
    case "pin_reset":
      return ttl.pinResetMin;
    case "topup":
      return ttl.topupMin;
    case "muse_link":
      return ttl.museLinkMin;
    case "clients":
      return ttl.clientsMin;
    case "unfreeze":
      return ttl.unfreezeMin;
    case "not_me":
      return ttl.notMeHours * 60;
    case "track":
      return ttl.trackDays * 24 * 60;
    case "pay_link":
      return PAY_LINK_MINUTES;
    case "privacy":
      return PRIVACY_LINK_MINUTES;
    case "vault":
      return VAULT_LINK_MINUTES;
    // Made by `createVendorActionLink` (src/vendor-actions.ts), never here.
    case "vendor_action":
      return undefined;
    // Answered only by `setPin` on a setup page (src/passkeys.ts), never created as a link.
    case "passkey_register":
      return undefined;
    // Made only by `addEmail` (src/setup-email.ts, EMAIL_CONFIRM_MINUTES), never by a caller.
    case "email_confirm":
      return undefined;
    case "factor":
      return FACTOR_LINK_MINUTES;
    case "factor_cancel":
      return FACTOR_CANCEL_MINUTES;
    // "Not you?" after a factor change: 72 hours (D-082 3.7).
    case "factor_undo":
      return FACTOR_CANCEL_MINUTES;
    // D-166 items 17, 18, D-169 items 4, 13: the booking pages, 24 hours and 30 minutes.
    case "final_price":
    case "late_cancel":
      return BOOKING_LINK_MINUTES[purpose];
  }
}

/**
 * Links that answer words nobody verified (D-081 C13): every link agent-orchestrator asks for, the
 * wallet's `vault` link, which it mints when the agent asks for the Vault (D-156 item 2), and
 * order-booking's `late_cancel`, minted when the customer asks to cancel (ALGORITHMS §8: "a
 * cancellation that costs money"; D-170).
 */
function onWords(caller: string, purpose: LinkPurpose): boolean {
  return (
    caller === "agent-orchestrator" ||
    (caller === "wallet-payments-service" && purpose === "vault") ||
    (caller === "order-booking-service" && purpose === "late_cancel")
  );
}
export const LINKS_PER_HOUR = 5;
export const RECOVERY_LINKS_PER_DAY = 10;
const RECOVERY: readonly LinkPurpose[] = ["unfreeze", "setup", "pin_reset"];
/** New links of these purposes are refused while Frozen (§18: the freeze voids them). */
const FROZEN_REFUSES: ReadonlySet<LinkPurpose> = new Set<LinkPurpose>([
  "muse_link",
  "topup",
  "setup",
  "privacy",
  "clients",
  "factor",
  // A freeze voids it and setPin refuses a reset while Frozen (src/freeze.ts, src/pins.ts).
  "pin_reset",
  // The booking pages (D-169 items 4, 13): only Frozen refuses them; the PIN states do not, so the
  // customer can always see and decline a final price.
  "final_price",
  "late_cancel",
]);

export function newLinkToken(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

type Refusal = Parameters<typeof refuse>[0];

export async function createSecureLink(
  deps: LinkCreationDeps,
  input: unknown,
  caller: ServiceName,
  only?: readonly LinkPurpose[],
): Promise<Output> {
  if (only !== undefined) {
    const purpose: unknown =
      input !== null && typeof input === "object" ? Reflect.get(input, "purpose") : undefined;
    if (!(only as readonly unknown[]).includes(purpose)) throw refuse("FORBIDDEN");
  }
  const parsed = def.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const link = parsed.data;
  if ((link.refType === undefined) !== (link.refId === undefined)) {
    throw refuse("VALIDATION_FAILED");
  }
  // Again on the parsed value: the first read and the parse could differ (an in-process getter).
  if (only !== undefined && !only.includes(link.purpose)) throw refuse("FORBIDDEN");
  if (!(SECURE_LINK_PURPOSES_BY_CALLER[caller] ?? []).includes(link.purpose)) {
    throw refuse("FORBIDDEN");
  }
  // The first-day cap of a linked client (docs/ALGORITHMS.md §24) is not counted yet: a link that
  // names one is refused, never made as if the cap had been checked.
  if (link.clientId !== undefined) throw invariant("UNAVAILABLE", "clientId not counted yet");
  const minutes = lifetimeMinutes(link.purpose, deps.linkTtl);
  if (minutes === undefined) throw invariant("UNAVAILABLE", "no link lifetime decided");
  const base = deps.linkBaseUrl;
  if (base === undefined) throw invariant("UNAVAILABLE", "no secure link base URL configured");

  const token = newLinkToken();
  const tokenHash = await sha256Hex(token);
  const userId = link.userId.toLowerCase();

  const outcome = await deps.pinStore.transaction(
    async (tx): Promise<Refusal | { linkId: string; expiresAt: Date }> => {
      await tx.lockSubject(`authsec.links:${userId}`);
      const earlier = await tx.findIssuedLink(caller, link.idempotencyKey);
      if (earlier !== undefined) {
        const same =
          earlier.userId === userId &&
          earlier.purpose === link.purpose &&
          earlier.refType === link.refType &&
          earlier.refId === link.refId?.toLowerCase() &&
          earlier.amountCents === link.amountCents &&
          earlier.summaryHash === link.summaryHash;
        const rekeyed = same ? await tx.rekeyLink(earlier.id, tokenHash) : undefined;
        if (rekeyed === undefined) return "IDEMPOTENCY_KEY_REUSED";
        return { linkId: earlier.id, expiresAt: rekeyed.expiresAt };
      }

      if (link.purpose === "pin_approve") {
        const pin = await tx.pinForUpdate(userId);
        if (pin === undefined) return "NOT_FOUND";
        if (pin.lockedAt !== undefined) return "PIN_LOCKED";
        if (pin.resetRequiredAt !== undefined) return "PIN_RESET_REQUIRED";
        const allowance = await allowanceIn(tx, deps, pin);
        if (allowance.walletApprovals === "blocked") {
          return ALLOWANCE_REFUSAL[allowance.blockKind] ?? "BLOCKED";
        }
        if (
          allowance.walletApprovals === "capped" &&
          (link.amountCents ?? 0) > allowance.remainingCents
        ) {
          return "PIN_RESET_HOLD";
        }
      } else if (link.purpose === "vault") {
        // The Vault opens only with the PIN, so no link while it cannot (D-156 item 6: Dovo offers
        // the reset instead). A freeze and the cap still get one (the customer can look), and so do
        // a SIM-change block and a long-inactive reset, whose page then refuses to open with
        // BLOCKED (item 15), so the customer is told why.
        const pin = await tx.pinForUpdate(userId);
        if (pin === undefined) return "NOT_FOUND";
        if (pin.lockedAt !== undefined) return "PIN_LOCKED";
        if (pin.resetRequiredAt !== undefined) return "PIN_RESET_REQUIRED";
      } else if (FROZEN_REFUSES.has(link.purpose)) {
        if ((await tx.activeBlocks(userId, ["frozen"])).length > 0) return "ACCOUNT_FROZEN";
      }

      if (onWords(caller, link.purpose)) {
        if ((await tx.countLinks(userId, [link.purpose], caller, 60)) >= LINKS_PER_HOUR) {
          return "RATE_LIMITED";
        }
        if (RECOVERY.includes(link.purpose)) {
          if (await tx.liveLinkExists(userId, link.purpose)) return "CONFLICT";
          if ((await tx.countLinks(userId, RECOVERY, caller, 24 * 60)) >= RECOVERY_LINKS_PER_DAY) {
            return "RATE_LIMITED";
          }
        }
        // A resent "That wasn't me" link voids the earlier resent ones, never the system's own.
        if (link.purpose === "not_me") await tx.voidLinks(userId, ["not_me"], caller);
      }
      // A revised price (D-166 item 21, D-169 M2) or a new cancel quote (D-170): only the newest
      // page of that purpose for the booking works.
      if (
        (link.purpose === "final_price" || link.purpose === "late_cancel") &&
        link.refId !== undefined
      ) {
        await tx.endRefLinks(userId, link.purpose, "booking", link.refId.toLowerCase(), true);
      }

      const id = uuidv7(deps.now());
      const inserted = await tx.insertLink({
        id,
        tokenHash,
        userId,
        purpose: link.purpose,
        refType: link.refType,
        refId: link.refId?.toLowerCase(),
        amountCents: link.amountCents,
        summaryHash: link.summaryHash,
        validMinutes: minutes,
        issuedBy: caller,
        idempotencyKey: link.idempotencyKey,
      });
      // Another create took this issuer's key meanwhile (another user's lock): not this one's.
      // Thrown, so the transaction rolls back what it already wrote (a resend's voiding, N4).
      if (inserted === undefined) throw refuse("IDEMPOTENCY_KEY_REUSED");
      return { linkId: id, expiresAt: inserted.expiresAt };
    },
  );
  if (typeof outcome === "string") throw refuse(outcome);

  const output = def.output.safeParse({
    linkId: outcome.linkId,
    url: `${base}${token}`,
    expiresAt: outcome.expiresAt.toISOString(),
  });
  if (!output.success) throw invariant("INTERNAL_ERROR", "output fails the contract");
  return output.data;
}

const consumeDef = authSecurityMethods.consumeSecureLinks;

/**
 * `consumeSecureLinks` (D-169 M2), order-booking's alone (OrderBookingApi): once a booking's final
 * price is answered or its wait ends, every open `final_price` link of that user's booking is used
 * up (used, not voided), so its page and `verifyPin` answer LINK_USED. Nothing is sent to anyone.
 *
 * Its key is kept (`authsec.link_consumptions`, D-172 items 6 to 8; the PR 3b review's M3): one
 * transaction reads the row by (user, key) and, found, replays its `consumed` touching no link;
 * otherwise it ends the links, then a plain insert keeps the key with that count. A same-key call
 * racing it gets 23505 on the insert, so its whole transaction (its UPDATE too, which may have used
 * up a revised link minted meanwhile) rolls back, and the stored row is read in a new transaction
 * and replayed. A kept key whose booking differs is replayed too, and logged by ids only.
 */
export async function consumeSecureLinks(
  deps: Pick<LinkCreationDeps, "pinStore"> & { logger: (correlationId: string) => Logger },
  input: unknown,
  correlationId: string,
): Promise<z.output<typeof consumeDef.output>> {
  const parsed = consumeDef.input.safeParse(input);
  if (!parsed.success) throw refuse("VALIDATION_FAILED");
  const { purpose, refType, idempotencyKey } = parsed.data;
  const userId = parsed.data.userId.toLowerCase();
  const refId = parsed.data.refId.toLowerCase();
  let kept: KeptConsumption;
  try {
    kept = await deps.pinStore.transaction(async (tx) => {
      const stored = await tx.findConsumption(userId, idempotencyKey);
      if (stored !== undefined) return stored;
      const consumed = await tx.endRefLinks(userId, purpose, refType, refId, false);
      await tx.insertConsumption({ userId, idempotencyKey, purpose, refType, refId, consumed });
      return { refId, consumed };
    });
  } catch (error) {
    if (!isConsumptionKeyTaken(error)) throw error;
    const stored = await deps.pinStore.transaction(
      (tx) => tx.findConsumption(userId, idempotencyKey),
      "read",
    );
    if (stored === undefined) throw invariant("INTERNAL_ERROR", "a taken consume key has no row");
    kept = stored;
  }
  if (kept.refId !== refId) {
    deps.logger(correlationId).warn("consume_key_ref_mismatch", {
      userId,
      storedRefId: kept.refId,
      refId,
    });
  }
  return { consumed: kept.consumed };
}
