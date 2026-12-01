import { FALLBACK_HTML_CSP, NON_HTML_CSP, STATIC_SECURITY_HEADERS } from "../lib/security-headers";

/** The part of a Worker's default export this wrapper needs: OpenNext's `fetch`. */
export interface FetchWorker<Env, Ctx> {
  fetch(request: Request, env: Env, ctx: Ctx): Promise<Response>;
}

/**
 * Paths the site does not serve although OpenNext's Worker would: the Next.js image optimizer
 * (`images.unoptimized` is on: photographs are pre-sized static files, D-066) and the
 * `/cdn-cgi/image/` route OpenNext emulates in development.
 */
export function isDisabledPath(pathname: string): boolean {
  return (
    pathname === "/_next/image" ||
    pathname === "/_next/image/" ||
    pathname.startsWith("/cdn-cgi/image/")
  );
}

/**
 * The response with every security header set: the static ones always (they win over anything
 * upstream), and a CSP where the response has none: NON_HTML_CSP for anything that is not an HTML
 * page, FALLBACK_HTML_CSP (no script at all) for a page the middleware did not reach.
 */
export function secureResponse(response: Response): Response {
  // A WebSocket upgrade cannot be rebuilt as a plain Response; the site serves none.
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(STATIC_SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  if (!headers.has("Content-Security-Policy")) {
    const isHtml = (headers.get("Content-Type") ?? "").toLowerCase().includes("text/html");
    headers.set("Content-Security-Policy", isHtml ? FALLBACK_HTML_CSP : NON_HTML_CSP);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function notFound(): Response {
  return new Response("Not found\n", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** Wraps OpenNext's Worker so every response it sends carries the security headers. */
export function secureWorker<Env, Ctx>(inner: FetchWorker<Env, Ctx>): FetchWorker<Env, Ctx> {
  return {
    async fetch(request, env, ctx) {
      if (isDisabledPath(new URL(request.url).pathname)) {
        return secureResponse(notFound());
      }
      return secureResponse(await inner.fetch(request, env, ctx));
    },
  };
}
