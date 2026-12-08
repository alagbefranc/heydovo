/**
 * The vendor portal's security headers (docs/SECURITY.md "Strict security headers on web apps",
 * D-167): the secure pages' policy (apps/secure-pages/src/lib/security-headers.ts) without Stripe.
 *
 * No 'unsafe-inline' and no 'unsafe-eval' in production. Next.js puts small bootstrap scripts
 * inline; they run only under a nonce made for each request (D-066's reading, used by the website
 * and the secure pages, extended to the portal by D-167), and 'strict-dynamic' lets the scripts they
 * load run, Turnstile's included. Styles are external files only. The browser calls only this
 * origin: the portal's Worker talks to Supabase Auth and api-gateway (src/worker/portal-worker.ts),
 * so no token ever reaches the page's scripts. No service worker (docs/SECURITY.md).
 */

export const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

/** The Turnstile script, loaded on demand by src/lib/turnstile.ts. */
export const TURNSTILE_SCRIPT = `${TURNSTILE_ORIGIN}/turnstile/v0/api.js?render=explicit`;

export interface CspOptions {
  /** Base64 nonce made for this request. */
  nonce: string;
  /** `next dev` only: React's dev build needs eval, and the dev server injects <style> and a websocket. */
  dev?: boolean;
}

/** For responses that are not HTML pages: nothing may load or frame them. */
export const NON_HTML_CSP = "default-src 'none'; frame-ancestors 'none'";

/** For an HTML response that reached the Worker without the middleware's CSP: no script runs. */
export const FALLBACK_HTML_CSP =
  "default-src 'self'; script-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
  "connect-src 'none'; worker-src 'none'; frame-src 'none'; media-src 'none'; object-src 'none'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const NONCE_PATTERN = /^[A-Za-z0-9+/]{16,}={0,2}$/;

export function buildCsp({ nonce, dev = false }: CspOptions): string {
  if (!NONCE_PATTERN.test(nonce)) {
    throw new Error("CSP nonce must be base64 of at least 12 random bytes");
  }
  const directives: [string, ...string[]][] = [
    ["default-src", "'self'"],
    [
      "script-src",
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      TURNSTILE_ORIGIN,
      ...(dev ? ["'unsafe-eval'"] : []),
    ],
    ["style-src", "'self'", ...(dev ? ["'unsafe-inline'"] : [])],
    // data: for the authenticator QR code Supabase returns as an SVG data URI (slice 8, sign-up).
    ["img-src", "'self'", "data:"],
    ["font-src", "'self'"],
    ["connect-src", "'self'", TURNSTILE_ORIGIN, ...(dev ? ["ws:"] : [])],
    ["worker-src", "'none'"],
    ["frame-src", TURNSTILE_ORIGIN],
    ["media-src", "'none'"],
    ["frame-ancestors", "'none'"],
    ["base-uri", "'none'"],
    // Every action is a fetch to this origin; no HTML form is ever submitted.
    ["form-action", "'none'"],
    ["object-src", "'none'"],
  ];
  return directives.map((parts) => parts.join(" ")).join("; ");
}

/** Headers that are the same on every response, pages and static files alike. */
export const STATIC_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  // One year, subdomains, no preload (D-060).
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy":
    "camera=(), microphone=(), geolocation=(), payment=(), " +
    "publickey-credentials-get=(), publickey-credentials-create=()",
  "Cross-Origin-Opener-Policy": "same-origin",
});

/** On every page and API answer: a signed-in page is personal, so nothing stores or indexes it. */
export const PAGE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Cache-Control": "no-store, no-transform",
  "X-Robots-Tag": "noindex, nofollow",
});

/** A fresh nonce: 16 random bytes, base64. */
export function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
