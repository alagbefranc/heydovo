import { type NextRequest, NextResponse } from "next/server";

import { STATIC_SECURITY_HEADERS, buildCsp, createNonce } from "./lib/security-headers";

/**
 * Every request that reaches Next.js gets a fresh CSP nonce (D-066), router prefetches included.
 * Next.js reads the nonce from the request's Content-Security-Policy header and puts it on its own
 * scripts; nothing else reads it.
 *
 * This is the edge `middleware.ts`: Next.js 16 renamed middleware to `proxy.ts` (Node.js runtime),
 * which OpenNext for Cloudflare 1.20 supports only as "experimental, not officially maintained",
 * so the supported edge form stays until it is.
 */
export function middleware(request: NextRequest): NextResponse {
  const nonce = createNonce();
  const cinema = ["/cinema", "/fr/cinema"].includes(request.nextUrl.pathname);
  const csp = buildCsp({ nonce, cinema, dev: process.env.NODE_ENV === "development" });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);
  for (const [name, value] of Object.entries(STATIC_SECURITY_HEADERS)) {
    response.headers.set(name, value);
  }
  return response;
}

export const config = {
  // Everything but Next's build files (static files, served without the Worker on Cloudflare), the
  // image optimizer, which the site does not use (worker.ts answers it 404), and the files that
  // are not pages, robots.txt, sitemap.xml, /.well-known/* and the /health check (step 4 part 2b):
  // worker.ts gives them the locked-down non-HTML CSP.
  matcher: [
    "/((?!_next/static|_next/image|robots\\.txt$|sitemap\\.xml$|\\.well-known/|health$).*)",
  ],
};
