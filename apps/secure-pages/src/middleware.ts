import { type NextRequest, NextResponse } from "next/server";

import {
  PAGE_HEADERS,
  STATIC_SECURITY_HEADERS,
  buildCsp,
  createNonce,
} from "./lib/security-headers";

/**
 * Every page request gets a fresh CSP nonce (the website's D-066 reading, docs/overnight D1):
 * Next.js reads it from the request's Content-Security-Policy header and puts it on its own
 * scripts. The edge `middleware.ts`, as the website's (OpenNext 1.20 supports `proxy.ts` only as
 * experimental).
 */
export function middleware(request: NextRequest): NextResponse {
  const nonce = createNonce();
  const csp = buildCsp({ nonce, dev: process.env.NODE_ENV === "development" });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  for (const [name, value] of Object.entries({ ...STATIC_SECURITY_HEADERS, ...PAGE_HEADERS })) {
    response.headers.set(name, value);
  }
  return response;
}

export const config = {
  // Pages only: not Next's build files, nor the API pass-through (the Worker answers it first).
  matcher: ["/((?!_next/static|_next/image|api/).*)"],
};
