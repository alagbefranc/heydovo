import { authSecurityMethods, LinkToken } from "@heydovo/contracts";
import type { BlockKind, LinkPurpose } from "@heydovo/contracts";
import { z } from "zod";

import { invariant, refuse } from "./refuse";
import type { PinState, PinStateSource, UserProfileSource } from "./sources";
import type { AuthStore, BlockRow, LinkRow } from "./store";
import type { TicketRow } from "./passkey-store";
import type { VendorActionStore, VendorLinkRow } from "./vendor-store";
import { hex } from "./lib/bytes";

/**
 * `resolveLink` (docs/ALGORITHMS.md §8; D-021): what a secure page's link token stands for.
 * - The token is hashed with SHA-256 and looked up by its hash only; the raw token is never
 *   compared, stored or logged. A malformed token, an unknown hash and a purpose the route does not
 *   serve are all LINK_INVALID (one answer, so nothing tells them apart); a used link is LINK_USED
 *   (`track` is the one purpose used more than once); a link past its expiry is LINK_EXPIRED.
 * - `otpRequired` (docs/AUTH.md §2, §5, ALGORITHMS §7, D-080 item 5): set on the link when it was
 *   created; always for `setup` (the phone is verified by OTP), `muse_link` (OTP then PIN),
 *   `privacy` (a privacy request or closing an account) and `unfreeze` (its route is
 *   `stepUp: "otp"`: link, one-time code, then the PIN, D-059); and on a `pin_approve`
 *   link before the first spend after 90 days without activity, after a PIN exposure, after a
 *   PIN reset (a `post_reset_cap` or `inactive_reset` block set since the last spend) or after a
 *   SIM-change block ended (lifted or past its `until`) since the last spend. Without PIN state
 *   (no `pins` row for the user, src/sources.ts) a `pin_approve` link always needs the code: fail
 *   closed. `verifyPin` (src/pins.ts) applies the same rule before it hashes.
 * - `otpVerifiedAt` is the link's own record of a verified code.
 * - The output is checked against the contract before it leaves; the page sees only `LinkView`
 *   (api-gateway trims it, `pageOutput`).
 */

const resolveLinkDef = authSecurityMethods.resolveLink;
type ResolveLinkOutput = z.output<typeof resolveLinkDef.output>;

const proof = resolveLinkDef.web?.proof;
/** The purposes the `resolveLink` route serves (packages/contracts). */
export const RESOLVABLE_PURPOSES: ReadonlySet<string> = new Set<string>(
  proof?.kind === "link" ? proof.purposes : [],
);

/**
 * Purposes whose page always asks for a one-time code first: setup verifies the phone (AUTH.md §2),
 * Muse linking is OTP then PIN (§5), a privacy request or closing an account. Unfreezing asks for
 * it unless a passkey counts (D-093 item 2: the passkey replaces the texted code).
 */
const OTP_ALWAYS: ReadonlySet<LinkPurpose> = new Set<LinkPurpose>([
  "setup",
  "muse_link",
  "privacy",
  "factor",
]);
/** Purposes whose action is a wallet spend: the first-spend rules apply (AUTH.md §2). */
const SPEND_PURPOSES: ReadonlySet<LinkPurpose> = new Set<LinkPurpose>(["pin_approve"]);

export const INACTIVE_DAYS = 90;
const INACTIVE_MS = INACTIVE_DAYS * 24 * 60 * 60_000;
/**
 * The block kinds the first-spend rules read, asked for by kind (newest first), so unrelated
 * blocks can never push a reset or a SIM-change block out of the window read.
 */
const FIRST_SPEND_KINDS: readonly BlockKind[] = ["inactive_reset", "post_reset_cap", "sim_change"];
const BLOCKS_READ = 50;

const ResolveInput = z.strictObject({ token: LinkToken });

export interface LinkDeps {
  store: AuthStore;
  /** Slice 5: vendor action links live in their own table (src/vendor-actions.ts). */
  vendorActions?: VendorActionStore;
  /**
   * Slice 6 (D-093): passkey registration tickets (their own table) and whether a passkey counts
   * for a person, which decides an `unfreeze` link's code (src/passkeys.ts `passkeyLinkSource`).
   */
  passkeyLinks?: PasskeyLinkSource;
  pinStates: PinStateSource;
  profiles: UserProfileSource;
  now: () => number;
}

