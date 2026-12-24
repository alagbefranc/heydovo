import { Settings, SETTINGS_KV_KEY } from "@heydovo/contracts";
import { WorkerEntrypoint } from "cloudflare:workers";

import { Config } from "./config";
import { hyperdriveConnect, postgresDb, postgresStore } from "./db";
import { refuseEveryWebhook } from "./deps";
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
import { publishAndReport } from "./publisher";
import { uberSignatureVerifier } from "./signature";
import { pollsProvider, uberTestMode } from "./staging";
import type { TokenSource } from "./token-cache";
import { QUOTE_TIMEOUT_MS, uberDirectAdapter } from "./uber-direct";

export { UberTokenObject } from "./token-object";

/**
 * delivery-service, step 10 (services/delivery-service/CLAUDE.md, "Built (step 10)").
 * - The default entrypoint's RPC methods `quote`, `book`, `cancel`, `get` (packages/contracts;
 *   delivery-service is not a guarded service, so callers bind it when they are built and the
 *   contract's caller tables, checked by their sdk clients, say who may call what).
 * - fetch: `GET /health` and `POST /webhooks/uber-direct` (every other path 404; on staging at
 *   delivery-staging.heydovo.com, D-151; refused without UBER_DIRECT_WEBHOOK_SIGNING_KEY,
 *   src/signature.ts).
 * - queue: our inbox (`user.closed`). scheduled, every minute: snapshots, erasures, the outbox,
 *   and on staging only the poll of unfinished deliveries (src/poll.ts, D-151).
 */

const handlersCache = new WeakMap<object, Handlers>();

/** `deliveryEtaToleranceMin` from the platform settings (D-057); throws when missing or invalid. */
async function etaToleranceMin(kv: KVNamespace): Promise<number> {
  const value: unknown = await kv.get(SETTINGS_KV_KEY, "json");
  return Settings.parse(value).deliveryEtaToleranceMin;
}

function handlersFor(env: Env): Handlers {
  const cached = handlersCache.get(env);
  if (cached !== undefined) return cached;
  const config = loadEnv(
    Config,
    env,
    createLogger({ service: serviceNameOf(env), correlationId: uuidv7() }),
  );
  const clientId = config.UBER_DIRECT_CLIENT_ID;
  // One token for every isolate, from the UBER_TOKEN Durable Object (D-127), once its key is set.
  const tokenSource: TokenSource | undefined =
    config.UBER_DIRECT_TOKEN_KEY === undefined
      ? undefined
      : {
          token: (refused) =>
            env.UBER_TOKEN.get(env.UBER_TOKEN.idFromName("uber-direct")).token(refused),
        };
  if (clientId !== undefined && tokenSource === undefined && config.ENVIRONMENT !== "local") {
    // D-127: without the key every isolate asks Uber for its own token (100 an hour in all).
    createLogger({ service: config.SERVICE_NAME, correlationId: uuidv7() }).error(
      "uber_token_not_shared",
      {},
    );
  }
  const signingKey = config.UBER_DIRECT_WEBHOOK_SIGNING_KEY;
  const handlers = createHandlers({
    store: postgresStore(hyperdriveConnect(env.HYPERDRIVE)),
    now: () => Date.now(),
    logger: (correlationId) =>
      createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL }),
    ...providerWiring(config, (input, init) => fetch(input, init), tokenSource),
    quoteTimeoutMs: QUOTE_TIMEOUT_MS,
    etaToleranceMin: () => etaToleranceMin(env.CONFIG_KV),
    verifyWebhook:
      signingKey === undefined ? refuseEveryWebhook : uberSignatureVerifier(signingKey),
  });
  handlersCache.set(env, handlers);
  return handlers;
}

/**
 * The configured providers and whether the minute job polls them, from the Worker's config:
 * the Robo Courier, test mode and the poll on staging only (D-151, src/staging.ts).
 */
