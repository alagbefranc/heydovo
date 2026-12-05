import { WEB_API } from "@heydovo/contracts";
import type { WebApp } from "@heydovo/contracts";
import { ANY_SERVICE_CODES, RpcError, RpcOutcomeUnknownError } from "@heydovo/sdk";

import type { AccessVerifier } from "./access";
import { checkOrigin, corsHeaders, preflightAllowed, preflightHeaders } from "./cors";
import type { OriginCheck } from "./cors";
import { correlationIdFrom } from "./lib/correlation";
import { AppError, toErrorBody } from "./lib/errors";
import { empty, json } from "./lib/http";
import type { Logger, LogLevel } from "./lib/logger";
import { createLogger } from "./lib/logger";
import { parseInput } from "./lib/validate";
import { subjectOf, verifyProof } from "./proof";
import {
  clientIpKey,
  enforce,
  ipKey,
  RETRY_AFTER_S,
  subjectKey,
  trustedClientIp,
} from "./ratelimit";
import type { Limiters } from "./ratelimit";
import { GENERIC_MESSAGE, refusal } from "./refusals";
import { AUTH_SERVICE } from "./routes";
import type { Route } from "./routes";
import { credentialsOf, supply } from "./supplied";
import { TURNSTILE_HEADER } from "./turnstile";
import type { TurnstileVerifier } from "./turnstile";
import type { Upstream } from "./upstream";

/**
 * The request pipeline. Thin on purpose: authenticate, authorise, rate-limit, validate, route to
 * the owning service. No business logic and no database (services/api-gateway/CLAUDE.md).
 *
 * For `POST /api/<service>/<method>`, in this order, each step refusing on any doubt:
 * 1. the route must be in the table (web-facing methods only) and the Origin, if any, allowed;
 * 2. per-IP rate limit for the route's class;
 * 3. the body: JSON, within the route's size, no field the gateway supplies, the route's schema
 *    (`webInput`, unknown fields rejected); before Turnstile, so a bad request spends no token;
 * 4. Turnstile, where the route asks for it;
 * 5. the proof (link, vendor, applicant or staff session; src/proof.ts);
 * 6. per-subject rate limit;
 * 7. the supplied fields from the proof, then the call, with `correlationId` beside the input.
 * The answer is the service's output, checked against its contract by the sdk client.
 */

export interface GatewayDeps {
  serviceName: string;
  environment: string;
  logLevel: LogLevel;
  /** Each allowed origin and the web app it belongs to (ALLOWED_ORIGINS). */
  allowedOrigins: ReadonlyMap<string, WebApp>;
  /** The hosts each app is served from, for Turnstile's `hostname`. */
  appHosts: ReadonlyMap<WebApp, ReadonlySet<string>>;
  routes: ReadonlyMap<string, Route>;
  /** Route ids answered UNAVAILABLE at once: their part is not on staging yet (D-143 item 1). */
  unavailableRoutes?: ReadonlySet<string>;
  upstream: Upstream;
  access: AccessVerifier;
  turnstile: TurnstileVerifier;
  limiters: Limiters;
  now: () => number;
  /** Where log lines go (tests); defaults to the Workers log stream. */
  sink?: (line: string) => void;
}

const unavailable = (): AppError => refusal("UNAVAILABLE");

/**
 * What a service's failure becomes for the browser. Only a code the method declares (or one any
 * service may return) is passed on, with our own status and message; an outcome the gateway cannot
 * know (a write that timed out) is 503 so the page can retry with the same idempotency key;
 * anything else is a generic 500. During the proof check every such failure refuses (503).
 */
function fromUpstream(
  error: unknown,
  declared: readonly string[],
  phase: "proof" | "call",
  log: Logger,
): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof RpcError) {
    if (error.code === "UNAVAILABLE") return unavailable();
    if (
      error.code !== "INTERNAL_ERROR" &&
      (declared.includes(error.code) || ANY_SERVICE_CODES.includes(error.code))
    ) {
      return refusal(error.code);
    }
    // What fell through, for the on-call: the method, the code and the failing field paths the
    // sdk attached (never their values, the input or the message).
    const { fields } = error as { fields?: unknown };
    log.error("upstream_failed", {
      methodId: error.methodId,
      code: error.code,
      ...(Array.isArray(fields) ? { fields } : {}),
    });
    return phase === "proof" ? unavailable() : refusal("INTERNAL_ERROR");
  }
  if (error instanceof RpcOutcomeUnknownError) return unavailable();
  log.error("upstream_failed", { error: error instanceof Error ? error.name : typeof error });
  return phase === "proof" ? unavailable() : refusal("INTERNAL_ERROR");
}