export interface PasskeyLinkSource {
  findTicketByHash(tokenHash: string): Promise<TicketRow | undefined>;
  hasCountingPasskey(userId: string): Promise<boolean>;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return hex(digest);
}

const isPurpose = (value: string): value is LinkPurpose => RESOLVABLE_PURPOSES.has(value);

function blockEndedAt(block: BlockRow, now: number): number | undefined {
  if (block.liftedAt !== undefined) return block.liftedAt.getTime();
  if (block.until !== undefined && block.until.getTime() <= now) return block.until.getTime();
  return undefined;
}

/** The first-spend rules (AUTH.md §2, ALGORITHMS §7). */
async function spendNeedsOtp(
  deps: LinkDeps,
  userId: string,
  pin: PinState | undefined,
): Promise<boolean> {
  if (pin === undefined) return true;
  if (pin.exposureOtpPending) return true;
  const now = deps.now();
  if (pin.lastActivityAt === undefined || now - pin.lastActivityAt.getTime() >= INACTIVE_MS) {
    return true;
  }
  const lastSpend = pin.lastSpendAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  const blocks = await deps.store.listBlocksOfKinds("user", userId, FIRST_SPEND_KINDS, BLOCKS_READ);
  return blocks.some((block) => {
    if (block.kind === "post_reset_cap" || block.kind === "inactive_reset") {
      return block.setAt.getTime() > lastSpend;
    }
    if (block.kind === "sim_change") {
      const ended = blockEndedAt(block, now);
      return ended !== undefined && ended > lastSpend;
    }
    return false;
  });
}

/**
 * How long a verified code counts on a `final_price` page (D-170): the link lives 24 hours, so a
 * code typed hours earlier no longer stands for the person approving the extra now.
 */
export const FINAL_PRICE_CODE_MINUTES = 10;

/** The link's verified code, if it still counts: on `final_price`, only within the last 10 minutes. */
export function liveOtpVerifiedAt(
  link: Pick<LinkRow, "purpose" | "otpVerifiedAt">,
  now: number,
): Date | undefined {
  const at = link.otpVerifiedAt;
  if (at === undefined || link.purpose !== "final_price") return at;
  return now - at.getTime() <= FINAL_PRICE_CODE_MINUTES * 60_000 ? at : undefined;
}

export async function otpRequiredFor(
  deps: LinkDeps,
  link: LinkRow & { purpose: LinkPurpose },
  pin: PinState | undefined,
): Promise<boolean> {
  if (link.otpRequired || OTP_ALWAYS.has(link.purpose)) return true;
  if (link.purpose === "unfreeze") {
    // Without the source nothing says a passkey counts: the code, the stricter answer.
    return !((await deps.passkeyLinks?.hasCountingPasskey(link.userId)) ?? false);
  }
  // A final price's PIN is a spend only when the price is higher (D-166, D-169 M1): with no extra
  // the page takes no PIN, so no code either. A late cancel never asks for it (D-169 L5).
  const spends =
    SPEND_PURPOSES.has(link.purpose) ||
    (link.purpose === "final_price" && link.amountCents !== undefined);
  if (spends) return spendNeedsOtp(deps, link.userId, pin);
  return false;
}

