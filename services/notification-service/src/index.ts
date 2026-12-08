import type { RpcStub } from "@heydovo/sdk";
import { WorkerEntrypoint } from "cloudflare:workers";

import { Config } from "./config";
import { hyperdriveConnect, postgresDb, postgresStore } from "./db";
import { noActionTokens, noSecureLinks } from "./deps";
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
import { webPushSender } from "./web-push";

/**
 * notification-service, step 17 (services/notification-service/CLAUDE.md, "Built (step 17)").
 *
 * One named entrypoint per caller (infra/bindings/allow-list.json):
 * - AuthSecurityEmailApi (auth-security-service, packages/contracts
 *   NOTIFICATION_SECURITY_ENTRYPOINT): sendSecurityCode, sendEmailConfirm.
 * - VendorPortalApi (api-gateway, a vendor session): the push subscriptions and choices.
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
    flags: {
      newOrderAlerts: config.NEW_ORDER_ALERTS === "on",
      pinResetEmail: config.PIN_RESET_EMAIL === "on",
      readyPrompts: config.READY_PROMPTS === "on",
    },
    store: postgresStore(hyperdriveConnect(env.HYPERDRIVE)),
    now: () => Date.now(),
    logger: (correlationId) =>
      createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL }),
    hasher: emailHasherFromConfig(config),
    mailer: cloudflareMailer(env.EMAIL),
    addresses: userServiceAddressBook(env.USER_SERVICE as unknown as RpcStub),
    recipients: vendorAlertRecipients(env.VENDOR_SERVICE as unknown as RpcStub),
    actions: noActionTokens,
    links: noSecureLinks,
    push:
      config.VAPID_PUBLIC_KEY !== undefined &&
      config.VAPID_PRIVATE_KEY !== undefined &&
      config.VAPID_SUBJECT !== undefined
        ? webPushSender(
            {
              publicKey: config.VAPID_PUBLIC_KEY,
              privateKey: config.VAPID_PRIVATE_KEY,
              subject: config.VAPID_SUBJECT,
            },
            (request) => fetch(request, { signal: AbortSignal.timeout(5_000) }),
          )
        : undefined,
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

/**
 * api-gateway alone, with a vendor session (WEB_ENTRYPOINT "vendor-portal"; an allow-list row
 * first): the staff member's push subscriptions and choices.
 */
export class VendorPortalApi extends WorkerEntrypoint<Env> {
  async savePushSubscription(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).savePushSubscription(input, meta);
  }

  async deletePushSubscription(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).deletePushSubscription(input, meta);
  }

  async getPreferences(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getPreferences(input, meta);
  }

  async setPreference(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).setPreference(input, meta);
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
    const emailEvents = (env as { EMAIL_EVENTS_QUEUE?: unknown }).EMAIL_EVENTS_QUEUE;
    // Email Service's events arrive on their own queue (src/email-events.ts), never mixed with ours.
    if (typeof emailEvents === "string" && batch.queue === emailEvents) {
      await consume(handlers.handleEmailEvent, batch.messages);
      return;
    }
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
