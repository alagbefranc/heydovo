/**
 * The portal's session (D-167): Supabase's tokens live only in cookies the portal's Worker sets,
 * never in the page's scripts. Every cookie is `__Host-` (Secure, Path=/, no Domain: this host
 * only), HttpOnly (no script reads it), SameSite=Strict (never sent on a request another site
 * starts). The Origin check below is the CSRF defence on every state-changing request, on top of
 * SameSite.
 */

export const COOKIES = {
  /** The AAL2 access token (1 h). */
  access: "__Host-vp-at",
  /**
   * The refresh token and the idle deadline (`<epoch s>.<token>`): its 12 h life, renewed by every
   * call the person makes (never by background polling), is the idle sign-out.
   */
  refresh: "__Host-vp-rt",
  /** Between the password and the code: the AAL1 tokens and the factor, 5 minutes. */
  pending: "__Host-vp-mfa",
  /**
   * Setting up the authenticator (sign-up, D-203): the AAL1 tokens of an account with no factor
   * yet, and the factor once started, 15 minutes. Never a session: `/api/*` does not read it.
   */
  enrol: "__Host-vp-en",
  /** "Signed in on this browser before", so a lapsed session says why (12 h idle). */
  seen: "__Host-vp-was",
} as const;

export const ACCESS_MAX_AGE_S = 3_600;
export const IDLE_MAX_AGE_S = 12 * 3_600;
export const PENDING_MAX_AGE_S = 5 * 60;
/** Long enough to install an authenticator app and scan the code. */
export const ENROL_MAX_AGE_S = 15 * 60;
export const SEEN_MAX_AGE_S = 30 * 24 * 3_600;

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
export const idleDeadline = (): number => nowS() + IDLE_MAX_AGE_S;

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
  /** When the newest authenticator code of this session was accepted (`amr`, epoch seconds). */
  twoFactorAt?: number;
  /** Whether `app_metadata` names a store or a role (vendor-service writes both, docs/AUTH.md §3). */
  store: boolean;
  /** `app_metadata.vendor_role` (owner, manager or staff), when it is a word. */
  role?: string;
}

/**
 * The claims the Worker needs from a token (whether it is AAL2, when it expires, the person's
 * role). The signature is not checked here: a token comes straight from Supabase over TLS or from
 * its own cookie, and api-gateway (through auth-security) checks every one it is sent.
 */
export function tokenClaims(jwt: string): TokenClaims | null {
  const parts = jwt.split(".");
  if (parts.length !== 3 || parts[1] === undefined) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const payload: unknown = JSON.parse(atob(b64));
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
    if (typeof role === "string") claims.role = role;
    const at = newestCode(p["amr"]);
    if (at !== undefined) claims.twoFactorAt = at;
    return claims;
  } catch {
    return null;
  }
}

/** The newest "totp" time in a token's `amr`, read as auth-security-service's session check does. */
function newestCode(amr: unknown): number | undefined {
  if (!Array.isArray(amr)) return undefined;
  const times = (amr as unknown[]).flatMap((entry) => {
    const { method, timestamp } = (entry ?? {}) as { method?: unknown; timestamp?: unknown };
    return method === "totp" && typeof timestamp === "number" && timestamp > 0 ? [timestamp] : [];
  });
  return times.length === 0 ? undefined : Math.max(...times);
}

/**
 * An account that belongs to no store yet (a sign-up left before its authenticator was set up).
 * Only such an account may set up its first authenticator with the password alone; one that has
 * a store and no authenticator is support's to reset (docs/AUTH.md §3 "Lost 2FA device").
 */
export function hasNoStore(jwt: string): boolean {
  return tokenClaims(jwt)?.store === false;
}

/** Only a two-step (AAL2) session opens the portal (docs/AUTH.md §3). */
export function isAal2(jwt: string): boolean {
  return tokenClaims(jwt)?.aal === "aal2";
}

/** The request comes from a page on this exact origin (scheme, host and port). */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  return origin !== null && origin === new URL(request.url).origin;
}
