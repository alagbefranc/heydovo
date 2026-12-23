import type { RpcStub } from "@heydovo/sdk";
import { WorkerEntrypoint } from "cloudflare:workers";

import { cloudflarePictures, r2Photos } from "./adapters";
import { Config } from "./config";
import { hyperdriveConnect, postgresStore } from "./db";
import { vendorsFrom } from "./deps";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { AppError, methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";

/**
 * catalogue-quotes-service, step 11: listings, hybrid search and ranking, quotes
 * (services/catalogue-quotes-service/CLAUDE.md, "Built (step 11)").
 *
 * One named entrypoint per calling Worker (docs/BUILD_PLAN.md, "In every service step"), each
 * exposing only methods the contract lets that caller use, built by composition (RPC exposes
 * inherited methods, so none extends another):
 * - AgentOrchestratorApi (agent-orchestrator): searchProducts, searchServices,
 *   createQuoteRequest, acceptQuote
 * - McpConnectorApi (mcp-connector-service): searchProducts, searchServices
 * - OrderBookingApi (order-booking-service): getProducts, getService (D-138)
 * - AdminApi (admin-service): getRankingWeights
 * - VendorPortalApi (api-gateway, WEB_ENTRYPOINT): upsertProduct, bulkUpload, upsertService,
 *   listVendorProducts, listVendorServices, getVendorProduct, getVendorService, setProductStock,
 *   uploadProductImage, getProductImages, submitQuote
 * This service is not guarded in infra/bindings/allow-list.json (owner question): until it is,
 * the entrypoint names are the contract between callers and this Worker.
 * The default export answers `GET /health`, runs the scheduled jobs and takes consumed events
 * (`queue`, not bound yet); the Worker has no route.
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
    vendors: vendorsFrom(env.VENDOR_SERVICE as unknown as RpcStub),
    embedder: undefined,
    pictures: cloudflarePictures(env.IMAGES),
    photos: r2Photos(env.PRODUCT_IMAGES),
  });
  handlersCache.set(env, handlers);
  return handlers;
}

/** agent-orchestrator alone. */
export class AgentOrchestratorApi extends WorkerEntrypoint<Env> {
  async searchProducts(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).searchProducts(input, meta);
  }

  async searchServices(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).searchServices(input, meta);
  }

  async createQuoteRequest(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).createQuoteRequest(input, meta);
  }

  async acceptQuote(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).acceptQuote(input, meta);
  }
}

/** mcp-connector-service alone. */
export class McpConnectorApi extends WorkerEntrypoint<Env> {
  async searchProducts(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).searchProducts(input, meta);
  }

  async searchServices(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).searchServices(input, meta);
  }
}

/** order-booking-service alone. */
export class OrderBookingApi extends WorkerEntrypoint<Env> {
  async getProducts(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getProducts(input, meta);
  }

  async getService(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getService(input, meta);
  }
}

/** admin-service alone. */
export class AdminApi extends WorkerEntrypoint<Env> {
  async getRankingWeights(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getRankingWeights(input, meta);
  }
}

/** api-gateway alone, for the vendor portal (D-028); the actor is the gateway's verified one. */
export class VendorPortalApi extends WorkerEntrypoint<Env> {
  async upsertProduct(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).upsertProduct(input, meta);
  }

  async bulkUpload(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).bulkUpload(input, meta);
  }

  async upsertService(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).upsertService(input, meta);
  }

  async listVendorProducts(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).listVendorProducts(input, meta);
  }

  async listVendorServices(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).listVendorServices(input, meta);
  }

  async getVendorProduct(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getVendorProduct(input, meta);
  }

  async getVendorService(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getVendorService(input, meta);
  }

  async setProductStock(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).setProductStock(input, meta);
  }

  async uploadProductImage(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).uploadProductImage(input, meta);
  }

  async getProductImages(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getProductImages(input, meta);
  }

  async submitQuote(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).submitQuote(input, meta);
  }
}

const MINUTE_CRON = "* * * * *";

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
   * anything else is retried, so a message that breaks its contract ends in the dead-letter queue
   * after the queue's retries. shortcut: no consumer queue is bound in wrangler.jsonc yet (a
   * queue binding is an infra/bindings/allow-list.json row, and `user.closed` does not list this
   * service as a consumer: both the owner's, docs/PENDING.md "Step 11"); until then nothing
   * delivers here.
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

  /** Every minute: embeddings and quote expiry; daily: retention (src/jobs.ts). */
  async scheduled(controller, env): Promise<void> {
    const handlers = handlersFor(env);
    if (controller.cron === MINUTE_CRON) await handlers.runMinute(uuidv7());
    else await handlers.runDaily(uuidv7());
  },
} satisfies ExportedHandler<Env>;
