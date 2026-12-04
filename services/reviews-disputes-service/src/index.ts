import { SETTINGS_DEFAULTS } from "@heydovo/contracts";
import { WorkerEntrypoint } from "cloudflare:workers";

import { Config } from "./config";
import { hyperdriveConnect, postgresStore } from "./db";
import type { EvidenceBucket, EvidenceCopies } from "./deps";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { AppError, methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";

/**
 * reviews-disputes-service, step 15: reviews, vendor replies, disputes and their outcomes
 * (services/reviews-disputes-service/CLAUDE.md, "Built (step 15)").
 *
 * One named entrypoint per caller, each exposing only the methods the contract lets that caller
 * use, built by composition (RPC exposes inherited methods, so none extends another):
 * - AgentReviewsApi (agent-orchestrator): createReview, openDispute, addDisputeMessage
 * - AdminReviewsApi (admin-service): hideReview, addDisputeMessage, resolveDispute
 * - VendorPortalApi (api-gateway, packages/contracts WEB_ENTRYPOINT["vendor-portal"]):
 *   replyToReview, listVendorReviews, addDisputeMessage (the verified vendor actor)
 * reviews-disputes-service is not a guarded service (infra/bindings/allow-list.json), so these
 * need no allow-list rows; each caller binds its own when it is built.
 * The default export answers `GET /health`, runs the timers and the daily job, and takes the
 * consumed events (`queue`, no queue bound yet); no route.
 */

const handlersCache = new WeakMap<object, Handlers>();

/** The R2 binding as the narrow interface the logic uses (never a read of a file's bytes). */
export function evidenceBucket(bucket: R2Bucket): EvidenceBucket {
  return {
    exists: async (key) => (await bucket.head(key)) !== null,
    delete: (keys) => bucket.delete(keys),
  };
}

interface CopiesBinding {
  eraseCopies(input: unknown): Promise<unknown>;
}

/** r2-backup's EvidenceCopiesApi; its answer checked against the contract (D-061). */
export function evidenceCopies(binding: CopiesBinding): EvidenceCopies {
  return {
    async eraseCopies(input) {
      const out = (await binding.eraseCopies(input)) as { copiesDeleted?: unknown };
      if (typeof out.copiesDeleted !== "number") throw new Error("eraseCopies answer");
      return { copiesDeleted: out.copiesDeleted };
    },
  };
}

/**
 * Each door speaks for one kind of author only (the agent for the customer, admin-service for
 * staff, the portal for the vendor): any other is refused as invalid before anything runs.
 */
const authorType = (input: unknown): unknown =>
  (input as { author?: { type?: unknown } } | null)?.author?.type;
const INVALID = { invalid: true };

function handlersFor(env: Env): Handlers {
  const cached = handlersCache.get(env);
  if (cached !== undefined) return cached;
  const config = loadEnv(
    Config,
    env,
    createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }),
  );
  const handlers = createHandlers({
    store: postgresStore(
      hyperdriveConnect(
        env.HYPERDRIVE,
        createLogger({
          service: config.SERVICE_NAME,
          correlationId: uuidv7(),
          level: config.LOG_LEVEL,
        }),
      ),
    ),
    now: () => Date.now(),
    logger: (correlationId) =>
      createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL }),
    evidence: evidenceBucket(env.EVIDENCE_BUCKET),
    copies: evidenceCopies(env.EVIDENCE_COPIES as unknown as CopiesBinding),
    // The settings KV is not bound to this service yet: the contract's defaults [stand-in].
    settings: SETTINGS_DEFAULTS,
  });
  handlersCache.set(env, handlers);
  return handlers;
}

/** agent-orchestrator alone: the customer's review and dispute, and their side of the thread. */
export class AgentReviewsApi extends WorkerEntrypoint<Env> {
  async createReview(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).createReview(input, meta);
  }

  async openDispute(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).openDispute(input, meta);
  }

  async addDisputeMessage(input: unknown, meta: unknown): Promise<unknown> {
    const ok = authorType(input) === "customer";
    return handlersFor(this.env).addDisputeMessage(ok ? input : INVALID, meta);
  }
}

/** admin-service alone: hiding a review, staff in a thread, and the decision. */
export class AdminReviewsApi extends WorkerEntrypoint<Env> {
  async hideReview(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).hideReview(input, meta);
  }

  async addDisputeMessage(input: unknown, meta: unknown): Promise<unknown> {
    const ok = authorType(input) === "staff";
    return handlersFor(this.env).addDisputeMessage(ok ? input : INVALID, meta);
  }

  async resolveDispute(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).resolveDispute(input, meta);
  }
}

/** api-gateway alone, for the vendor portal (D-028): the verified vendor actor only. */
export class VendorPortalApi extends WorkerEntrypoint<Env> {
  async replyToReview(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).replyToReview(input, meta);
  }

  async listVendorReviews(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).listVendorReviews(input, meta);
  }

  async addDisputeMessage(input: unknown, meta: unknown): Promise<unknown> {
    const ok = authorType(input) === "vendor";
    return handlersFor(this.env).addDisputeMessage(ok ? input : INVALID, meta);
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
   * The events this service consumes (src/events.ts): processed or a duplicate is acknowledged;
   * anything else is retried (an event that arrived before the one it follows, a database that
   * is down, a message that breaks its contract), so after the queue's retries it ends in the
   * dead-letter queue. No body is logged. shortcut: no consumer queue is bound in wrangler.jsonc
   * yet (CLAUDE.md, Open items); until then nothing delivers here but the tests.
   */
  async queue(batch, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    let handlers: Handlers;
    try {
      handlers = handlersFor(env);
    } catch {
      batch.retryAll({ delaySeconds: 30 });
      return;
    }
    for (const message of batch.messages) {
      try {
        await handlers.handleEvent(message.body);
        message.ack();
      } catch (error) {
        log.error("event_failed", {
          errorType: error instanceof Error ? error.name : typeof error,
          code: error instanceof AppError ? error.code : undefined,
        });
        message.retry({ delaySeconds: 30 });
      }
    }
  },

  /** The dispute timers (every 15 minutes) and the daily privacy job. */
  async scheduled(controller, env): Promise<void> {
    const handlers = handlersFor(env);
    if (controller.cron === "23 5 * * *") await handlers.runDaily(uuidv7());
    else await handlers.runTimers(uuidv7());
  },
} satisfies ExportedHandler<Env>;
