import { envelopeFor, EVENTS } from "@heydovo/contracts";
import { RpcError } from "@heydovo/sdk";

import { Config } from "./config";
import { hyperdriveConnect, postgresDb, routeFor } from "./db";
import { loadEnv, serviceNameOf } from "./lib/env";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import type { Logger } from "./lib/logger";
import { handleClosed, runRetention } from "./privacy";
import { publish } from "./publisher";
import { servicesFrom } from "./services";
import { isUpdateType, parseUpdate } from "./updates";
import type { StatusFacts } from "./updates";

export { ConversationDO } from "./conversation";

/**
 * agent-orchestrator, step 16 (PLAN-step16.md). The default export answers `GET /health`, consumes
 * this service's inbox and runs the daily retention job:
 * - `message.received` → the sender's ConversationDO;
 * - `user.closed` → erasure (src/privacy.ts), whatever the flag;
 * - order.*, booking.*, delivery.*, refund.* status events → a templated update (src/updates.ts);
 * - anything else: acked, logged by type.
 * The Worker has no route and no RPC entrypoint yet (the voice session is step 21).
 * With AGENT_ENABLED off (the default; on only for staging, D-139) nothing is sent to anyone.
 */

const MessageReceived = envelopeFor(EVENTS["message.received"]);

export default {
  fetch(request, env): Response {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    try {
      const config = loadEnv(Config, env, log);
      const { pathname } = new URL(request.url);
      if (pathname === "/health" && request.method === "GET") {
        return Response.json({
          status: "ok",
          service: config.SERVICE_NAME,
          environment: config.ENVIRONMENT,
        });
      }
      return Response.json({ error: { code: "NOT_FOUND", message: "Not found" } }, { status: 404 });
    } catch {
      return Response.json(
        { error: { code: "UNAVAILABLE", message: "Unavailable" } },
        { status: 503 },
      );
    }
  },

  async queue(batch, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    let config: Config;
    try {
      config = loadEnv(Config, env, log);
    } catch {
      batch.retryAll({ delaySeconds: 30 });
      return;
    }
    const level = config.LOG_LEVEL;
    const logFor = (correlationId: string) =>
      createLogger({ service: config.SERVICE_NAME, correlationId, level });
    // Each message on its own: one slow turn never holds up another number's (an emergency
    // included). The ConversationDO already runs one number's messages one at a time, in order.
    await Promise.allSettled(
      batch.messages.map(async (message) => {
        const type = (message.body as { type?: unknown } | null)?.type;
        try {
          if (type === "user.closed") {
            // Erasure runs whatever the flag says (§22).
            const db = postgresDb(hyperdriveConnect(env.HYPERDRIVE));
            const out = await handleClosed(
              db,
              message.body,
              async (key) => env.CONVERSATIONS.get(env.CONVERSATIONS.idFromString(key)).erase(),
              log,
            );
            if (out === "invalid") message.retry();
            else {
              message.ack();
              await publish(db, env as unknown as Record<string, unknown>).catch(() => undefined);
            }
            return;
          }
          if (isUpdateType(type)) {
            await handleUpdate(message, env, config, log);
            return;
          }
          if (type === "message.received") {
            await handleReceived(message, env, config, logFor, log);
            return;
          }
          // Not ours to act on yet (PLAN-step16.md: the events still to handle): never retried.
          log.info("event_ignored", {
            type: typeof type === "string" ? type.slice(0, 60) : "none",
          });
          message.ack();
        } catch (error) {
          log.error("event_failed", { errorType: error instanceof Error ? error.name : "unknown" });
          message.retry({ delaySeconds: 10 });
        }
      }),
    );
  },

  /** Daily (wrangler.jsonc): retention (§22), and any event the outbox still holds. */
  async scheduled(_controller, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    loadEnv(Config, env, log);
    const db = postgresDb(hyperdriveConnect(env.HYPERDRIVE));
    await runRetention(db, Date.now(), log);
    await publish(db, env as unknown as Record<string, unknown>);
  },
} satisfies ExportedHandler<Env>;

type QueueMessage = Message;

async function handleReceived(
  message: QueueMessage,
  env: Env,
  config: Config,
  logFor: (correlationId: string) => Logger,
  log: Logger,
): Promise<void> {
  const parsed = MessageReceived.safeParse(message.body);
  if (!parsed.success) {
    // Not ours to handle (or broken): never acted on, never retried into a loop.
    log.warn("event_invalid", { fields: parsed.error.issues.map((i) => i.path.join(".")) });
    message.ack();
    return;
  }
  const { data, correlationId } = parsed.data;
  const mlog = logFor(correlationId);
  if (config.AGENT_ENABLED !== "true") {
    mlog.info("agent_disabled");
    message.ack();
    return;
  }
  if (data.fromE164 === undefined) {
    // WhatsApp users known only by BSUID: user-service's lookup by BSUID is not bound yet.
    mlog.warn("bsuid_not_supported");
    message.ack();
    return;
  }
  const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(data.fromE164));
  await stub.receive({
    phoneE164: data.fromE164,
    correlationId,
    inbound: {
      providerMessageId: data.providerMessageId,
      type: data.type,
      textRedacted: data.textRedacted,
      redactions: data.redactions,
      ...(data.buttonId === undefined ? {} : { buttonId: data.buttonId }),
    },
  });
  message.ack();
}

/**
 * A status update (src/updates.ts): the order's route → its conversation; the facts the event lacks
 * from order-booking's `getStatus(refId)`. No route (an order this conversation never handled) or
 * the flag off: acked, nothing sent. order-booking or user-service failing: retried; either unbound:
 * acked, nothing sent (the owner cannot be checked, D-135 item 3).
 */
async function handleUpdate(
  message: QueueMessage,
  env: Env,
  config: Config,
  log: Logger,
): Promise<void> {
  const event = parseUpdate(message.body);
  if (event === undefined || "invalid" in event) {
    log.warn("event_invalid", { fields: event === undefined ? [] : event.invalid });
    message.ack();
    return;
  }
  if (config.AGENT_ENABLED !== "true") {
    message.ack();
    return;
  }
  const db = postgresDb(hyperdriveConnect(env.HYPERDRIVE));
  const route = await db.transaction((tx) => routeFor(tx, event.refId));
  if (route === undefined) {
    log.info("update_no_route", { type: event.type });
    message.ack();
    return;
  }
  // Only to the order's own person (D-135 item 3): order-booking answers NOT_FOUND for anyone else.
  const orders = servicesFrom(env).orders;
  if (orders === undefined || route.userId === undefined) {
    log.warn("update_owner_unchecked", { type: event.type });
    message.ack();
    return;
  }
  let status;
  try {
    status = await orders.getStatus(
      { refId: event.refId, userId: route.userId },
      { correlationId: event.correlationId },
    );
  } catch (error) {
    if (!(error instanceof RpcError) || error.code !== "NOT_FOUND") throw error;
    log.warn("update_not_owner", { type: event.type });
    message.ack();
    return;
  }
  const facts: StatusFacts = {
    vendorName: status.vendorName,
    ...(status.fulfilment === undefined ? {} : { fulfilment: status.fulfilment }),
    ...(status.etaAt === undefined ? {} : { etaAt: status.etaAt }),
    ...(status.courierTrackingUrl === undefined
      ? {}
      : { courierTrackingUrl: status.courierTrackingUrl }),
  };
  const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromString(route.doKey));
  const out = await stub.notify({ event, ref: route.ref, facts, ownerId: route.userId });
  log.info("update", { type: event.type, outcome: out });
  message.ack();
}