export async function resolveLink(
  deps: LinkDeps,
  input: unknown,
  correlationId: string,
): Promise<ResolveLinkOutput> {
  const parsed = ResolveInput.safeParse(input);
  if (!parsed.success) throw refuse("LINK_INVALID");

  const tokenHash = await sha256Hex(parsed.data.token);
  const row = await deps.store.findLinkByTokenHash(tokenHash);
  if (row === undefined) {
    const vendorLink = await deps.vendorActions?.findVendorLinkByHash(tokenHash);
    if (vendorLink !== undefined) return vendorLinkView(deps, vendorLink);
    const ticket = await deps.passkeyLinks?.findTicketByHash(tokenHash);
    if (ticket !== undefined) return ticketView(deps, ticket, correlationId);
  }
  // A vendor action link lives only in its own table (0011): one in `secure_links` is not one.
  if (
    row === undefined ||
    !isPurpose(row.purpose) ||
    row.purpose === "vendor_action" ||
    row.purpose === "passkey_register"
  ) {
    throw refuse("LINK_INVALID");
  }
  const link = { ...row, purpose: row.purpose };
  if (link.usedAt !== undefined && link.purpose !== "track") throw refuse("LINK_USED");
  if (link.expiresAt.getTime() <= deps.now()) throw refuse("LINK_EXPIRED");

  const pin = await deps.pinStates.get(link.userId);
  const otpRequired = await otpRequiredFor(deps, link, pin);
  const otpVerifiedAt = liveOtpVerifiedAt(link, deps.now());
  const profile = await deps.profiles.get(link.userId, correlationId);

  const output = resolveLinkDef.output.safeParse({
    purpose: link.purpose,
    // Display only. Until user-service answers (step 7), English and no first name [CONFIRM].
    locale: profile?.locale ?? "en",
    ...(profile?.firstName === undefined ? {} : { firstName: profile.firstName }),
    ...(link.amountCents === undefined ? {} : { amountCents: link.amountCents }),
    // D-169 M2: the final-price page compares it with `getFinalQuote`'s (a hash, not a secret).
    ...(link.purpose === "final_price" && link.summaryHash !== undefined
      ? { summaryHash: link.summaryHash }
      : {}),
    expiresAt: link.expiresAt.toISOString(),
    pinState: pin?.state ?? "not_set",
    linkId: link.id,
    otpRequired,
    ...(otpVerifiedAt === undefined ? {} : { otpVerifiedAt: otpVerifiedAt.toISOString() }),
    userId: link.userId,
    ...(link.refType === undefined ? {} : { refType: link.refType }),
    ...(link.refId === undefined ? {} : { refId: link.refId }),
  });
  if (!output.success) throw invariant("INTERNAL_ERROR", "output fails the contract");
  return output.data;
}

/**
 * The passkey registration ticket's page (D-093 item 1): the setup page right after the PIN. Never
 * texted, so no code; its own table, so a `secure_links` row can never claim this purpose. It
 * gives one passkey and one email (D-096 item 2), so it is used up only once both are used; each
 * method checks its own use (`liveTicket`, `liveEmailTicket`).
 */
async function ticketView(
  deps: LinkDeps,
  ticket: TicketRow,
  correlationId: string,
): Promise<ResolveLinkOutput> {
  if (ticket.usedAt !== undefined && ticket.emailUsedAt !== undefined) throw refuse("LINK_USED");
  if (ticket.expiresAt.getTime() <= deps.now()) throw refuse("LINK_EXPIRED");
  const pin = await deps.pinStates.get(ticket.userId);
  const profile = await deps.profiles.get(ticket.userId, correlationId);
  const output = resolveLinkDef.output.safeParse({
    purpose: "passkey_register",
    locale: profile?.locale ?? "en",
    ...(profile?.firstName === undefined ? {} : { firstName: profile.firstName }),
    expiresAt: ticket.expiresAt.toISOString(),
    pinState: pin?.state ?? "not_set",
    linkId: ticket.id,
    otpRequired: false,
    userId: ticket.userId,
  });
  if (!output.success) throw invariant("INTERNAL_ERROR", "output fails the contract");
  return output.data;
}

/**
 * A vendor action link's page (D-081 A1): opening it does nothing. The staff member is the
 * subject (`userId`, which the gateway counts requests against), the order the ref of a ready
 * link; no one-time code and no PIN (`not_set`); English until the page's wording is set (step 14).
 */
function vendorLinkView(deps: LinkDeps, link: VendorLinkRow): ResolveLinkOutput {
  if (link.usedAt !== undefined) throw refuse("LINK_USED");
  if (link.expiresAt.getTime() <= deps.now()) throw refuse("LINK_EXPIRED");
  const output = resolveLinkDef.output.safeParse({
    purpose: "vendor_action",
    // The page's words (D-090): display text the link's creator passed, never authority.
    locale: link.locale,
    vendorAction: {
      action: link.action,
      ...(link.orderRef === undefined ? {} : { orderRef: link.orderRef }),
      storeName: link.storeName,
    },
    expiresAt: link.expiresAt.toISOString(),
    pinState: "not_set",
    linkId: link.id,
    otpRequired: false,
    userId: link.staffId,
    ...(link.orderId === undefined ? {} : { refType: "order", refId: link.orderId }),
  });
  if (!output.success) throw invariant("INTERNAL_ERROR", "output fails the contract");
  return output.data;
}
