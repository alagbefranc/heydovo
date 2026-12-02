import { WEB_API } from "@heydovo/contracts";
import type { WebApp } from "@heydovo/contracts";

import { CORRELATION_HEADER } from "./lib/correlation";

/**
 * CORS for our three app origins only (ALLOWED_ORIGINS, exact match on scheme, host and port;
 * services/api-gateway/CLAUDE.md). Each origin belongs to one web app, and a browser on one app
 * reaches only that app's routes: the secure pages never call a vendor or admin route, and so on.
 * A request from any other origin, or from another app's origin, is refused before anything runs;
 * a request without an Origin header (an app's server calling through its service binding) gets no
 * CORS headers at all. Credentials mode is never allowed: the apps prove who they are with
 * headers (a bearer session, a link token), never cookies (docs/SECURITY.md: secure pages use no
 * cookies), so `Access-Control-Allow-Credentials` is not sent. The Access JWT is not a header a
 * browser can send cross-origin: admin routes are called by the admin portal's server.
 */

/** What a browser may send (packages/contracts `WEB_API`); never the Access assertion. */
export const ALLOWED_REQUEST_HEADERS: readonly string[] = [
  WEB_API.headers.session,
  "content-type",
  CORRELATION_HEADER,
  WEB_API.headers.linkToken,
  WEB_API.headers.turnstile,
];

const PREFLIGHT_MAX_AGE_S = "600";

export type OriginCheck =
  { kind: "none" } | { kind: "allowed"; origin: string; app: WebApp } | { kind: "refused" };

export function checkOrigin(request: Request, allowed: ReadonlyMap<string, WebApp>): OriginCheck {
  const origin = request.headers.get("origin");
  if (origin === null) return { kind: "none" };
  const app = allowed.get(origin);
  return app === undefined ? { kind: "refused" } : { kind: "allowed", origin, app };
}

/** The headers an allowed origin gets on every response. */
export function corsHeaders(check: OriginCheck): Record<string, string> {
  if (check.kind !== "allowed") return {};
  return {
    "access-control-allow-origin": check.origin,
    "access-control-expose-headers": CORRELATION_HEADER,
    vary: "Origin",
  };
}

/** Whether a preflight asks only for what the API allows: POST and the headers above. */
export function preflightAllowed(request: Request): boolean {
  if (request.headers.get("access-control-request-method") !== WEB_API.method) return false;
  const asked = request.headers.get("access-control-request-headers");
  if (asked === null || asked.trim() === "") return true;
  return asked
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .every((name) => ALLOWED_REQUEST_HEADERS.includes(name));
}

export function preflightHeaders(check: OriginCheck): Record<string, string> {
  return {
    ...corsHeaders(check),
    "access-control-allow-methods": WEB_API.method,
    "access-control-allow-headers": ALLOWED_REQUEST_HEADERS.join(", "),
    "access-control-max-age": PREFLIGHT_MAX_AGE_S,
  };
}
