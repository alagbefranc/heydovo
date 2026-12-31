/**
 * The staff portal's session (D-247), as the vendor portal's (D-167): Supabase's tokens live only
 * in cookies this Worker sets, never in the page's scripts. Every cookie is `__Host-` (Secure,
 * Path=/, no Domain: this host only), HttpOnly (no script reads it), SameSite=Strict (never sent on
 * a request another site starts). The Origin check below is the CSRF defence on every
 * state-changing request, on top of SameSite.
 *
 * Nothing in a cookie is trusted for access: the browser can change or replay any of them. A token
 * is checked by Supabase (the code step) or by api-gateway through auth-security-service (the
 * staff check); the lifetimes that matter are theirs, or read from the signed token itself.
 */

export const COOKIES = {
  /** The AAL2 access token. */
  access: "__Host-ap-at",
  /** The refresh token and the idle deadline, `<epoch s>.<token>`: 30 minutes from the last use. */
  refresh: "__Host-ap-rt",
  /** Between the password and the code: the AAL1 tokens and the factor, 5 minutes. */
  pending: "__Host-ap-mfa",
  /** Setting up the first authenticator: the AAL1 tokens and the factor, 15 minutes. No session. */
  enrol: "__Host-ap-en",
  /** "Signed in on this browser before", so a lapsed session says why. */
  seen: "__Host-ap-was",
  /** What this Worker did last, in one word, for the sign-in page to say (`Said`). */
  said: "__Host-ap-said",
  /** The sessions this browser signed out of (hashes): a late answer never brings one back. */
  ended: "__Host-ap-end",
  /** Set by the bounce page (portal-worker.ts), so an arrival is bounced once at most. */
  bounced: "__Host-ap-b",
} as const;

/**
 * What the sign-in page may say, and only because this Worker did it (never a word from the
 * address, which anyone can write): signed out here and at Supabase, signed out here but Supabase
 * did not say so, signed out here with Supabase not asked (our own limit), 30 minutes without use,
 * too many wrong codes, the session was over, a sign-in step that took too long.
 */
export const SAID = ["out", "out-local", "out-limit", "idle", "codes", "ended", "late"] as const;
export type Said = (typeof SAID)[number];

export const ACCESS_MAX_AGE_S = 3_600;
/**
 * Staff are signed out after 30 minutes without use (docs/AUTH.md §3, D-084 item 3).
 * auth-security-service enforces it (`STAFF_IDLE_MINUTES`); the deadline here and the page's timer
 * are so the person sees it happen.
 */
export const IDLE_S = 30 * 60;
export const PENDING_MAX_AGE_S = 5 * 60;
/** Long enough to install an authenticator app and scan the code. */
export const ENROL_MAX_AGE_S = 15 * 60;
export const SEEN_MAX_AGE_S = 24 * 3_600;
export const SAID_MAX_AGE_S = 60;
/** Past the life of anything a late answer could still set (30 minutes, or an access token's hour). */
export const ENDED_MAX_AGE_S = 3_600;

const ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Strict";
/** RFC 6265 cookie-octets: no space, quote, comma, semicolon or backslash. */
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

export function setCookie(name: string, value: string, maxAgeS: number): string {
  if (!COOKIE_VALUE.test(value)) throw new Error("not a cookie value");
  const [path, ...rest] = ATTRIBUTES.split("; ");
  return [`${name}=${value}`, path, `Max-Age=${String(maxAgeS)}`, ...rest].join("; ");
}

export function clearCookie(name: string): string {
  return setCookie(name, "", 0);
}

const nowS = (): number => Math.floor(Date.now() / 1000);

/** The refresh cookie's value: the idle deadline first, so a rotation can keep it (M2). */
export function refreshCookie(token: string, deadlineS: number): string {
  return setCookie(
    COOKIES.refresh,
    `${String(deadlineS)}.${token}`,
    Math.max(0, deadlineS - nowS()),
  );
}

/** A fresh idle deadline: the person just did something. */
export const idleDeadline = (): number => nowS() + IDLE_S;

/** The refresh token and its idle deadline, or undefined when absent, malformed or past. */
export function readRefresh(
  value: string | undefined,
): { token: string; deadlineS: number } | undefined {
  const m = /^(\d{1,12})\.(.+)$/.exec(value ?? "");
  if (m?.[1] === undefined || m[2] === undefined) return undefined;
  // Never later than a full idle period from now, whatever the cookie says.
  const deadlineS = Math.min(Number(m[1]), idleDeadline());
  return deadlineS > nowS() ? { token: m[2], deadlineS } : undefined;
}

export function readCookies(header: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  if (header === null) return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    cookies.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return cookies;
}

export interface TokenClaims {
  aal?: string;
  exp?: number;
  sessionId?: string;
  email?: string;
  /** When the password was accepted (`amr`, epoch seconds): Supabase's own time, signed by it. */
  passwordAt?: number;
  /** Whether `app_metadata` names a store or a store role (docs/AUTH.md §3). */
  store: boolean;
}

/**
 * The claims this Worker needs from a token. The signature is not checked here: a token comes
 * straight from Supabase over TLS or from its own cookie, and whoever acts on it (Supabase at the
 * code step, api-gateway through auth-security-service after it) checks it.
 */
export function tokenClaims(jwt: string): TokenClaims | null {
  const parts = jwt.split(".");
  if (parts.length !== 3 || parts[1] === undefined) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof payload !== "object" || payload === null) return null;
    const p = payload as Record<string, unknown>;
    const meta: unknown = p["app_metadata"];
    const { vendor_ids: ids, vendor_role: role } =
      typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>) : {};
    // Anything but "absent or empty" counts as a store: an odd shape is never read as "none".
    const none = (v: unknown): boolean =>
      v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
    const claims: TokenClaims = { store: !none(ids) || !none(role) };
    if (typeof p["aal"] === "string") claims.aal = p["aal"];
    if (typeof p["exp"] === "number") claims.exp = p["exp"];
    if (typeof p["session_id"] === "string") claims.sessionId = p["session_id"];
    if (typeof p["email"] === "string") claims.email = p["email"];
    const at = passwordTime(p["amr"]);
    if (at !== undefined) claims.passwordAt = at;
    return claims;
  } catch {
    return null;
  }
}

/** The oldest "password" time in a token's `amr` (Supabase writes one; a refresh keeps it). */
function passwordTime(amr: unknown): number | undefined {
  if (!Array.isArray(amr)) return undefined;
  const times = (amr as unknown[]).flatMap((entry) => {
    const { method, timestamp } = (entry ?? {}) as { method?: unknown; timestamp?: unknown };
    return method === "password" && typeof timestamp === "number" && timestamp > 0
      ? [timestamp]
      : [];
  });
  return times.length === 0 ? undefined : Math.min(...times);
}

/**
 * An account that belongs to no store. Only such an account may set up its first authenticator
 * here with the password alone: a store's authenticator is support's to reset (docs/AUTH.md §3
 * "Lost 2FA device"), and this page must not be a way round that.
 */
export function hasNoStore(jwt: string): boolean {
  return tokenClaims(jwt)?.store === false;
}

/** Only a two-step (AAL2) session is a session here (docs/AUTH.md §3). */
export function isAal2(jwt: string): boolean {
  return tokenClaims(jwt)?.aal === "aal2";
}

/** The request comes from a page on this exact origin (scheme, host and port). */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  return origin !== null && origin === new URL(request.url).origin;
}
