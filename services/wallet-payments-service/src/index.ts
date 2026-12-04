import { WorkerEntrypoint } from "cloudflare:workers";
import type { RpcStub } from "@heydovo/sdk";

import { authSecurityFrom } from "./auth-security";
import { Config } from "./config";
import { hyperdriveConnect, postgresStore } from "./db";
import type { Deps } from "./deps";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import { stripeOverFetch } from "./stripe-fetch";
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
 *   dispute_outcome), compensateVendor, getBalance
 * - AdminApi: getLedger, runPayouts, refund (goodwill, other), closeWallet, getChargebackCase,
 *   submitChargebackEvidence, getBalance
 * - AgentReadApi: getBalance, createTopUpLink (both answer as D-089's wallet that holds nothing)
 * - UserServiceApi: getBalance, closeWallet
 * - SecurePagesApi: createTopUpLink, getCheckoutUrl, closeWallet
 * - VendorPortalApi: getVendorStatement, listVendorPayouts, getVendorEarnings,
 *   createConnectOnboardingLink
 * The default export has no RPC methods: `GET /health`, `POST /webhooks/stripe` and the daily job.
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
    now: () => Date.now(),
    logger,
    urls: { securePages: config.SECURE_PAGES_URL, vendorPortal: config.VENDOR_PORTAL_URL },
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

/** order-booking-service alone. */
export class OrderBookingApi extends WorkerEntrypoint<Env> {
  async hold(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).hold(input, meta);
  }

  async capture(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).capture(input, meta);
  }

  async release(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).release(input, meta);
  }

  async createPaymentLink(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).createPaymentLink(input, meta);
  }

  /** System reasons and dispute_outcome only. */
  async refund(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).refund(input, meta);
  }

  async compensateVendor(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).compensateVendor(input, meta);
  }

  async getBalance(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getBalance(input, meta);
  }
}

/** admin-service alone. */
export class AdminApi extends WorkerEntrypoint<Env> {
  async getLedger(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getLedger(input, meta);
  }

  async runPayouts(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).runPayouts(input, meta);
  }

  /** goodwill and other only, always with staff approvals. */
  async refund(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).refundAdmin(input, meta);
  }

  async closeWallet(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).closeWallet(input, meta);
  }

  async getChargebackCase(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getChargebackCase(input, meta);
  }

  async submitChargebackEvidence(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).submitChargebackEvidence(input, meta);
  }

  async getBalance(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getBalance(input, meta);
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
    return h(this.env).closeWallet(input, meta);
  }
}

/** api-gateway, for the secure pages (D-021: it resolved the link; never a token here). */
export class SecurePagesApi extends WorkerEntrypoint<Env> {
  async createTopUpLink(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).createTopUpLink(input, meta);
  }

  async getCheckoutUrl(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).getCheckoutUrl(input, meta);
  }

  async closeWallet(input: unknown, meta: unknown): Promise<unknown> {
    return h(this.env).closeWallet(input, meta);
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
    return h(this.env).createConnectOnboardingLink(input, meta);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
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

  /** The daily job: points expiry (D-089 item 7). Payouts are started by admin-service for now. */
  async scheduled(_controller, env): Promise<void> {
    await h(env).runDaily(uuidv7());
  },
} satisfies ExportedHandler<Env>;
