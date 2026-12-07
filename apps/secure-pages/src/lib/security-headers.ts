/**
 * The secure pages' security headers (docs/SECURITY.md "Strict security headers on web apps";
 * apps/secure-pages/CLAUDE.md "Rules"; docs/overnight/step-14-decisions.md D1).
 *
 * No 'unsafe-inline' and no 'unsafe-eval' in production. Next.js puts small bootstrap scripts
 * inline; they run only under a nonce made for each request (the website's D-066 reading, used
 * here too), and 'strict-dynamic' lets the scripts they load run, Turnstile's included. Styles are
 * external files only. The browser calls only this origin: the Worker passes `/l/api/*` to
 * api-gateway over its service binding (src/worker/secure-worker.ts); connect-src adds only
 * Turnstile and Stripe's API.
 *
 * Stripe (D-152, D-156; docs/SECURITY.md "Stripe on the pay page and the Vault's add a card"): the
 * pay-link page and the Vault's add a card embed Stripe's Payment Element, so the origins Stripe.js
 * needs are listed (Stripe's integration security guide, "Content Security Policy", Stripe.js): its
 * script, its frames (the card form, 3D Secure on hooks.stripe.com) and its API. The CSP is one for
 * every `/l/` page (the link's purpose is known only in the browser), so what keeps Stripe.js off
 * the PIN, setup and tracking pages is that only those two flows load it, after the tap to pay or
 * the add-a-card PIN (src/lib/stripe.ts, from src/components/PayForm.tsx; tested, and the E2E tests
 * check no other page requests it), and the Vault leaves its card form by loading the link again,
 * so no PIN is typed where Stripe.js ran. Styles stay 'self': Stripe's frames style themselves.
 */

export const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

/** The Turnstile script, loaded on demand by src/lib/turnstile.ts. */
export const TURNSTILE_SCRIPT = `${TURNSTILE_ORIGIN}/turnstile/v0/api.js?render=explicit`;

/** Stripe.js's own origins: its script and the frames it starts (D-152). */
export const STRIPE_JS = ["https://js.stripe.com", "https://*.js.stripe.com"] as const;

/** Stripe's frames: the Payment Element and, for 3D Secure, hooks.stripe.com. */
export const STRIPE_FRAMES = [...STRIPE_JS, "https://hooks.stripe.com"] as const;

/** Stripe's API, which Stripe.js calls with the PaymentIntent's or the SetupIntent's client secret. */
export const STRIPE_API = "https://api.stripe.com";

/** Stripe.js, pinned to the wallet's API version (clover), loaded only by PayForm (pay, add a card). */
export const STRIPE_SCRIPT = "https://js.stripe.com/clover/stripe.js";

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
      ...STRIPE_JS,
      ...(dev ? ["'unsafe-eval'"] : []),
    ],
    ["style-src", "'self'", ...(dev ? ["'unsafe-inline'"] : [])],
    ["img-src", "'self'", "data:"],
    ["font-src", "'self'"],
    ["connect-src", "'self'", TURNSTILE_ORIGIN, STRIPE_API, ...(dev ? ["ws:"] : [])],
    // Never a service worker (apps/secure-pages/CLAUDE.md "Rules").
    ["worker-src", "'none'"],
    ["frame-src", TURNSTILE_ORIGIN, ...STRIPE_FRAMES],
    ["media-src", "'none'"],
    ["frame-ancestors", "'none'"],
    ["base-uri", "'none'"],
    // Every action is a fetch to /l/api; no HTML form is ever submitted.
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
  // The token is in the path: no page ever sends it on as a referrer.
  "Referrer-Policy": "no-referrer",
  // Passkeys (WebAuthn) on this origin only; payments (Apple Pay, Google Pay in Stripe's frames,
  // D-152) for this origin and Stripe.js's; nothing else of the device.
  "Permissions-Policy":
    "camera=(), microphone=(), geolocation=(), " +
    `payment=(self ${STRIPE_JS.map((origin) => `"${origin}"`).join(" ")}), ` +
    "publickey-credentials-get=(self), publickey-credentials-create=(self)",
  "Cross-Origin-Opener-Policy": "same-origin",
});

/** On every page and API answer: a link page is personal, so nothing stores, rewrites or indexes it. */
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
