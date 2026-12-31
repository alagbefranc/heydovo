import { Config } from "./config";
import { errorFields, hyperdriveConnect, sqlDb } from "./db";
import { handleEvent, typeOf } from "./events";
import type { Deps } from "./events";
import { runRetention } from "./jobs";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import type { Logger } from "./lib/logger";
import { pseudonymiserFrom } from "./pseudonym";
import { publishAndReport } from "./publisher";

/**
 * analytics-service, step 20 (services/analytics-service/CLAUDE.md): it keeps pseudonymised facts
 * from the business events (`queue`), runs its daily retention (`scheduled`) and answers
 * `GET /health`. No route and no entrypoint: the reports (src/metrics.ts) have no caller until
 * packages/contracts gives admin-service the read methods.
 */

/** Everything the events and the daily job need, from the checked environment. */
function start(env: Env): { deps: Deps; log: Logger } {
  const correlationId = uuidv7();
  const config = loadEnv(Config, env, createLogger({ service: serviceNameOf(env), correlationId }));
  const log = createLogger({
    service: config.SERVICE_NAME,
    correlationId,
    level: config.LOG_LEVEL,
  });
  return {
    log,
    deps: {
      connect: hyperdriveConnect(env.HYPERDRIVE, log),
      pseudonymise: pseudonymiserFrom(config),
      now: () => Date.now(),
    },
  };
}

/**
 * How long a message waits when the failure is not its own (the database, the configuration): 30 s,
 * 2.5 min, 12.5 min, then an hour (as catalogue-quotes-service, D-211), so an outage of up to 75
 * minutes sends nothing to the dead-letter queue. The number of tries is wrangler.jsonc's
 * `max_retries`.
 */
const backOff = (attempts: number) => Math.min(30 * 5 ** (attempts - 1), 3600);

export default {
  fetch(request, env): Response {
    const correlationId = correlationIdFrom(request);
    const log = createLogger({ service: serviceNameOf(env), correlationId });
    try {
      const config = loadEnv(Config, env, log);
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
      if (status >= 500) log.error("request_failed", { status });
      return json(body, status, correlationId);
    }
  },

  /**
   * Each message on its own: taken, seen before or not kept is acknowledged; anything else is
   * retried, so after the queue's retries it ends in the dead-letter queue: within minutes when it
   * can never be taken, later and later when it could (`backOff`). A line names the event's type and
   * the outcome only.
   */
  async queue(batch, env): Promise<void> {
    let started: ReturnType<typeof start>;
    try {
      started = start(env);
    } catch {
      for (const message of batch.messages) {
        message.retry({ delaySeconds: backOff(message.attempts) });
      }
      return;
    }
    const { deps, log } = started;
    let erased = false;
    for (const message of batch.messages) {
      const type = typeOf(message.body) ?? "unknown";
      try {
        const outcome = await handleEvent(deps, batch.queue, message.body);
        if (outcome === "invalid" || outcome === "wrong_queue") {
          log.error("event_refused", { type, outcome, attempt: message.attempts });
          message.retry({ delaySeconds: 30 });
          continue;
        }
        if (type === "user.closed") {
          erased = true;
          // Committed with the event: a repeat erases nothing and says nothing (docs/THREAT_MODEL.md).
          if (outcome === "processed") log.info("erasure_done", { people: 1 });
        }
        message.ack();
      } catch (error) {
        log.error("event_failed", { type, attempt: message.attempts, ...errorFields(error) });
        message.retry({ delaySeconds: backOff(message.attempts) });
      }
    }
    // An answer that could not be sent stays in the outbox for the next run.
    if (erased) await publish(deps, env, log);
  },

  /** Daily: any erasure answer the outbox still holds, then retention. */
  async scheduled(_controller, env): Promise<void> {
    const { deps, log } = start(env);
    await publish(deps, env, log);
    await runRetention(deps, log);
  },
} satisfies ExportedHandler<Env>;

async function publish(deps: Deps, env: Env, log: Logger): Promise<void> {
  try {
    await publishAndReport(sqlDb(deps.connect), env as unknown as Record<string, unknown>, log);
  } catch (error) {
    log.error("outbox_failed", errorFields(error));
  }
}
