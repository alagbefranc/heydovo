import { ENDPOINTS } from "../lib/api";
import {
  FALLBACK_HTML_CSP,
  NON_HTML_CSP,
  PAGE_HEADERS,
  STATIC_SECURITY_HEADERS,
} from "../lib/security-headers";
import { VAULT_PAGE_HEADER, VAULT_PAGE_ROUTES, vaultPageEnabled } from "../lib/vault-page";
import { checkBuildStamp, stampMismatchResponse } from "./build-stamp";

/** The app's base path (next.config.ts `basePath`): it serves nothing outside it. */
export const BASE_PATH = "/l";

/** The part of a Worker's default export this wrapper needs: OpenNext's `fetch`. */
export interface FetchWorker<Env, Ctx> {
  fetch(request: Request, env: Env, ctx: Ctx): Promise<Response>;
}

/** A service binding, as far as this wrapper uses it. */
export interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

/**
 * ENVIRONMENT is a plain var per Wrangler environment. API_GATEWAY is the service binding to
 * api-gateway (docs/ENV.md: the secure pages' only server-side binding); without it every API call
 * answers UNAVAILABLE. VAULT_PAGE_ENABLED is the Vault page's flag (src/lib/vault-page.ts): on only
 * when "true".
 */
export interface SecurePagesEnv {
  ENVIRONMENT?: unknown;
  API_GATEWAY?: Fetcher;
  VAULT_PAGE_ENABLED?: unknown;
}

/**
 * `/l/api/<service>/<method>`, only for this app's own routes (src/lib/api.ts ENDPOINTS): the
 * gateway serves vendor and admin routes too, and a non-browser client sends no Origin, so this
 * origin must not become a pass-through to them.
 */
const API_PATHS: ReadonlySet<string> = new Set(
  Object.values(ENDPOINTS).map(({ service, method }) => `${BASE_PATH}/api/${service}/${method}`),
);

/** The Vault page's routes, which do not exist while its flag is off (src/lib/vault-page.ts). */
const VAULT_PAGE_PATHS: ReadonlySet<string> = new Set(
  VAULT_PAGE_ROUTES.map(
    (name) => `${BASE_PATH}/api/${ENDPOINTS[name].service}/${ENDPOINTS[name].method}`,
  ),
);

/**
 * The static pages Stripe can send the browser back to, and the token-free addresses the pay and
 * Vault pages move to before Stripe.js loads. None reads its query. If Stripe ever redirects (not
 * expected: `redirect: "if_required"`), it adds the intent's client secret to the address, which
 * the browser would keep in its history, so a page load with any query gets a 303 to the bare
 * address instead (the history keeps only where a redirect ends). Invocation logs are off, so the
 * Worker's own logs never hold it (wrangler.jsonc, D22).
 */
const RETURN_PAGES: ReadonlySet<string> = new Set(
  ["paid", "pay-cancelled", "pay", "vault"].map((page) => `${BASE_PATH}/${page}`),
);

/**
 * The bare address of a return page loaded with a query, or undefined for anything else. The
 * literal path only (`/l/paid`, a trailing slash allowed): Stripe returns to our exact return URL,
 * so a percent-encoded or doubled-slash spelling is not stripped (nothing gains from it). A known
 * constraint: Next.js's own RSC requests (`?_rsc=…`) for these paths are redirected too; nothing
 * makes one today (no `next/link` or router navigation in this app, only `history.replaceState`
 * to `/l/pay` and `/l/vault`), so a client-side navigation to them must not be added.
 */
function returnPageWithQuery(request: Request): string | undefined {
  if (request.method !== "GET" && request.method !== "HEAD") return undefined;
  const url = new URL(request.url);
  if (url.search === "") return undefined;
  const path = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  return RETURN_PAGES.has(path) ? path : undefined;
}

