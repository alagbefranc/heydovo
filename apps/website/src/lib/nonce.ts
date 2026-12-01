/**
 * This request's CSP nonce, read from the request's Content-Security-Policy header, where
 * src/middleware.ts put it and where Next.js reads it for its own scripts (no other header carries
 * it). Null when the request has none (a test render, or a page the middleware did not reach, whose
 * fallback CSP runs no script anyway).
 */
export function nonceFromCsp(csp: string | null): string | null {
  if (csp === null) return null;
  const match = /'nonce-([A-Za-z0-9+/]{16,}={0,2})'/.exec(csp);
  return match?.[1] ?? null;
}
