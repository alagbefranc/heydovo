import type { RpcStub } from "@heydovo/sdk";
import { WorkerEntrypoint } from "cloudflare:workers";

import { Config } from "./config";
import { hyperdriveConnect, postgresDb, postgresStore } from "./db";
import { noActionTokens } from "./deps";
import { emailHasherFromConfig } from "./email-hash";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import type { Logger } from "./lib/logger";
import { cloudflareMailer } from "./mailer";
import { publishAndReport } from "./publisher";
import { consume } from "./queue";
import { userServiceAddressBook } from "./user-service";
import { vendorAlertRecipients } from "./vendor-service";

/**
 * notification-service, step 17 (services/notification-service/CLAUDE.md, "Built (step 17)").
 *
 * One named entrypoint per caller (infra/bindings/allow-list.json):
 * - AuthSecurityEmailApi (auth-security-service, packages/contracts
 *   NOTIFICATION_SECURITY_ENTRYPOINT): sendSecurityCode, sendEmailConfirm.
 * The default export answers `GET /health`, consumes the queue (when one is bound) and runs the
 * timed jobs: every minute the new-order reminders, daily the retention, and after each of them
 * and each queue batch the outbox publisher (src/publisher.ts). No route.
 */

const handlersCache = new WeakMap<object, Handlers>();

function handlersFor(env: Env): Handlers {
  const cached = handlersCache.get(env);
  if (cached !== undefined) return cached;
  const config = loadEnv(
    Config,
    env,
    createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }),
  );
  const handlers = createHandlers({
    flags: { newOrderAlerts: config.NEW_ORDER_ALERTS === "on" },
    store: postgresStore(hyperdriveConnect(env.HYPERDRIVE)),
    now: () => Date.now(),
    logger: (correlationId) =>
      createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL }),
    hasher: emailHasherFromConfig(config),
    mailer: cloudflareMailer(env.EMAIL),
    addresses: userServiceAddressBook(env.USER_SERVICE as unknown as RpcStub),
    recipients: vendorAlertRecipients(env.VENDOR_SERVICE as unknown as RpcStub),
    actions: noActionTokens,
  });
  handlersCache.set(env, handlers);
  return handlers;
}

/** auth-security-service alone (D-094 item 4, D-096 item 1). */
export class AuthSecurityEmailApi extends WorkerEntrypoint<Env> {
  async sendSecurityCode(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).sendSecurityCode(input, meta);
  }

  async sendEmailConfirm(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).sendEmailConfirm(input, meta);
  }
}

/** The outbox publisher; never throws (the next minute retries). */
async function publishNow(env: Env, log: Logger): Promise<void> {
  try {
    await publishAndReport(
      postgresDb(hyperdriveConnect(env.HYPERDRIVE)),
      env as unknown as Record<string, unknown>,
      log,
    );
  } catch (error) {
    log.warn("outbox_publish_failed", { errorType: (error as Error).name });
  }
}

/** Keep equal to wrangler.jsonc's crons (a test checks). */
export const CRON = { reminders: "* * * * *", daily: "53 4 * * *" } as const;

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

  /** The inbox (D-057): an invalid message is dead-lettered, a failure retried. */
  async queue(batch, env, ctx): Promise<void> {
    const handlers = handlersFor(env);
    await consume(handlers.handleEvent, batch.messages);
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    ctx.waitUntil(publishNow(env, log));
  },

  async scheduled(controller, env): Promise<void> {
    const handlers = handlersFor(env);
    const correlationId = uuidv7();
    try {
      if (controller.cron === CRON.daily) await handlers.runDaily(correlationId);
      else await handlers.sendDueReminders(correlationId);
    } finally {
      await publishNow(env, createLogger({ service: serviceNameOf(env), correlationId }));
    }
  },
} satisfies ExportedHandler<Env>;
