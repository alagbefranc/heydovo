import type {
  LinkPurpose,
  Locale,
  OrderStatus,
  OtpPurpose as OtpPurposeSchema,
} from "@heydovo/contracts";
import type { z } from "zod";

type OtpPurpose = z.infer<typeof OtpPurposeSchema>;

/**
 * The secure pages' rules that are not React: which page a link opens, which state an error
 * leads to, and what a PIN, a code or an amount looks like. Kept pure so they are unit-tested.
 */

export type PageKind =
  | "setup"
  | "approve"
  | "reset"
  | "pay"
  | "track"
  | "privacy"
  | "not_me"
  | "unfreeze"
  | "muse"
  | "clients"
  | "vendor_action"
  | "factor"
  | "factor_cancel"
  | "factor_undo"
  | "email_confirm"
  | "retired"
  | "vault"
  | "final_price"
  | "late_cancel"
  | "invalid";

/** Every link purpose, by the page it opens (a test keeps it complete against the contracts). */
export const PAGE_FOR_PURPOSE: Readonly<Record<LinkPurpose, PageKind>> = {
  setup: "setup",
  pin_approve: "approve",
  pin_reset: "reset",
  // D-089: no prepaid wallet, so no top-up; an old link says so (docs/overnight D9).
  topup: "retired",
  pay_link: "pay",
  track: "track",
  privacy: "privacy",
  not_me: "not_me",
  unfreeze: "unfreeze",
  muse_link: "muse",
  clients: "clients",
  vendor_action: "vendor_action",
  // Never texted: only `setPin`'s answer on the setup page carries it (D-093 item 1).
  passkey_register: "invalid",
  email_confirm: "email_confirm",
  factor: "factor",
  factor_cancel: "factor_cancel",
  factor_undo: "factor_undo",
  // D-156: the customer's saved cards and Dovo Points, behind the PIN.
  vault: "vault",
  // D-166 items 17, 18: a booking's final price (approve or decline) and its late cancel (the PIN).
  final_price: "final_price",
  late_cancel: "late_cancel",
};

/** A full-page state instead of the page's own steps. */
export type FailureState =
  | "expired"
  | "used"
  | "invalid"
  | "frozen"
  | "locked"
  | "reset_required"
  | "reset_hold"
  | "blocked"
  | "slow_down"
  | "retry"
  | "unchecked"
  | "check_silent"
  | "vault_closed";

const TOKEN_PATH = /^\/l\/([A-Za-z0-9_-]{43})\/?$/;

/** The link token from the page's path, or null for anything malformed (shown as invalid). */
export function tokenFromPath(pathname: string): string | null {
  return TOKEN_PATH.exec(pathname)?.[1] ?? null;
}

/**
 * The setup page's PIN step (D-147): a new PIN, twice, only when none is set; otherwise the
 * existing PIN, once (a person who stopped partway and got a new setup link). A setup link never
 * replaces a PIN; a locked or reset-required one is refused by the service with its own state.
 */
export function setupPinStep(
  pinState: "ok" | "locked" | "reset_required" | "not_set",
): "new" | "existing" {
  return pinState === "not_set" ? "new" : "existing";
}

/**
 * What the approve page and the Vault show first: the PIN pad only while the PIN can be used (a
 * lock keeps the Vault closed until the reset, D-156 item 6), and the Vault only while its page is
 * on (`vaultPage`, D-156 owner amendment 2026-12-07, item 4).
 */
export function entryState(
  view: {
    purpose: LinkPurpose;
    pinState: "ok" | "locked" | "reset_required" | "not_set";
  },
  vaultPage: boolean,
): "page" | "locked" | "reset_required" | "vault_closed" {
  // A late cancel asks for the PIN (D-079); a final price never refuses on the PIN's state, so the
  // customer can always decline (D-169 item 13).
  if (view.purpose !== "pin_approve" && view.purpose !== "vault" && view.purpose !== "late_cancel")
    return "page";
  // The Vault page off (src/lib/vault-page.ts): closed before any PIN state, so nothing asks for or
  // speaks of a PIN.
  if (view.purpose === "vault" && !vaultPage) return "vault_closed";
  if (view.pinState === "locked") return "locked";
  if (view.pinState === "reset_required") return "reset_required";
  return "page";
}

