import { Config } from "./config";
import { hyperdriveConnect, postgresStore } from "./db";
import { correlationIdFrom } from "./lib/correlation";
import { loadEnv, serviceNameOf } from "./lib/env";
import { methodNotAllowed, notFound, toErrorBody } from "./lib/errors";
import { json } from "./lib/http";
import { createLogger } from "./lib/logger";
import { importPublicKey } from "./verify";
import { handleWebhook } from "./webhook";

/**
 * messaging-gateway, step 8 slice 1: receiving (services/messaging-gateway/CLAUDE.md).
 * - `POST /webhooks/messaging`: the messaging profile's webhook (src/webhook.ts).
 * - `GET /health`.
 * No RPC entrypoint yet (lookupNumber and the relay come in later slices). Events go to
 * `messaging.outbox` in the transaction of the change; no publisher is bound yet (as user-service).
 */

const keys = new WeakMap<object, Promise<CryptoKey>>();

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
      if (pathname !== "/webhooks/messaging") throw notFound();
      if (request.method !== "POST") throw methodNotAllowed();
      let publicKey = keys.get(env);
      if (publicKey === undefined) {
        publicKey = importPublicKey(config.TELNYX_PUBLIC_KEY);
        keys.set(env, publicKey);
      }
      return await handleWebhook(
        {
          store: postgresStore(hyperdriveConnect(env.HYPERDRIVE)),
          now: () => Date.now(),
          log,
          publicKey: await publicKey,
          optOutKey: config.OPT_OUT_HASH_KEY,
        },
        request,
        correlationId,
      );
    } catch (error) {
      const { status, body } = toErrorBody(error, correlationId);
      if (status >= 500) log.error("request failed", { errorType: (error as Error).name });
      return json(body, status, correlationId);
    }
  },
} satisfies ExportedHandler<Env>;
