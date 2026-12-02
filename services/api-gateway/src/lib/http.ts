import { CORRELATION_HEADER } from "./correlation";

/**
 * Headers on every response the gateway sends, errors and preflights included (docs/SECURITY.md,
 * Platform: HSTS for a year with includeSubDomains and no preload, nosniff, X-Frame-Options DENY,
 * Referrer-Policy no-referrer, a minimal Permissions-Policy, D-060). The API serves JSON only, so
 * its CSP allows nothing at all, and nothing it answers may be cached (docs/SYSTEM_DESIGN.md
 * point 2: routes that handle personal data send `no-store`).
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  "cross-origin-resource-policy": "same-site",
  "permissions-policy":
    "accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()",
  "referrer-policy": "no-referrer",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

function headersFor(correlationId: string, extra: Record<string, string>): Headers {
  const headers = new Headers(extra);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  headers.set(CORRELATION_HEADER, correlationId);
  return headers;
}

/** JSON response that always echoes the correlationId, carries the security headers and is never cached. */
export function json(
  body: unknown,
  status: number,
  correlationId: string,
  extra: Record<string, string> = {},
): Response {
  const headers = headersFor(correlationId, extra);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

/** A response without a body (a CORS preflight), with the same headers. */
export function empty(
  status: number,
  correlationId: string,
  extra: Record<string, string> = {},
): Response {
  return new Response(null, { status, headers: headersFor(correlationId, extra) });
}
