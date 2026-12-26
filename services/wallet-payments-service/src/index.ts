import { WorkerEntrypoint } from "cloudflare:workers";
import type { RpcStub } from "@heydovo/sdk";

import { authSecurityFrom } from "./auth-security";
import { Config } from "./config";
import { everyMinute } from "./cron";
import { hyperdriveConnect, postgresDb, postgresStore } from "./db";
import type { Deps } from "./deps";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import type { Logger } from "./lib/logger";
import { DAILY_CRON } from "./privacy";

/** The one queue this Worker consumes: `heydovo-<env>-wallet-payments-service-from-auth-security`. */
const FREEZE_LANE = "-wallet-payments-service-from-auth-security";
import { publish } from "./publisher";
import { stripeOverFetch } from "./stripe-fetch";
import { payoutEmailFrom, vendorTimezoneFrom } from "./vendor-service";
import { handleStripeWebhook } from "./webhook";
import type { WebhookSecrets } from "./webhook";

/**
 * wallet-payments-service, step 12: the only service that moves money (services/wallet-payments-
 * service/CLAUDE.md, "Built (step 12)"). D-089: the Vault and Dovo Points, no customer balance.
 *
 * One named entrypoint per caller group (packages/contracts WALLET_ENTRYPOINTS, docs/AUTH.md §6;
 * infra/bindings/allow-list.json), each exposing only its own methods and built by composition
 * (RPC exposes inherited methods, so none extends another):
 * - OrderBookingApi: hold, capture, release, createPaymentLink, refund (system reasons and
 *   dispute_outcome), compensateVendor, getBalance, getDefaultCard (D-156)
 * - AdminApi: getLedger, runPayouts, refund (goodwill, other), closeWallet, getChargebackCase,
 *   submitChargebackEvidence, getBalance
 * - AgentReadApi: getBalance, createTopUpLink (both answer as D-089's wallet that holds nothing)
 * - AgentApi: createVaultLink (agent-orchestrator alone, D-156)
 * - UserServiceApi: getBalance, closeWallet
 * - SecurePagesApi: createTopUpLink, getCheckoutUrl, getPaymentSession, closeWallet, and the
 *   Vault page's getVault, startCardSetup, setDefaultCard, removeCard, and the approve page's
 *   listCards (D-156; src/vault.ts; none writes an event, so none runs the publisher)
 * - VendorPortalApi: getVendorStatement, listVendorPayouts, getVendorEarnings,
 *   createConnectOnboardingLink, getPayoutSetup
 * The default export has no RPC methods: `GET /health`, `POST /webhooks/stripe`, the daily job and
 * the outbox publisher every minute (also after each call or webhook that may write an event).
 */

interface Built {
  deps: Deps;
  handlers: Handlers;
  secrets: WebhookSecrets;
}

const cache = new WeakMap<object, Built>();

function build(env: Env): Built {
  const cached = cache.get(env);
  if (cached !== undefined) return cached;
  const config = loadEnv(
    Config,
    env,
    createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }),
  );
  const logger = (correlationId: string) =>
    createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
  const deps: Deps = {
    store: postgresStore(hyperdriveConnect(env.HYPERDRIVE)),
    stripe: stripeOverFetch({
      secretKey: config.STRIPE_SECRET_KEY,
      fetch: (input, init) => fetch(input, init),
    }),
    // The sdk client sends `(input, meta)` over the binding; a Service binding is that stub.
    auth: authSecurityFrom(env.AUTH_SECURITY as unknown as RpcStub),
    vendorTimezone: vendorTimezoneFrom(
      env.VENDOR_SERVICE as unknown as RpcStub | undefined,
      logger,
    ),
    payoutEmail: payoutEmailFrom(env.VENDOR_SERVICE as unknown as RpcStub | undefined, logger),
    now: () => Date.now(),
    logger,
    urls: { securePages: config.SECURE_PAGES_URL, vendorPortal: config.VENDOR_PORTAL_URL },
    payLinkMode: config.PAY_LINK_MODE,
    payoutSetup: config.PAYOUT_SETUP_ENABLED === "true",
    livemode: config.ENVIRONMENT === "prod",
  };
  const built: Built = {
    deps,
    handlers: createHandlers(deps),
    secrets: {
      platform: config.STRIPE_WEBHOOK_SECRET,
      connect: config.STRIPE_CONNECT_WEBHOOK_SECRET,
    },
  };
  cache.set(env, built);
  return built;
}

const h = (env: Env) => build(env).handlers;

/**
 * The outbox publisher (src/publisher.ts) needs only the database and the queues, never the Stripe
 * configuration, so events already written still go out while a secret is missing.
 */
const publishNow = (env: Env, log: Logger) =>
  publish(
    postgresDb(hyperdriveConnect(env.HYPERDRIVE)),
    env as unknown as Record<string, unknown>,
    log,
  );