function errorResponse(status: number, code: string, message: string): Response {
  return Response.json(
    { error: { code, message, requestId: crypto.randomUUID() } },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * The response with every security header set: the static ones and the page ones always (they win
 * over anything upstream), a CSP where the response has none (NON_HTML_CSP for anything that is not
 * an HTML page, FALLBACK_HTML_CSP for a page the middleware did not reach), and never a cookie.
 */
export function secureResponse(response: Response): Response {
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  headers.delete("Set-Cookie");
  for (const [name, value] of Object.entries({ ...STATIC_SECURITY_HEADERS, ...PAGE_HEADERS })) {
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

/**
 * The browser's API call, passed to api-gateway over the service binding: the same method, headers
 * and body, only the `/l` prefix taken off the path (services/api-gateway/CLAUDE.md: the apps
 * forward the browser's request, never rebuild its headers). The link token travels in its header
 * and is never read or logged here.
 */
async function forwardToGateway(request: Request, env: SecurePagesEnv): Promise<Response> {
  const url = new URL(request.url);
  const closed = !vaultPageEnabled(env) && VAULT_PAGE_PATHS.has(url.pathname);
  if (url.search !== "" || !API_PATHS.has(url.pathname) || closed) {
    return errorResponse(404, "NOT_FOUND", "Not found");
  }
  if (request.method !== "POST") {
    const res = errorResponse(405, "VALIDATION_FAILED", "Invalid request");
    res.headers.set("Allow", "POST");
    return res;
  }
  if (env.API_GATEWAY === undefined) {
    return errorResponse(503, "UNAVAILABLE", "The request could not be completed");
  }
  const target = new URL(url.pathname.slice(BASE_PATH.length), url);
  try {
    return await env.API_GATEWAY.fetch(new Request(target, request));
  } catch {
    // The gateway unreachable (not deployed, failing): our own answer, with our headers.
    return errorResponse(503, "UNAVAILABLE", "The request could not be completed");
  }
}

function log(entry: Record<string, string>): void {
  // No shared logger in the apps (packages/sdk is for services); these lines carry no personal
  // data and never a token: event names and environment names only.
  // eslint-disable-next-line no-console
  console.error(JSON.stringify(entry));
}

/**
 * The page request for Next.js, with the Vault page's flag in its header (src/lib/vault-page.ts),
 * always set here so a value the browser sent is never used.
 */
function withVaultPageHeader(request: Request, env: SecurePagesEnv): Request {
  const headers = new Headers(request.headers);
  headers.set(VAULT_PAGE_HEADER, vaultPageEnabled(env) ? "on" : "off");
  return new Request(request, { headers });
}

/**
 * Wraps OpenNext's Worker. A Worker whose runtime ENVIRONMENT differs from its build's answers a
 * plain 500. `/l/api/*` goes to api-gateway; every other `/l/*` request to Next.js; nothing outside
 * `/l/` is served. Every response carries the security headers.
 */
export function secureWorker<Env extends SecurePagesEnv, Ctx>(
  inner: FetchWorker<Env, Ctx>,
  stamp: { buildEnvironment: unknown },
): FetchWorker<Env, Ctx> {
  return {
    async fetch(request, env, ctx) {
      const check = checkBuildStamp(stamp.buildEnvironment, env.ENVIRONMENT);
      if (!check.ok) {
        log({ event: "build_stamp_mismatch", built: check.built, runtime: check.runtime });
        return secureResponse(stampMismatchResponse());
      }
      const { pathname } = new URL(request.url);
      if (pathname.startsWith(`${BASE_PATH}/api/`)) {
        return secureResponse(await forwardToGateway(request, env));
      }
      if (pathname !== BASE_PATH && !pathname.startsWith(`${BASE_PATH}/`)) {
        return secureResponse(errorResponse(404, "NOT_FOUND", "Not found"));
      }
      const bare = returnPageWithQuery(request);
      if (bare !== undefined) {
        return secureResponse(new Response(null, { status: 303, headers: { Location: bare } }));
      }
      return secureResponse(await inner.fetch(withVaultPageHeader(request, env), env, ctx));
    },
  };
}
