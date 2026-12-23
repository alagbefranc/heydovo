import { WorkerEntrypoint } from "cloudflare:workers";

import { Config } from "./config";
import type { Deps } from "./deps";
import { handleEvent, onItsQueue } from "./events";
import { handle } from "./handlers";
import { runDaily, runSweep } from "./jobs";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import { errorFields, refuse } from "./refuse";
import { depsFor } from "./wiring";

/**
 * admin-service, step 19 (services/admin-service/CLAUDE.md, "Built"): the review queue, the audit
 * log, and the settings and flags kept for the platform.
 *
 * AdminPortalApi (api-gateway, packages/contracts WEB_ENTRYPOINT["admin-portal"]) is the one
 * entrypoint: exactly the contract's methods, each with the verified staff `actor` the gateway
 * builds (docs/AUTH.md §6). The default export answers `GET /health`, runs the jobs, and takes the
 * consumed events (`queue`, no queue bound yet); no route.
 */
export class AdminPortalApi extends WorkerEntrypoint<Env> {
  async listReviewItems(input: unknown, meta: unknown): Promise<unknown> {
    return handle(depsFor(this.env), "listReviewItems", input, meta);
  }

  async assignReviewItem(input: unknown, meta: unknown): Promise<unknown> {
    return handle(depsFor(this.env), "assignReviewItem", input, meta);
  }

  async resolveReviewItem(input: unknown, meta: unknown): Promise<unknown> {
    return handle(depsFor(this.env), "resolveReviewItem", input, meta);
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
      if (status >= 500) log.error("request failed", errorFields(error));
      return json(body, status, correlationId);
    }
  },

  /**
   * Our inbox and the two private lanes (D-058). Processed or a duplicate is acknowledged; anything
   * else (on the wrong queue, malformed, a database that is down) is retried, and after the
   * queue's retries ends in the dead-letter queue. No body is logged. shortcut: no consumer queue
   * is bound in wrangler.jsonc yet (CLAUDE.md, Open items).
   */
  async queue(batch, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    let deps: Deps;
    try {
      deps = depsFor(env);
    } catch {
      batch.retryAll({ delaySeconds: 30 });
      return;
    }
    for (const message of batch.messages) {
      try {
        if (!onItsQueue(batch.queue, message.body)) {
          log.error("event_on_wrong_queue", { queue: batch.queue });
          throw new Error("event on the wrong queue");
        }
        await handleEvent(deps, message.body);
        message.ack();
      } catch (error) {
        log.error("event_failed", errorFields(error));
        message.retry({ delaySeconds: 30 });
      }
    }
  },

  /**
   * Every 15 minutes the sweep; once a day the purge. A run that fails is reported as failed, with
   * our own generic error: the platform logs what is thrown here whole.
   */
  async scheduled({ cron }, env): Promise<void> {
    const correlationId = uuidv7();
    try {
      const deps = depsFor(env);
      await (cron === "41 5 * * *" ? runDaily(deps, correlationId) : runSweep(deps, correlationId));
    } catch (error) {
      const log = createLogger({ service: serviceNameOf(env), correlationId });
      log.error("job_failed", { cron, ...errorFields(error) });
      throw refuse("UNAVAILABLE");
    }
  },
} satisfies ExportedHandler<Env>;
