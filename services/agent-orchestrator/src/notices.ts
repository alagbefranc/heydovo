import { authSecurityEvents, SETTINGS_DEFAULTS } from "@heydovo/contracts";
import type { Locale } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";

/**
 * PIN notices from auth-security's private lane (D-058; templates of D-158 item 3): `pin.locked`
 * texts the customer a `pin_reset` link our code makes; `pin.reset` tells them the cap that follows
 * a new PIN (D-004, docs/ALGORITHMS.md §7) and when it ends, in their own time. Unlike a status
 * update these name a person, not an order, so they go to that person's conversations
 * (`agent.conversations`). Pure: the caller makes the link and finds the time zone.
 * D-158 item 4: a PIN or payment event over 30 minutes old is never texted (`isStale`).
 */

export const NOTICE_EVENTS = {
  "pin.locked": authSecurityEvents["pin.locked"],
  "pin.reset": authSecurityEvents["pin.reset"],
} as const;

export type NoticeType = keyof typeof NOTICE_EVENTS;

export const isNoticeType = (type: unknown): type is NoticeType =>
  typeof type === "string" && Object.hasOwn(NOTICE_EVENTS, type);

export interface NoticeEvent {
  id: string;
  type: NoticeType;
  correlationId: string;
  occurredAt: string;
  userId: string;
  data: Record<string, unknown>;
}

/** The event checked against its contract; undefined for a type that is not a notice. */
export function parseNotice(body: unknown): NoticeEvent | { invalid: string[] } | undefined {
  const type = (body as { type?: unknown } | null)?.type;
  if (!isNoticeType(type)) return undefined;
  const parsed = parseEvent(NOTICE_EVENTS[type] as never, body);
  if (!parsed.ok) return { invalid: parsed.fields };
  const event = parsed.event as unknown as {
    id: string;
    correlationId: string;
    occurredAt: string;
    data: Record<string, unknown>;
  };
  return {
    id: event.id,
    type,
    correlationId: event.correlationId,
    occurredAt: event.occurredAt,
    userId: event.data["userId"] as string,
    data: event.data,
  };
}

/** D-158 item 4: how old a PIN or payment event may be and still be texted. */
export const STALE_AFTER_MS = 30 * 60_000;

/** How far ahead of our clock an event's time may be: our services share one clock. */
const SKEW_MS = 5 * 60_000;

/**
 * Over 30 minutes old, or over 5 minutes ahead (a time no service of ours writes); a time that
 * cannot be read counts as stale (nothing fails open).
 */
export function isStale(occurredAt: string, now: number): boolean {
  const at = Date.parse(occurredAt);
  return !Number.isFinite(at) || now - at > STALE_AFTER_MS || at - now > SKEW_MS;
}

/** The PIN-reset cap auth-security applies (its own settings are the contract's defaults). */
export const RESET_CAP_CENTS = SETTINGS_DEFAULTS.pinResetCooldownCents;

/** The cap's length after a reset, as auth-security applies it (the contract's default too). */
const COOLDOWN_MS = SETTINGS_DEFAULTS.pinResetCooldownHours * 3_600_000;

/**
 * `pin.reset`'s hold is the cap alone: it ends within the cooldown (and 10 minutes) of the reset.
 * After a SIM change auth-security blocks PIN payments first and starts the cap when that block
 * ends (its src/pins.ts), so the end is later: then the text, which says PIN payments are limited
 * rather than blocked, would be wrong, and nothing is said (docs/PENDING.md, the hold's kind).
 */
export function capOnly(occurredAt: string, until: string | undefined): boolean {
  const end = until === undefined ? Number.NaN : Date.parse(until);
  const at = Date.parse(occurredAt);
  return Number.isFinite(end) && Number.isFinite(at) && end - at <= COOLDOWN_MS + 10 * 60_000;
}

/** The reset link's whole minutes left, as `pin.locked`'s `expiresMinutes` takes them (1 to 120). */
export function expiresMinutes(expiresAt: string, now: number): number {
  const minutes = Math.floor((Date.parse(expiresAt) - now) / 60_000);
  return Number.isFinite(minutes) ? Math.min(120, Math.max(1, minutes)) : 1;
}

/**
 * The `pin.locked` text's key base: the event and a digest of the link's URL. The URL is kept
 * nowhere (docs/SECURITY.md: link tokens hashed at rest), so a retry after a failed send asks
 * auth-security again with the same key, which gives the same link a fresh token (the earlier URL
 * dies); a key of its own lets the gateway send that text rather than drop it as a repeat.
 */
export function linkKeyBase(eventId: string, url: string): Promise<string> {
  return withUrlDigest(`ao-ev-${eventId}`, url);
}