export function providerWiring(
  config: Config,
  fetchFn: typeof fetch,
  tokenSource: TokenSource | undefined,
): Pick<Deps, "providers" | "pollDeliveries"> {
  const { UBER_DIRECT_CLIENT_ID: clientId, UBER_DIRECT_CLIENT_SECRET: clientSecret } = config;
  const customerId = config.UBER_DIRECT_CUSTOMER_ID;
  return {
    providers:
      clientId === undefined || clientSecret === undefined || customerId === undefined
        ? {}
        : {
            uber_direct: uberDirectAdapter({
              clientId,
              clientSecret,
              customerId,
              fetch: fetchFn,
              ...(tokenSource === undefined ? {} : { tokenSource }),
              ...uberTestMode(config.ENVIRONMENT),
            }),
          },
    pollDeliveries: pollsProvider(config.ENVIRONMENT),
  };
}

const publishNow = (env: Env, log: Logger) =>
  publishAndReport(
    postgresDb(hyperdriveConnect(env.HYPERDRIVE)),
    env as unknown as Record<string, unknown>,
    log,
  );

/** The publisher after a write: never fails the call; the minute sweep retries. */
function publishLater(env: Env, ctx: ExecutionContext): void {
  const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
  ctx.waitUntil(
    publishNow(env, log).catch((error: unknown) => {
      log.warn("outbox_publish_failed", { errorType: (error as Error).name });
    }),
  );
}

export default class DeliveryService extends WorkerEntrypoint<Env> {
  async quote(input: unknown, meta: unknown): Promise<unknown> {
    try {
      return await handlersFor(this.env).quote(input, meta);
    } finally {
      publishLater(this.env, this.ctx);
    }
  }

  async book(input: unknown, meta: unknown): Promise<unknown> {
    try {
      return await handlersFor(this.env).book(input, meta);
    } finally {
      publishLater(this.env, this.ctx);
    }
  }

  async cancel(input: unknown, meta: unknown): Promise<unknown> {
    try {
      return await handlersFor(this.env).cancel(input, meta);
    } finally {
      publishLater(this.env, this.ctx);
    }
  }

  async get(input: unknown, meta: unknown): Promise<unknown> {
    return handlersFor(this.env).get(input, meta);
  }

  override async fetch(request: Request): Promise<Response> {
    const correlationId = correlationIdFrom(request);
    let log = createLogger({ service: serviceNameOf(this.env), correlationId });
    try {
      const config = loadEnv(Config, this.env, log);
      log = createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
      const { pathname } = new URL(request.url);
      if (pathname === "/webhooks/uber-direct") {
        if (request.method !== "POST") throw methodNotAllowed();
        const response = await handlersFor(this.env).webhook(request, correlationId);
        if (response.status === 200) publishLater(this.env, this.ctx);
        return response;
      }
      if (pathname !== "/health") throw notFound();
      if (request.method !== "GET") throw methodNotAllowed();
      return json(
        { status: "ok", service: config.SERVICE_NAME, environment: config.ENVIRONMENT },
        200,
        correlationId,
      );
    } catch (error) {
      const { status, body } = toErrorBody(error, correlationId);
      if (status >= 500) log.error("request failed", { errorType: (error as Error).name });
      return json(body, status, correlationId);
    }
  }

  override async queue(batch: MessageBatch): Promise<void> {
    const log = createLogger({ service: serviceNameOf(this.env), correlationId: uuidv7() });
    for (const message of batch.messages) {
      try {
        await handlersFor(this.env).handleEvent(message.body);
        message.ack();
      } catch (error) {
        // A malformed event or a failure: retried, then the dead-letter queue (wrangler.jsonc).
        log.warn("event_retried", {
          errorType: error instanceof Error ? error.name : typeof error,
          attempts: message.attempts,
        });
        message.retry({ delaySeconds: 30 });
      }
    }
    publishLater(this.env, this.ctx);
  }

  override async scheduled(): Promise<void> {
    const correlationId = uuidv7();
    const log = createLogger({ service: serviceNameOf(this.env), correlationId });
    try {
      await handlersFor(this.env).runMinutely(correlationId);
    } finally {
      await publishNow(this.env, log);
    }
  }
}