/** The publisher after a call that may write events: never fails the call; the minute sweep retries. */
function publishLater(env: Env, ctx: ExecutionContext): void {
  const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
  ctx.waitUntil(
    publishNow(env, log).catch((error: unknown) => {
      log.warn("outbox_publish_failed", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }),
  );
}

/** order-booking-service alone. */
export class OrderBookingApi extends WorkerEntrypoint<Env> {
  async hold(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .hold(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  async capture(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .capture(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  async release(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .release(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  async createPaymentLink(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .createPaymentLink(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  /** System reasons and dispute_outcome only. */
  async refund(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .refund(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  async compensateVendor(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .compensateVendor(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  async getBalance(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getBalance(input, meta);
  }

  /** The Vault's default card for the summary (D-156): brand and last 4, no expiry. */
  async getDefaultCard(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getDefaultCard(input, meta);
  }
}

/** admin-service alone. */
export class AdminApi extends WorkerEntrypoint<Env> {
  async getLedger(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getLedger(input, meta);
  }

  async runPayouts(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .runPayouts(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  /** goodwill and other only, always with staff approvals. */
  async refund(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .refundAdmin(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  async closeWallet(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .closeWallet(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  async getChargebackCase(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getChargebackCase(input, meta);
  }

  async submitChargebackEvidence(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .submitChargebackEvidence(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  async getBalance(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getBalance(input, meta);
  }
}

/** agent-orchestrator alone (D-156 item 2): the Vault link, which never goes to Muse. */
export class AgentApi extends WorkerEntrypoint<Env> {
  async createVaultLink(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).createVaultLink(input, meta);
  }
}

/** agent-orchestrator and mcp-connector-service: nothing here moves money. */
export class AgentReadApi extends WorkerEntrypoint<Env> {
  async getBalance(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getBalance(input, meta);
  }

  async createTopUpLink(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).createTopUpLink(input, meta);
  }
}

/** user-service alone. */
export class UserServiceApi extends WorkerEntrypoint<Env> {
  async getBalance(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getBalance(input, meta);
  }

  async closeWallet(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .closeWallet(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }
}

/** api-gateway, for the secure pages (D-021: it resolved the link; never a token here). */
export class SecurePagesApi extends WorkerEntrypoint<Env> {
  async createTopUpLink(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .createTopUpLink(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  async getCheckoutUrl(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .getCheckoutUrl(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  /** The pay page's card form (D-152): a read, nothing to publish. */
  async getPaymentSession(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getPaymentSession(input, meta);
  }

  async closeWallet(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .closeWallet(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  async getVault(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getVault(input, meta);
  }

  async startCardSetup(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).startCardSetup(input, meta);
  }

  async setDefaultCard(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).setDefaultCard(input, meta);
  }

  async removeCard(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).removeCard(input, meta);
  }

  async listCards(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).listCards(input, meta);
  }
}

/** api-gateway, for the vendor portal (the verified actor; D-028, D-036, D-047). */
export class VendorPortalApi extends WorkerEntrypoint<Env> {
  async getVendorStatement(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getVendorStatement(input, meta);
  }

  async listVendorPayouts(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).listVendorPayouts(input, meta);
  }

  async getVendorEarnings(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getVendorEarnings(input, meta);
  }

  async createConnectOnboardingLink(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env)
      .createConnectOnboardingLink(input, meta)
      .finally(() => {
        publishLater(this.env, this.ctx);
      });
  }

  async getPayoutSetup(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getPayoutSetup(input, meta);
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const correlationId = correlationIdFrom(request);
    let log = createLogger({ service: serviceNameOf(env), correlationId });
    try {
      const config = loadEnv(Config, env, log);
      log = createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
      const { pathname } = new URL(request.url);
      if (pathname === "/health") {
        if (request.method !== "GET") throw methodNotAllowed();
        return json(
          { status: "ok", service: config.SERVICE_NAME, environment: config.ENVIRONMENT },
          200,
          correlationId,
        );
      }
      if (pathname === "/webhooks/stripe") {
        if (request.method !== "POST") throw methodNotAllowed();
        const built = build(env);
        const { status, outcome } = await handleStripeWebhook(
          built.deps,
          built.secrets,
          request,
          correlationId,
        );
        if (status === 200) publishLater(env, ctx);
        return json(
          { received: status === 200, outcome: status === 200 ? outcome : undefined },
          status,
          correlationId,
        );
      }
      throw notFound();
    } catch (error) {
      const { status, body } = toErrorBody(error, correlationId);
      if (status >= 500)
        log.error("request failed", {
          errorType: error instanceof Error ? error.name : typeof error,
        });
      return json(body, status, correlationId);
    }
  },

  /**
   * Every minute the sweep of expired links on our pay page (D-152), the lapse alert (D-165) and
   * the outbox publisher; at DAILY_CRON first the daily job, points expiry (D-089 item 7). Payouts
   * are started by admin-service for now.
   */
  async scheduled(controller, env): Promise<void> {
    const correlationId = uuidv7();
    const log = createLogger({ service: serviceNameOf(env), correlationId });
    try {
      if (controller.cron === DAILY_CRON) await h(env).runDaily(correlationId);
      // The sweep and the lapse alert, each logged, not thrown: the publisher below still runs (it
      // needs no Stripe configuration). The alert's minute is the cron's own (src/cron.ts).
      else await everyMinute(() => h(env), controller.scheduledTime, correlationId, log);
    } finally {
      // Logged, not thrown: a daily job's own error is never hidden by a failed publish.
      await publishNow(env, log).catch((error: unknown) => {
        log.warn("outbox_publish_failed", {
          errorType: error instanceof Error ? error.name : typeof error,
        });
      });
    }
  },

  /**
   * auth-security's private lane to the wallet (D-058): a freeze (`security.block_set`) closes the
   * customer's links on our pay page at once (D-152, src/links.ts `freezeLinks`). The lane carries
   * nothing else; anything else, or a failure, is retried, then dead-lettered.
   */
  async queue(batch, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    for (const message of batch.messages) {
      try {
        const body = message.body as { type?: unknown } | null;
        if (!batch.queue.endsWith(FREEZE_LANE) || body?.type !== "security.block_set")
          throw new Error("event on the wrong queue");
        const outcome = await h(env).handleEvent(message.body);
        log.info("event", { type: body.type, outcome });
        message.ack();
      } catch (error) {
        log.warn("event_retried", {
          errorType: error instanceof Error ? error.name : typeof error,
          attempts: message.attempts,
        });
        message.retry({ delaySeconds: 30 });
      }
    }
  },
} satisfies ExportedHandler<Env>;
