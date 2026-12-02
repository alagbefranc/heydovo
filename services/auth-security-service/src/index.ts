import { WorkerEntrypoint } from "cloudflare:workers";
import type { RpcStub } from "@heydovo/sdk";

import { Config } from "./config";
import { hyperdriveConnect, postgresStore } from "./db";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import { createLiveSessionCheck, unconfiguredLiveSessions } from "./live-session";
import type { LiveSessionCheck } from "./live-session";
import { noPinState, noUserProfiles, vendorStatusFromCache } from "./sources";
import { createSessionVerifier } from "./supabase-jwt";
import type { SessionVerifier } from "./supabase-jwt";
import { userProfilesFrom } from "./user-service";

/**
 * auth-security-service, step 6 slices 1 and 1b (D-082 item 4, D-083, D-084): `resolveLink`, the
 * three session checks (with the live-session check, the staff idle limit and the vendor selector)
 * and `listBlocks`. services/auth-security-service/CLAUDE.md, "Built (step 6, slice 1)" and
 * "Built (step 6, slice 1b)".
 *
 * One named entrypoint per caller group (docs/AUTH.md §6; packages/contracts WEB_ENTRYPOINT;
 * infra/bindings/allow-list.json), each exposing only its own methods and built by composition
 * (RPC exposes inherited methods, so no entrypoint extends another):
 * - SecurePagesApi (api-gateway for secure-pages): resolveLink
 * - VendorPortalApi (api-gateway for the vendor portal): verifyVendorSession, verifyApplicantSession
 * - AdminPortalApi (api-gateway for the admin portal): verifyStaffSession, listBlocks
 * The default export answers `GET /health` only and has no RPC methods; the Worker has no route.
 */

let verifierCache: { key: string; verifier: SessionVerifier } | undefined;

/** One verifier per isolate, so its key cache lives as long as the isolate does. */
function verifierFor(supabaseUrl: string, jwksUrl: string): SessionVerifier {
  const key = `${supabaseUrl} ${jwksUrl}`;
  if (verifierCache?.key !== key) {
    verifierCache = {
      key,
      verifier: createSessionVerifier({
        supabaseUrl,
        jwksUrl,
        fetch: (input, init) => fetch(input, init),
        now: () => Date.now(),
      }),
    };
  }
  return verifierCache.verifier;
}

let liveCache: { key: string; check: LiveSessionCheck } | undefined;

/** One live-session check per isolate, so its 30-second cache lives as long as the isolate does. */
function liveSessionsFor(supabaseUrl: string, publishableKey: string): LiveSessionCheck {
  const key = `${supabaseUrl} ${publishableKey}`;
  if (liveCache?.key !== key) {
    liveCache = {
      key,
      check: createLiveSessionCheck({
        supabaseUrl,
        publishableKey,
        fetch: (input, init) => fetch(input, init),
        now: () => Date.now(),
      }),
    };
  }
  return liveCache.check;
}

/** user-service's binding, once it exists (step 7); until then no binding is declared. */
function userServiceOf(env: Env): RpcStub | undefined {
  const binding = (env as unknown as Record<string, unknown>)["USER_SERVICE"];
  return binding !== null && typeof binding === "object" ? (binding as RpcStub) : undefined;
}

const handlersCache = new WeakMap<object, Handlers>();

function handlersFor(env: Env): Handlers {
  const cached = handlersCache.get(env);
  if (cached !== undefined) return cached;
  const config = loadEnv(
    Config,
    env,
    createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }),
  );
  const userService = userServiceOf(env);
  const store = postgresStore(hyperdriveConnect(env.HYPERDRIVE));
  const handlers = createHandlers({
    verifier: verifierFor(config.SUPABASE_URL, config.SUPABASE_JWKS_URL),
    // Without the publishable key only the session checks fail (UNAVAILABLE, logged at error).
    liveSessions:
      config.SUPABASE_PUBLISHABLE_KEY === undefined
        ? unconfiguredLiveSessions
        : liveSessionsFor(config.SUPABASE_URL, config.SUPABASE_PUBLISHABLE_KEY),
    store,
    vendorStatuses: vendorStatusFromCache(store),
    pinStates: noPinState,
    profiles: userService === undefined ? noUserProfiles : userProfilesFrom(userService),
    now: () => Date.now(),
    logger: (correlationId) =>
      createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL }),
  });
  handlersCache.set(env, handlers);
  return handlers;
}

export class SecurePagesApi extends WorkerEntrypoint<Env> {
  async resolveLink(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).resolveLink(input, meta);
  }
}

export class VendorPortalApi extends WorkerEntrypoint<Env> {
  async verifyVendorSession(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).verifyVendorSession(input, meta);
  }

  async verifyApplicantSession(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).verifyApplicantSession(input, meta);
  }
}

export class AdminPortalApi extends WorkerEntrypoint<Env> {
  async verifyStaffSession(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).verifyStaffSession(input, meta);
  }

  async listBlocks(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).listBlocks(input, meta);
  }
}

export default {
  fetch(request, env): Response {
    const correlationId = correlationIdFrom(request);
    let log = createLogger({ service: serviceNameOf(env), correlationId });
    try {
      const config = loadEnv(Config, env, log);
      log = createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
      const { pathname } = new URL(request.url);
      if (pathname !== "/health") throw notFound();
      if (request.method !== "GET") throw methodNotAllowed();
      return json(
        { status: "ok", service: config.SERVICE_NAME, environment: config.ENVIRONMENT },
        200,
        correlationId,
      );
    } catch (error) {
      const { status, body } = toErrorBody(error, correlationId);
      if (status >= 500) log.error("request failed", { error });
      return json(body, status, correlationId);
    }
  },
} satisfies ExportedHandler<Env>;
