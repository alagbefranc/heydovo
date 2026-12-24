import { EVENTS, SETTINGS_DEFAULTS } from "@heydovo/contracts";
import { WorkerEntrypoint } from "cloudflare:workers";

import { r2Docs, supabaseDirectory, supabaseMembership } from "./adapters";
import type { DocsCopies } from "./adapters";
import { Config } from "./config";
import { hyperdriveConnect, postgresStore } from "./db";
import { noOtp, noSigner } from "./deps";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import { publish } from "./publisher";
import { notActedOn, phoneRegistry, systemDb } from "./system";

/**
 * vendor-service, step 9 (services/vendor-service/CLAUDE.md, "Built (step 9)").
 *
 * One named entrypoint per caller group (docs/AUTH.md §6), each exposing only its own methods (the
 * contract's `callers` and `web` rows) and built by composition, so none inherits another's:
 * - VendorPortalApi (api-gateway, packages/contracts WEB_ENTRYPOINT): the vendor portal's methods
 *   and the applicant routes (D-023)
 * - CatalogueApi (catalogue-quotes-service): getVendor, listCandidates, getAvailability
 * - OrderBookingApi (order-booking-service): getVendor, getAvailability, holdSlot, releaseSlot,
 *   getPickupLocation
 * - AdminApi (admin-service): getVendor, reviewDocument, setStatus
 * - AgentApi (agent-orchestrator): getStaffByPhone, pauseLocation, resumeLocation,
 *   getPickupLocation, getAvailability
 * - WalletApi (wallet-payments-service): getPayoutAccount, getPayoutContact, getVendorTimezone
 * - NotificationApi (notification-service): getAlertRecipients
 * vendor-service is guarded (infra/bindings/allow-list.json, D-126 item 4): each caller binds only
 * its own entrypoint's row. The default export answers `GET /health`, runs the daily job and
 * consumes the inbox (the booking and review events).
 */

/** wrangler.jsonc's daily cron; the other one (every minute) only publishes the outbox. */
const DAILY_CRON = "30 8 * * *";

const handlersCache = new WeakMap<object, Handlers>();

function handlersFor(env: Env): Handlers {
  const cached = handlersCache.get(env);
  if (cached !== undefined) return cached;
  const config = loadEnv(
    Config,
    env,
    createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }),
  );
  const store = postgresStore(hyperdriveConnect(env.HYPERDRIVE));
  const { SUPABASE_URL: url, SUPABASE_SECRET_KEY: secretKey } = config;
  const handlers = createHandlers({
    store,
    now: () => Date.now(),
    logger: (correlationId) =>
      createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL }),
    // shortcut: the KV settings cache is read once admin-service owns settings (step 19).
    settings: () => Promise.resolve(SETTINGS_DEFAULTS),
    signer: noSigner,
    otp: noOtp,
    membership:
      url === undefined || secretKey === undefined
        ? undefined
        : supabaseMembership({ url, secretKey, fetch: (input, init) => fetch(input, init) }),
    directory:
      url === undefined || secretKey === undefined
        ? undefined
        : supabaseDirectory({ url, secretKey, fetch: (input, init) => fetch(input, init) }),
    docs: r2Docs(env.DOCS_BUCKET, env.DOCS_COPIES as unknown as DocsCopies),
    phones: phoneRegistry({ store }),
  });
  handlersCache.set(env, handlers);
  return handlers;
}

type Call = (input: unknown, meta: unknown) => Promise<unknown>;
const via = (env: Env, method: keyof Handlers): Call => handlersFor(env)[method] as Call;

/** The outbox publisher (src/publisher.ts, D-197), as the system actor. */
async function publishNow(env: Env): Promise<void> {
  const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
  try {
    await publish(
      systemDb(hyperdriveConnect(env.HYPERDRIVE)),
      env as unknown as Record<string, unknown>,
      log,
    );
  } catch (error) {
    log.warn("outbox_publish_failed", { errorType: (error as Error).name });
  }
}

/**
 * A call that can write an event: its events leave once the answer is given (a new owner's
 * membership reaches auth-security at once, D-197), never failing the call; the minute's cron
 * retries what this missed.
 */
function written(env: Env, ctx: ExecutionContext, method: keyof Handlers): Call {
  return async (input, meta) => {
    try {
      return await via(env, method)(input, meta);
    } finally {
      ctx.waitUntil(publishNow(env));
    }
  };
}

/**
 * `getDocumentFile` is on two entrypoints, each for one kind of actor (D-194): a vendor through the
 * portal, staff through admin-service. Any other kind is sent on without its actor, so the
 * contract refuses it (VALIDATION_FAILED) before anything is read.
 */
function onlyActor(input: unknown, kind: "vendor" | "staff"): unknown {
  const actor = (input as { actor?: { kind?: unknown } } | null)?.actor;
  return actor?.kind === kind ? input : {};
}

