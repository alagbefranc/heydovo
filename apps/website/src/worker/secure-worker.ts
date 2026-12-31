import { type BuildEnvironment, isIndexable } from "../config/environment";
import { FALLBACK_HTML_CSP, NON_HTML_CSP, STATIC_SECURITY_HEADERS } from "../lib/security-headers";
import { checkBuildStamp, stampMismatchResponse } from "./build-stamp";
import { type AnalyticsEngineDatasetLike, recordStartEvent, startEventFor } from "./start-events";

/** The part of a Worker's default export this wrapper needs: OpenNext's `fetch`. */
export interface FetchWorker<Env, Ctx> {
  fetch(request: Request, env: Env, ctx: Ctx): Promise<Response>;
}

/**
 * The Worker's bindings and vars this wrapper reads. ENVIRONMENT is a plain var per Wrangler
 * environment; START_EVENTS is the Analytics Engine dataset `heydovo_start_events` (optional: a
 * Worker without it serves every page and counts nothing).
 */
export interface WebsiteEnv {
  ENVIRONMENT?: unknown;
  START_EVENTS?: AnalyticsEngineDatasetLike;
}

/** Search engines may index production only; every other environment's responses say noindex. */
export const NOINDEX_HEADER = ["X-Robots-Tag", "noindex, nofollow"] as const;

/** `/start` in each language: its layout depends on the device, so no cache may share it. */
export const START_PATHS: readonly string[] = ["/start", "/fr/start"];

/** Every page laid out by device: `/start`, and `/stop` (its button is for phones only). */
export const DEVICE_PATHS: readonly string[] = [...START_PATHS, "/stop", "/fr/stop"];

/** The request headers those pages read to choose their layout (src/lib/start-page.ts). */
export const START_VARY = ["User-Agent", "Sec-CH-UA-Mobile", "Sec-CH-UA-Platform"] as const;

/** Adds names to a Vary header, once each (case-insensitive), keeping what is there. */
function addVary(headers: Headers, names: readonly string[]): void {
  const current = (headers.get("Vary") ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v !== "");
  const seen = new Set(current.map((v) => v.toLowerCase()));
  for (const name of names) if (!seen.has(name.toLowerCase())) current.push(name);
  headers.set("Vary", current.join(", "));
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
 * upstream), a CSP where the response has none (NON_HTML_CSP for anything that is not an HTML
 * page, FALLBACK_HTML_CSP, no script at all, for a page the middleware did not reach),
 * `X-Robots-Tag: noindex, nofollow` outside production, and for a page laid out per device
 * (`/start`) `Cache-Control: private, no-store` with `Vary` on the headers that chose the layout.
 */
export function secureResponse(
  response: Response,
  environment: BuildEnvironment,
  options: { devicePage?: boolean } = {},
): Response {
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
  if (!isIndexable(environment)) headers.set(...NOINDEX_HEADER);
  if (options.devicePage === true) {
    // A page laid out for the device: never stored by a shared cache, and keyed on what chose it.
    headers.set("Cache-Control", "private, no-store");
    addVary(headers, START_VARY);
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

/** Writes one structured line to the Worker's logs (Workers observability). */
function log(entry: Record<string, string>): void {
  // The website has no shared logger (packages/sdk is for services); these lines carry no
  // personal data: event names and environment names only.
  // eslint-disable-next-line no-console
  console.error(JSON.stringify(entry));
}

/**
 * Wraps OpenNext's Worker. Before anything else it checks the build stamp: a Worker whose runtime
 * ENVIRONMENT differs from the environment its build was made for answers every request with a
 * plain 500 and logs why. Then every response it sends carries the security headers, and a view of
 * `/start` is counted (src/worker/start-events.ts).
 */
export function secureWorker<Env extends WebsiteEnv, Ctx>(
  inner: FetchWorker<Env, Ctx>,
  stamp: { buildEnvironment: unknown },
): FetchWorker<Env, Ctx> {
  return {
    async fetch(request, env, ctx) {
      const check = checkBuildStamp(stamp.buildEnvironment, env.ENVIRONMENT);
      if (!check.ok) {
        log({ event: "build_stamp_mismatch", built: check.built, runtime: check.runtime });
        // No environment is trusted here, so the response is kept out of search engines too.
        return secureResponse(stampMismatchResponse(), "local");
      }
      if (isDisabledPath(new URL(request.url).pathname)) {
        return secureResponse(notFound(), check.environment);
      }
      const response = await inner.fetch(request, env, ctx);
      const devicePage = DEVICE_PATHS.includes(new URL(request.url).pathname);
      const event = startEventFor(request, response);
      if (
        event !== null &&
        env.START_EVENTS !== undefined &&
        !recordStartEvent(env.START_EVENTS, event)
      ) {
        log({ event: "start_event_not_recorded" });
      }
      return secureResponse(response, check.environment, { devicePage });
    },
  };
}
