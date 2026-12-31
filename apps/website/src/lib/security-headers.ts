/**
 * The website's security headers (docs/SECURITY.md "Strict security headers on web apps";
 * apps/website/CLAUDE.md "Security headers"; D-060 HSTS; D-066 nonce reading).
 *
 * The CSP has no 'unsafe-inline' and no 'unsafe-eval' in production. Next.js puts small bootstrap
 * scripts inline in every page; they run only under a nonce made for each request (D-066), and
 * 'strict-dynamic' lets the scripts they load run. Styles are external files only: Astryx's
 * prebuilt astryx.css and the built Hey Dovo theme are stylesheets served from 'self', and the
 * built theme makes Astryx skip its runtime <style> injection, so style-src needs nothing else.
 *
 * Who sets what: src/middleware.ts puts the page CSP (with its nonce) and the static headers on
 * every page; worker.ts wraps OpenNext's Worker and puts the static headers, plus NON_HTML_CSP or
 * FALLBACK_HTML_CSP where a response has no CSP, on every response the Worker sends; and
 * public/_headers does the same for the static files Cloudflare serves without the Worker.
 */

export interface CspOptions {
  /** Base64 nonce made for this request. */
  nonce: string;
  /** `next dev` only: React's dev build needs eval, and the dev server injects <style> and a websocket. */
  dev?: boolean;
  cinema?: boolean;
}

/**
 * Cloudflare Web Analytics (cookieless). With 'strict-dynamic', browsers that support it (CSP
 * level 3) ignore host sources in script-src: the beacon's <script> tag carries the page's nonce
 * to run (src/components/AnalyticsBeacon.tsx, off until a site token is configured). The host stays
 * listed only as the fallback for CSP level 2 browsers, which ignore 'strict-dynamic' instead.
 */
export const ANALYTICS_SCRIPT_ORIGIN = "https://static.cloudflareinsights.com";
export const ANALYTICS_REPORT_ORIGIN = "https://cloudflareinsights.com";

/** For responses that are not HTML pages (data, files, errors): nothing may load or frame them. */
export const NON_HTML_CSP = "default-src 'none'; frame-ancestors 'none'";

/**
 * For an HTML response that reached the Worker without the middleware's CSP (it should not
 * happen): the page may still show, with its own stylesheets, images and fonts, but no script runs.
 */
export const FALLBACK_HTML_CSP =
  "default-src 'self'; script-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
  "connect-src 'none'; worker-src 'none'; frame-src 'none'; media-src 'none'; object-src 'none'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const NONCE_PATTERN = /^[A-Za-z0-9+/]{16,}={0,2}$/;

export function buildCsp({ nonce, dev = false, cinema = false }: CspOptions): string {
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
      ANALYTICS_SCRIPT_ORIGIN,
      ...(dev ? ["'unsafe-eval'"] : []),
    ],
    ["style-src", "'self'", ...(dev ? ["'unsafe-inline'"] : [])],
    ["img-src", "'self'", "data:"],
    ["font-src", "'self'"],
    ["connect-src", "'self'", ANALYTICS_REPORT_ORIGIN, ...(dev ? ["ws:"] : [])],
    // No service worker, ever (apps/website/CLAUDE.md "Hostnames").
    ["worker-src", "'none'"],
    // Allow same-origin video only on the two film preview pages.
    ["frame-src", "'none'"],
    ["media-src", cinema ? "'self'" : "'none'"],
    ["frame-ancestors", "'none'"],
    ["base-uri", "'none'"],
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
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
});

/** A fresh nonce: 16 random bytes, base64. */
export function createNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * The staging hostname (D-066). Its static files are kept out of search engines by hostname in
 * `public/_headers`, since they never reach the Worker that adds `X-Robots-Tag` to everything
 * else outside production (src/worker/secure-worker.ts).
 */
export const STAGING_ORIGIN = "https://www-staging.heydovo.com";

/**
 * Muse's official mark (docs/design/website/brand/README.md), served unaltered: an SVG image with
 * no script, whose gradient stops carry their colours in `style` attributes as well as in
 * presentation attributes. This one file's CSP allows those inline styles and nothing else; every
 * other static file keeps NON_HTML_CSP.
 */
export const MUSE_MARK_PATH = "/images/muse-mark.svg";
export const MUSE_MARK_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";

/**
 * The `public/_headers` file Cloudflare applies to static assets (which never reach the Worker):
 * the static headers, and NON_HTML_CSP since no static file is a page; for Muse's mark alone,
 * MUSE_MARK_CSP (rules apply in file order: its rule comes after `/*` and detaches that CSP first,
 * or the two would be joined and both enforced); and on the staging hostname
 * `X-Robots-Tag: noindex, nofollow` (absolute-URL rules are matched on the request's host). A unit
 * test keeps the committed file equal to this.
 */
export function staticAssetHeadersFile(): string {
  const headers = { ...STATIC_SECURITY_HEADERS, "Content-Security-Policy": NON_HTML_CSP };
  const lines = Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`);
  return [
    "# Generated from src/lib/security-headers.ts (staticAssetHeadersFile); test/security-headers.test.ts checks it.",
    "/*",
    ...lines,
    "",
    MUSE_MARK_PATH,
    "  ! Content-Security-Policy",
    `  Content-Security-Policy: ${MUSE_MARK_CSP}`,
    "",
    // Content-hashed file names: a new build gets new names, so a year's cache is safe.
    "/_next/static/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
    `${STAGING_ORIGIN}/*`,
    "  X-Robots-Tag: noindex, nofollow",
    "",
  ].join("\n");
}