/**
 * `base` with a digest of a secure link's URL (16 hex characters of its SHA-256): a key that
 * changes with the link's token, for the text that carries it (a link's token is stored nowhere).
 */
export async function withUrlDigest(base: string, url: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${base}:${hex.slice(0, 16)}`;
}

/** A reset link still worth texting: at least a minute left (an unreadable time: no). */
export function linkUsable(expiresAt: string, now: number): boolean {
  const end = Date.parse(expiresAt);
  return Number.isFinite(end) && end - now >= 60_000;
}

/**
 * auth-security's refusals of a `pin_reset` link: no link now, nothing texted, the event acked.
 * Expected ones (a live link already, frozen, a cap, a PIN block, and IDEMPOTENCY_KEY_REUSED: a
 * retry's same-key call found the link already used or expired) are a warning; FORBIDDEN (this
 * binding not allowed) and NOT_FOUND (no such person or PIN) mean something is broken, an error.
 * Anything else is undefined: thrown, and the queue retries the event.
 */
const RESET_LINK_REFUSALS: Readonly<Record<string, "warn" | "error">> = {
  CONFLICT: "warn",
  ACCOUNT_FROZEN: "warn",
  RATE_LIMITED: "warn",
  BLOCKED: "warn",
  PIN_LOCKED: "warn",
  PIN_RESET_REQUIRED: "warn",
  PIN_RESET_HOLD: "warn",
  IDEMPOTENCY_KEY_REUSED: "warn",
  FORBIDDEN: "error",
  NOT_FOUND: "error",
};

export function resetLinkRefusal(code: string): "warn" | "error" | undefined {
  return Object.hasOwn(RESET_LINK_REFUSALS, code) ? RESET_LINK_REFUSALS[code] : undefined;
}

/** Plain spaces only: a narrow or no-break space would make the SMS UCS-2 and say nothing more. */
const plain = (text: string) => text.replace(/[\u00a0\u202f\u2009]/g, " ");

/** The calendar day of `at` in `zone`, as YYYY-MM-DD. */
const dayIn = (at: number, zone: string) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(at));

/** The day after a YYYY-MM-DD day. */
const nextDay = (day: string) => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
};

/** The time of `iso` in `zone`: "3:42 p.m.", "15 h 42". */
export const clock = (iso: string, zone: string, locale: Locale) =>
  plain(
    new Intl.DateTimeFormat(locale === "fr" ? "fr-CA" : "en-CA", {
      timeZone: zone,
      hour: "numeric",
      minute: "2-digit",
    }).format(Date.parse(iso)),
  );

/** The day of `iso` in `zone` when it is not today: "tomorrow" / "demain", or "Thu, Dec 10". */
export function dayWord(
  iso: string,
  zone: string,
  locale: Locale,
  now: number,
): string | undefined {
  const at = Date.parse(iso);
  const target = dayIn(at, zone);
  const today = dayIn(now, zone);
  if (target === today) return undefined;
  if (target === nextDay(today)) return locale === "fr" ? "demain" : "tomorrow";
  return plain(
    new Intl.DateTimeFormat(locale === "fr" ? "fr-CA" : "en-CA", {
      timeZone: zone,
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(at),
  );
}

/**
 * When the cap ends, in the customer's own time and words: "3:42 p.m. tomorrow",
 * "demain à 15 h 42", or the day ("Thu, Dec 10, 3:42 p.m."). Today and tomorrow are the
 * customer's own days, not UTC's.
 */
export function untilLabel(iso: string, zone: string, locale: Locale, now: number): string {
  const time = clock(iso, zone, locale);
  const day = dayWord(iso, zone, locale, now);
  if (day === undefined) return locale === "fr" ? `aujourd'hui à ${time}` : `${time} today`;
  if (day === "tomorrow") return `${time} tomorrow`;
  return locale === "fr" ? `${day} à ${time}` : `${day}, ${time}`;
}

/**
 * `pin.reset_hold`'s variables, or undefined when there is nothing true to say: no end, an end
 * already past, no time zone to say it in (no address yet), or no cap.
 */
export function resetHoldVars(
  spendHoldUntil: string | undefined,
  zone: string | undefined,
  locale: Locale,
  now: number,
  capCents: number,
): { capCents: number; until: string } | undefined {
  if (spendHoldUntil === undefined || zone === undefined || capCents <= 0) return undefined;
  const end = Date.parse(spendHoldUntil);
  if (!Number.isFinite(end) || end <= now) return undefined;
  return { capCents, until: untilLabel(spendHoldUntil, zone, locale, now) };
}