const FAILURE: Readonly<Record<string, FailureState>> = {
  LINK_EXPIRED: "expired",
  LINK_USED: "used",
  LINK_INVALID: "invalid",
  NOT_FOUND: "invalid",
  ACCOUNT_FROZEN: "frozen",
  PIN_LOCKED: "locked",
  PIN_RESET_REQUIRED: "reset_required",
  PIN_RESET_HOLD: "reset_hold",
  BLOCKED: "blocked",
  RATE_LIMITED: "slow_down",
  OTP_SEND_LIMIT: "slow_down",
  // Turnstile (D-262): the box was not ticked or Cloudflare refused, or it never answered at all.
  TURNSTILE: "unchecked",
  TURNSTILE_FAILED: "unchecked",
  TURNSTILE_SILENT: "check_silent",
};

/**
 * The texted code a link's page asks for (auth-security's LINK_OTP_PURPOSE): its own purpose, or
 * `reverify` for the first-spend re-check and the factor page (D-097 item 1). Undefined for a
 * link that never takes a code: the page then shows "try again" rather than send a guessed purpose.
 */
const OTP_PURPOSE: Partial<Record<LinkPurpose, OtpPurpose>> = {
  setup: "setup",
  pin_reset: "pin_reset",
  muse_link: "muse_link",
  privacy: "privacy",
  unfreeze: "unfreeze",
  pin_approve: "reverify",
  factor: "reverify",
  // D-166: a final-price PIN would take the first-spend code as pin_approve does; bookings are
  // link-only (D-184 item 2), so the page never asks for the PIN today.
  final_price: "reverify",
};

export function otpPurposeFor(purpose: LinkPurpose): OtpPurpose | undefined {
  return OTP_PURPOSE[purpose];
}

/**
 * The amount a PIN or a checkout may go ahead for (golden rule 8): the order's total, only while
 * the order awaits payment and the total is the amount the link was made for. Anything else (a
 * changed total, no amount, an order that moved on) is null: the page refuses instead of
 * approving an amount it did not show.
 */
export function approvableAmount(
  order: { status: string; totals?: { totalCents: number } | undefined },
  linkAmountCents: number | undefined,
): number | null {
  const awaiting: OrderStatus = "AWAITING_PAYMENT";
  if (order.status !== awaiting || order.totals === undefined || linkAmountCents === undefined) {
    return null;
  }
  return order.totals.totalCents === linkAmountCents ? linkAmountCents : null;
}

/**
 * Codes worth trying again from the same step (no answer, no Turnstile token, the gateway busy or
 * rate-limiting): the step stays mounted, so a retry reuses its idempotency key.
 */
const TRANSIENT = new Set([
  "NETWORK",
  "TURNSTILE",
  "TURNSTILE_SILENT",
  "TURNSTILE_FAILED",
  "UNAVAILABLE",
  "INTERNAL_ERROR",
  "RATE_LIMITED",
]);

export function transient(code: string): boolean {
  return TRANSIENT.has(code);
}

/** The full-page state for an error code; anything unknown can be tried again. */
export function failureState(code: string): FailureState {
  return FAILURE[code] ?? "retry";
}

const INLINE = new Set([
  "PIN_INCORRECT",
  "OTP_INCORRECT",
  "OTP_EXPIRED",
  "PIN_WEAK",
  "PIN_MISMATCH",
  "PIN_REUSED",
]);

/** Errors shown beside the field, keeping the person on the step. */
export function inlineError(code: string): boolean {
  return INLINE.has(code);
}

export const validPin = (value: string): boolean => /^\d{4,6}$/.test(value);
export const validOtp = (value: string): boolean => /^\d{6}$/.test(value);

/** ASCII digits only, at most `max` (a pasted "123 456" or "12-34-56" works). */
export function digitsOnly(value: string, max: number): string {
  return value.replace(/[^0-9]/g, "").slice(0, max);
}

const money = new Map<Locale, Intl.NumberFormat>();

/** Integer cents as Canadian dollars: "$14.99" / "14,99 $" (golden rule 11). */
export function formatCad(cents: number, locale: Locale): string {
  if (!Number.isSafeInteger(cents)) throw new RangeError("Money must be integer cents");
  let f = money.get(locale);
  if (f === undefined) {
    f = new Intl.NumberFormat(locale === "fr" ? "fr-CA" : "en-CA", {
      style: "currency",
      currency: "CAD",
      currencyDisplay: "narrowSymbol",
    });
    money.set(locale, f);
  }
  return f.format(cents / 100);
}

/** A UTC time shown in the browser's own time zone. */
export function formatTime(iso: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === "fr" ? "fr-CA" : "en-CA", {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
}

/**
 * The pay-link page sends the browser to Stripe's hosted checkout only (docs/overnight D10): https,
 * that exact host, and no user name, password or port other than the default.
 */
export function isStripeCheckoutUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname === "checkout.stripe.com" &&
      url.username === "" &&
      url.password === "" &&
      url.port === ""
    );
  } catch {
    return false;
  }
}