const PROOF_ERRORS: Record<Route["web"]["proof"]["kind"], readonly string[]> = {
  link: ["LINK_INVALID", "LINK_EXPIRED", "LINK_USED"],
  vendor_session: ["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "FORBIDDEN"],
  staff_session: ["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "FORBIDDEN"],
  applicant_session: ["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "FORBIDDEN"],
};

const tooLarge = (): AppError =>
  refusal("VALIDATION_FAILED", { issues: [{ path: "(body)", message: "Too large" }] });

const JSON_TYPE = /^application\/json\s*(;\s*charset=utf-8\s*)?$/i;

/** Reads the body, refusing it as soon as it passes `max` bytes (a missing Content-Length included). */
async function readCapped(request: Request, max: number): Promise<Uint8Array> {
  if (request.body === null) return new Uint8Array();
  const reader = (request.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readBody(request: Request, route: Route): Promise<unknown> {
  const declared = request.headers.get("content-length");
  // Too large, or not JSON: VALIDATION_FAILED, a code packages/contracts already has.
  if (declared !== null && !(Number(declared) <= route.maxBodyBytes)) throw tooLarge();
  const bytes = await readCapped(request, route.maxBodyBytes);
  if (bytes.byteLength === 0) return {};
  const type = request.headers.get("content-type");
  if (type === null || !JSON_TYPE.test(type)) {
    throw refusal("VALIDATION_FAILED", { issues: [{ path: "(body)", message: "Send JSON" }] });
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw refusal("VALIDATION_FAILED");
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Does any string anywhere in `value` contain one of `secrets`? */
function carries(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value === "string") return secrets.some((secret) => value.includes(secret));
  if (Array.isArray(value)) return value.some((item) => carries(item, secrets));
  if (isPlainObject(value)) return Object.values(value).some((item) => carries(item, secrets));
  return false;
}

export function createGateway(deps: GatewayDeps): (request: Request) => Promise<Response> {
  return async (request) => {
    const correlationId = correlationIdFrom(request);
    const started = Date.now();
    const log: Logger = createLogger({
      service: deps.serviceName,
      correlationId,
      level: deps.logLevel,
      ...(deps.sink === undefined ? {} : { sink: deps.sink }),
    });
    let origin: OriginCheck = { kind: "none" };
    let route: Route | undefined;
    const extra: Record<string, string> = {};

    try {
      const { pathname, search } = new URL(request.url);
      if (pathname === "/health") {
        if (request.method !== "GET") throw refusal("METHOD_NOT_ALLOWED");
        return json(
          { status: "ok", service: deps.serviceName, environment: deps.environment },
          200,
          correlationId,
        );
      }

      origin = checkOrigin(request, deps.allowedOrigins);
      if (origin.kind === "refused") throw refusal("FORBIDDEN");

      route = deps.routes.get(pathname);
      if (route === undefined) throw refusal("NOT_FOUND");
      // A browser on one app reaches only that app's routes.
      if (origin.kind === "allowed" && origin.app !== route.web.app) {
        origin = { kind: "none" };
        throw refusal("FORBIDDEN");
      }
      // Everything travels in the body or a header: nothing in a URL, which logs keep (no tokens or
      // personal data in URLs, docs/SECURITY.md).
      if (search !== "") throw refusal("VALIDATION_FAILED");

      if (request.method === "OPTIONS") {
        if (origin.kind !== "allowed" || !preflightAllowed(request)) {
          // A refused preflight carries no CORS headers at all.
          origin = { kind: "none" };
          throw refusal("FORBIDDEN");
        }
        return empty(204, correlationId, preflightHeaders(origin));
      }
      if (request.method !== WEB_API.method) {
        extra["allow"] = `${WEB_API.method}, OPTIONS`;
        throw refusal("METHOD_NOT_ALLOWED");
      }
      if (deps.unavailableRoutes?.has(route.id) === true) throw unavailable();

      const limiter = deps.limiters[route.web.rateLimit];
      // Counted per IP only when Cloudflare's edge vouches for it (src/ratelimit.ts).
      const ipPart = clientIpKey(request);
      if (ipPart !== undefined) await enforce(limiter, ipKey(route.id, ipPart));

      const body = await readBody(request, route);
      if (!isPlainObject(body)) throw refusal("VALIDATION_FAILED");
      const fields = parseInput(route.body, body) as Record<string, unknown>;

      if (route.web.turnstile) {
        await deps.turnstile(
          request.headers.get(TURNSTILE_HEADER),
          trustedClientIp(request),
          deps.appHosts.get(route.web.app) ?? new Set(),
        );
      }

      const proofRoute = route;
      const proven = await verifyProof(route, request, correlationId, deps).catch(
        (error: unknown) => {
          throw fromUpstream(error, PROOF_ERRORS[proofRoute.web.proof.kind], "proof", log);
        },
      );
      await enforce(limiter, subjectKey(route.id, await subjectOf(proven, route.web.rateLimit)));

      const input = { ...fields, ...supply(route, proven) };
      // A field the gateway supplies that the proof could not fill (a pay link with no order bound
      // to it) is never the browser's fault: refuse the link (or, for a session, an internal error).
      const complete = route.def.input.safeParse(input);
      if (!complete.success) {
        const supplied = new Set(route.web.supplied);
        const ours = complete.error.issues.some((issue) =>
          supplied.has(String(issue.path[0] ?? "")),
        );
        if (ours) throw refusal(proven.kind === "link" ? "LINK_INVALID" : "INTERNAL_ERROR");
        throw refusal("VALIDATION_FAILED", {
          issues: complete.error.issues.map((issue) => ({
            path: issue.path.map(String).join("."),
            message: "Invalid",
          })),
        });
      }
      // Defence in depth for the token rule (D-021, D-036): the request's own credentials are in
      // no field the browser sent, and in nothing at all for a service other than auth-security
      // (which gets the link token or staff session only in the supplied field made for it).
      const checked = route.service === AUTH_SERVICE ? fields : input;
      if (carries(checked, credentialsOf(proven))) throw refusal("VALIDATION_FAILED");

      let output: unknown;
      if (route.id === "auth-security-service.resolveLink" && proven.kind === "link") {
        // The proof check already resolved this link: it is not asked twice.
        output = proven.link;
      } else {
        const callRoute = route;
        output = await deps.upstream.call(route, input, correlationId).catch((error: unknown) => {
          throw fromUpstream(error, callRoute.def.errors, "call", log);
        });
      }
      // Where the contract names what a page may see (`pageOutput`), it gets only that.
      const page = route.web.pageOutput;
      if (page !== undefined && isPlainObject(output)) {
        const full = output;
        output = Object.fromEntries(
          page.filter((field) => Object.hasOwn(full, field)).map((field) => [field, full[field]]),
        );
      }
      log.info("request", { route: route.id, status: 200, ms: Date.now() - started });
      return json(output ?? {}, 200, correlationId, corsHeaders(origin));
    } catch (caught) {
      const error = caught instanceof AppError ? caught : refusal("INTERNAL_ERROR");
      // The error's name only: its message could hold anything.
      if (!(caught instanceof AppError)) {
        log.error("request failed", {
          error: caught instanceof Error ? caught.name : typeof caught,
        });
      }
      const { status, body } = toErrorBody(error, correlationId);
      if (route?.sensitive === true) {
        body.error.message = GENERIC_MESSAGE;
        delete body.error.details;
      }
      if (status === 429) extra["retry-after"] = RETRY_AFTER_S;
      log.info("request", {
        route: route?.id ?? "none",
        status,
        code: error.code,
        ms: Date.now() - started,
      });
      return json(body, status, correlationId, { ...corsHeaders(origin), ...extra });
    }
  };
}
