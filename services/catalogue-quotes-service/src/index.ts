import { Uuid } from "@heydovo/contracts";
import type { RpcStub } from "@heydovo/sdk";
import { WorkerEntrypoint } from "cloudflare:workers";

import { cloudflarePictures, r2Photos } from "./adapters";
import { Config } from "./config";
import { hyperdriveConnect, postgresDb, postgresStore } from "./db";
import { vendorsFrom } from "./deps";
import { contractType, notActedOn, sentHere } from "./events";
import { createHandlers } from "./handlers";
import type { Handlers } from "./handlers";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { AppError, methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import { publishAndReport } from "./publisher";
import { RESTRICTED_WORDS } from "./restricted-words";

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
 *   uploadProductImage, getProductImages, submitQuote; and the menu import's eight methods
 *   (addImportPage not built: UNAVAILABLE, src/handlers.ts `notBuilt`)
 * This service is not guarded in infra/bindings/allow-list.json (owner question): until it is,
 * the entrypoint names are the contract between callers and this Worker.
 * The default export answers `GET /health`, runs the scheduled jobs and takes consumed events
 * from this service's inbox (`queue`, D-211); the Worker has no route. Events this service writes
 * leave through the outbox publisher (`publishNow`, D-212).
 */

/** Before a failed event is tried again; longer each time when the failure is not the message's. */
const RETRY_SECONDS = 30;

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
    restricted: RESTRICTED_WORDS,
  });
  handlersCache.set(env, handlers);
  return handlers;
}

/** The outbox publisher (src/publisher.ts, D-212). Never throws: what it misses, the next run sends. */
async function publishNow(env: Env): Promise<void> {
  const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
  try {
    await publishAndReport(
      postgresDb(hyperdriveConnect(env.HYPERDRIVE, log)),
      env as unknown as Record<string, unknown>,
      log,
    );
  } catch (error) {
    log.warn("outbox_publish_failed", {
      errorType: error instanceof Error ? error.name : typeof error,
    });
  }
}

/**
 * A call that can write an event: its events leave once the answer is given, and also when the
 * answer failed, since the change may have committed; the minute's run sends what this missed.
 */
async function written<T>(env: Env, ctx: ExecutionContext, answer: Promise<T>): Promise<T> {
  try {
    return await answer;
  } finally {
    ctx.waitUntil(publishNow(env));
  }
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
    return written(this.env, this.ctx, handlersFor(this.env).createQuoteRequest(input, meta));
  }

  async acceptQuote(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).acceptQuote(input, meta));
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
    return written(this.env, this.ctx, handlersFor(this.env).upsertProduct(input, meta));
  }

  async bulkUpload(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).bulkUpload(input, meta));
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
    return written(this.env, this.ctx, handlersFor(this.env).setProductStock(input, meta));
  }

  async uploadProductImage(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).uploadProductImage(input, meta);
  }

  async getProductImages(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getProductImages(input, meta);
  }

  async submitQuote(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).submitQuote(input, meta));
  }

  async startImport(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).startImport(input, meta);
  }

  async addImportRows(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).addImportRows(input, meta);
  }

  async addImportPage(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).addImportPage(input, meta);
  }

  async getImport(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).getImport(input, meta);
  }

  async listImports(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).listImports(input, meta);
  }

  async saveImportItem(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).saveImportItem(input, meta);
  }

  async publishImport(input: unknown, meta: unknown): Promise<unknown> {
    return written(this.env, this.ctx, handlersFor(this.env).publishImport(input, meta));
  }

  async discardImport(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).discardImport(input, meta);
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
   * Our inbox (wrangler.jsonc: batches of 10, 4 retries, then the dead-letter queue). An event the
   * contract does not send here is refused, handled or not (`sentHere`). One sent here that
   * changes nothing is acknowledged (`notActedOn`). The rest are acknowledged once processed, or
   * when they are duplicates; then the outbox is published (the answer to `user.closed`). A
   * failure that is not the message's own (the database, the configuration) waits longer each
   * time, over an hour in all, so a short outage loses no store's status; a message that breaks
   * its contract goes to the dead-letter queue within minutes.
   */
  async queue(batch, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    for (const message of batch.messages) {
      const type = contractType(message.body);
      if (!sentHere(message.body)) {
        log.error("event_not_sent_here", { type, attempts: message.attempts });
        message.retry({ delaySeconds: RETRY_SECONDS });
        continue;
      }
      if (notActedOn(message.body) !== undefined) {
        log.info("event_not_acted_on", { type });
        message.ack();
        continue;
      }
      try {
        await handlersFor(env).handleEvent(message.body);
        message.ack();
      } catch (error) {
        const code = error instanceof AppError ? error.code : undefined;
        const eventId = Uuid.safeParse((message.body as { id?: unknown }).id);
        log.error("event_failed", {
          type,
          eventId: eventId.success ? eventId.data : undefined,
          attempts: message.attempts,
          errorType: error instanceof Error ? error.name : typeof error,
          code,
        });
        message.retry({
          delaySeconds:
            code === "VALIDATION_FAILED"
              ? RETRY_SECONDS
              : Math.min(RETRY_SECONDS * 5 ** (message.attempts - 1), 3600),
        });
      }
    }
    await publishNow(env);
  },

  /**
   * Every minute: quote and import expiry, embeddings, then the outbox; daily: retention
   * (src/jobs.ts).
   */
  async scheduled(controller, env): Promise<void> {
    const handlers = handlersFor(env);
    if (controller.cron === MINUTE_CRON) {
      await handlers.runMinute(uuidv7());
      await publishNow(env);
    } else await handlers.runDaily(uuidv7());
  },
} satisfies ExportedHandler<Env>;