/** api-gateway, for the vendor portal (viaVendorSession and viaApplicantSession routes). */
export class VendorPortalApi extends WorkerEntrypoint<Env> {
  apply(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "apply")(input, meta);
  }
  getApplication(input: unknown, meta: unknown) {
    return via(this.env, "getApplication")(input, meta);
  }
  getApplicationUploadUrl(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "getApplicationUploadUrl")(input, meta);
  }
  getVendor(input: unknown, meta: unknown) {
    return via(this.env, "getVendor")(input, meta);
  }
  updateProfile(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "updateProfile")(input, meta);
  }
  getUploadUrl(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "getUploadUrl")(input, meta);
  }
  startStaffPhoneVerification(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "startStaffPhoneVerification")(input, meta);
  }
  confirmStaffPhone(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "confirmStaffPhone")(input, meta);
  }
  pauseLocation(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "pauseLocation")(input, meta);
  }
  resumeLocation(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "resumeLocation")(input, meta);
  }
  getSetup(input: unknown, meta: unknown) {
    return via(this.env, "getSetup")(input, meta);
  }
  saveSetup(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "saveSetup")(input, meta);
  }
  uploadDocument(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "uploadDocument")(input, meta);
  }
  uploadApplicationDocument(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "uploadApplicationDocument")(input, meta);
  }
  getDocumentFile(input: unknown, meta: unknown) {
    return via(this.env, "getDocumentFile")(onlyActor(input, "vendor"), meta);
  }
}

export class CatalogueApi extends WorkerEntrypoint<Env> {
  getVendor(input: unknown, meta: unknown) {
    return via(this.env, "getVendor")(input, meta);
  }
  listCandidates(input: unknown, meta: unknown) {
    return via(this.env, "listCandidates")(input, meta);
  }
  getAvailability(input: unknown, meta: unknown) {
    return via(this.env, "getAvailability")(input, meta);
  }
}

export class OrderBookingApi extends WorkerEntrypoint<Env> {
  getVendor(input: unknown, meta: unknown) {
    return via(this.env, "getVendor")(input, meta);
  }
  getAvailability(input: unknown, meta: unknown) {
    return via(this.env, "getAvailability")(input, meta);
  }
  holdSlot(input: unknown, meta: unknown) {
    return via(this.env, "holdSlot")(input, meta);
  }
  releaseSlot(input: unknown, meta: unknown) {
    return via(this.env, "releaseSlot")(input, meta);
  }
  getPickupLocation(input: unknown, meta: unknown) {
    return via(this.env, "getPickupLocation")(input, meta);
  }
}

export class AdminApi extends WorkerEntrypoint<Env> {
  getVendor(input: unknown, meta: unknown) {
    return via(this.env, "getVendor")(input, meta);
  }
  reviewDocument(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "reviewDocument")(input, meta);
  }
  setStatus(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "setStatus")(input, meta);
  }
  getDocumentFile(input: unknown, meta: unknown) {
    return via(this.env, "getDocumentFile")(onlyActor(input, "staff"), meta);
  }
}

export class AgentApi extends WorkerEntrypoint<Env> {
  getStaffByPhone(input: unknown, meta: unknown) {
    return via(this.env, "getStaffByPhone")(input, meta);
  }
  pauseLocation(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "pauseLocation")(input, meta);
  }
  resumeLocation(input: unknown, meta: unknown) {
    return written(this.env, this.ctx, "resumeLocation")(input, meta);
  }
  getPickupLocation(input: unknown, meta: unknown) {
    return via(this.env, "getPickupLocation")(input, meta);
  }
  getAvailability(input: unknown, meta: unknown) {
    return via(this.env, "getAvailability")(input, meta);
  }
}

export class WalletApi extends WorkerEntrypoint<Env> {
  getPayoutAccount(input: unknown, meta: unknown) {
    return via(this.env, "getPayoutAccount")(input, meta);
  }
  getPayoutContact(input: unknown, meta: unknown) {
    return via(this.env, "getPayoutContact")(input, meta);
  }
  getVendorTimezone(input: unknown, meta: unknown) {
    return via(this.env, "getVendorTimezone")(input, meta);
  }
}

export class NotificationApi extends WorkerEntrypoint<Env> {
  getAlertRecipients(input: unknown, meta: unknown) {
    return via(this.env, "getAlertRecipients")(input, meta);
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

  /**
   * Our inbox (wrangler.jsonc: batches of 10, 4 retries, then the dead-letter queue). A contract
   * event naming vendor-service that it does not act on is acked and dropped (`notActedOn`); a
   * consumed one is validated against the contract and applied once by its envelope id
   * (src/system.ts `handleEvent`, a repeat is a duplicate); anything else (an unknown type, no
   * type, a type not sent here, a broken or failing one) is retried, then dead-lettered.
   */
  async queue(batch, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    for (const message of batch.messages) {
      const ignored = notActedOn(message.body);
      if (ignored !== undefined) {
        log.info("event_not_acted_on", { type: ignored });
        message.ack();
        continue;
      }
      try {
        await handlersFor(env).handleEvent(message.body);
        message.ack();
      } catch (error) {
        const type = (message.body as { type?: unknown } | null)?.type;
        log.warn("event_retried", {
          // Only a contract type name is logged, never a body's own text.
          type: typeof type === "string" && Object.hasOwn(EVENTS, type) ? type : undefined,
          errorType: error instanceof Error ? error.name : typeof error,
          attempts: message.attempts,
        });
        message.retry({ delaySeconds: 30 });
      }
    }
    await publishNow(env);
  },

  /** Every minute the outbox (D-197); at 08:30 UTC the daily jobs: document expiry and retention (§22). */
  async scheduled(controller, env): Promise<void> {
    if (controller.cron === DAILY_CRON) await handlersFor(env).runDaily(uuidv7());
    await publishNow(env);
  },
} satisfies ExportedHandler<Env>;
