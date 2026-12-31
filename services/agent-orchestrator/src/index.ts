import { envelopeFor, EVENTS } from "@heydovo/contracts";
import { RpcError } from "@heydovo/sdk";

import { Config } from "./config";
import { conversationsOf, hyperdriveConnect, postgresDb, routeFor } from "./db";
import { loadEnv, serviceNameOf } from "./lib/env";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import type { Logger } from "./lib/logger";
import { isLane, onItsQueue } from "./lanes";
import { isNoticeType, isStale, parseNotice } from "./notices";
import { handleClosed, runRetention } from "./privacy";
import { publish, RETENTION_CRON } from "./publisher";
import { servicesFrom } from "./services";
import { isUpdateType, parseUpdate, waitsForOrderBooking } from "./updates";
import type { StatusFacts } from "./updates";
import { parseVerified } from "./vault";

export { ConversationDO } from "./conversation";

/**
 * agent-orchestrator, step 16 (PLAN-step16.md). The default export answers `GET /health`, consumes
 * this service's inbox and its two private lanes (D-058), and on its crons publishes what waits in
 * the outbox (every minute) and runs the retention job (once a day):
 * - first the lane rule (src/lanes.ts): an event only auth-security or the wallet publishes is taken
 *   only from its sender's lane, and a lane carries nothing else; anything else is retried into the
 *   dead-letter queue and never acted on;
 * - `message.received` → the sender's ConversationDO;
 * - `user.closed` → erasure (src/privacy.ts), whatever the flag;
 * - `messaging.opted_out` → closes any "no courier" offer open then (src/offers.ts; D-112);
 * - order.*, booking.*, delivery.*, refund.issued and payment.failed → a templated update
 *   (src/updates.ts); pin.locked and pin.reset → a notice to the person (src/notices.ts);
 * - `user.verified` → the Vault offer after sign-up (src/vault.ts; D-158 item 1, behind
 *   VAULT_ENABLED, dormant until user-service accepts VAULT_OFFERED);
 * - anything else: acked, logged by type.
 * The Worker has no route and no RPC entrypoint yet (the voice session is step 21).
 * With AGENT_ENABLED off (the default; on only for staging, D-139) nothing is sent to anyone.
 */

const MessageReceived = envelopeFor(EVENTS["message.received"]);
const OptedOut = envelopeFor(EVENTS["messaging.opted_out"]);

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
      for (const message of batch.messages) if (keepsACode(message, log)) message.ack();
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
          if (!onItsQueue(batch.queue, message.body)) {
            // D-058: a PIN or payment event off its lane may be forged; a lane's own sender never
            // sends anything else. Never acted on: retried into the dead-letter queue for ops.
            log.error("event_on_wrong_queue", {
              queue: batch.queue.slice(0, 80),
              type: typeof type === "string" ? type.slice(0, 60) : "none",
            });
            if (type === "order.ready") message.ack();
            else message.retry({ delaySeconds: 30 });
            return;
          }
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
          if (isNoticeType(type)) {
            await handleNotice(message, env, config, log);
            return;
          }
          if (type === "user.verified") {
            await handleVerified(message, env, config, log);
            return;
          }
          if (type === "message.received") {
            await handleReceived(message, env, config, logFor, log);
            return;
          }
          if (type === "messaging.opted_out") {
            await handleOptedOut(message, env, config, logFor, log);
            return;
          }
          // Not ours to act on yet (PLAN-step16.md: the events still to handle): never retried.
          log.info("event_ignored", {
            type: typeof type === "string" ? type.slice(0, 60) : "none",
          });
          message.ack();
        } catch (error) {
          log.error("event_failed", { errorType: error instanceof Error ? error.name : "unknown" });
          if (keepsACode(message, log)) {
            message.ack();
            return;
          }
          if (message.attempts >= 5) {
            // max_retries is 4: this retry sends it to the dead-letter queue.
            log.error("event_dead_lettered", {
              type: typeof type === "string" ? type.slice(0, 60) : "none",
            });
          }
          message.retry({ delaySeconds: isLane(batch.queue) ? 60 : 10 });
        }
      }),
    );
  },

  /** Two crons (wrangler.jsonc): retention once a day (§22), and every minute the outbox. */
  async scheduled(controller, env): Promise<void> {
    const log = createLogger({ service: serviceNameOf(env), correlationId: uuidv7() });
    loadEnv(Config, env, log);
    const db = postgresDb(hyperdriveConnect(env.HYPERDRIVE));
    if (controller.cron === RETENTION_CRON) {
      await runRetention(db, Date.now(), log);
      return;
    }
    // Every minute: an event whose first send failed (a handoff nobody was told about) goes now.
    try {
      const { failed } = await publish(db, env as unknown as Record<string, unknown>);
      if (failed > 0) log.error("outbox_publish_failed", { failed });
    } catch (error) {
      log.error("outbox_publish_failed", {
        errorType: error instanceof Error ? error.name : "unknown",
      });
    }
  },
} satisfies ExportedHandler<Env>;

type QueueMessage = Message;

/**
 * An `order.ready` on its last try (max_retries is 4): its next retry would put it in our
 * dead-letter queue, which keeps it, and it carries a pickup code (docs/ALGORITHMS.md §16: never
 * stored). It is dropped instead, and ops is told which order, whose customer has no code.
 */
function keepsACode(message: QueueMessage, log: Logger): boolean {
  if ((message.body as { type?: unknown } | null)?.type !== "order.ready") return false;
  if (message.attempts < 5) return false;
  const event = parseUpdate(message.body);
  log.error("pickup_ready_dropped", {
    orderId: event === undefined || "invalid" in event ? "unknown" : event.refId,
  });
  return true;
}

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
  const { data, correlationId, occurredAt } = parsed.data;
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
      at: Date.parse(occurredAt),
      ...(data.buttonId === undefined ? {} : { buttonId: data.buttonId }),
    },
  });
  message.ack();
}

/**
 * An opt-out (STOP, a lone CANCEL and the rest, src/keywords.ts in messaging-gateway) reaches us only
 * as this event, never as a message. Telnyx's one reply tells the customer that any order waiting
 * for their answer is cancelled (D-060, D-111), so nothing said later may answer one: the
 * ConversationDO closes its open offers and withdraws a waiting summary, whatever
 * PICKUP_READY_ENABLED says. order-booking cancels the order, on the same event (D-112). Nothing is
 * texted. The agent off, or an event that breaks its contract: acked.
 */
async function handleOptedOut(
  message: QueueMessage,
  env: Env,
  config: Config,
  logFor: (correlationId: string) => Logger,
  log: Logger,
): Promise<void> {
  const parsed = OptedOut.safeParse(message.body);
  if (!parsed.success) {
    log.warn("event_invalid", { fields: parsed.error.issues.map((i) => i.path.join(".")) });
    message.ack();
    return;
  }
  const { correlationId, occurredAt, data } = parsed.data;
  if (config.AGENT_ENABLED === "true") {
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(data.phoneE164));
    const out = await stub.optedOut({ occurredAt });
    logFor(correlationId).info("opted_out", { outcome: out });
  }
  message.ack();
}

/**
 * A status update (src/updates.ts): the order's route → its conversation; the facts the event lacks
 * from order-booking's `getStatus(refId)`. No route (an order this conversation never handled) or
 * the flag off: acked, nothing sent. order-booking or user-service failing: retried; either unbound:
 * acked, nothing sent (the owner cannot be checked, D-135 item 3). A pick-up's `track` link
 * (src/conversation.ts): NOT_FOUND is acked with nothing sent; other failures are retried.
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
  if (event.type === "payment.failed") {
    // Only an order's own payment link fails an order (order-booking, D-158 item 3).
    if (event.data["refType"] !== "order" || event.data["method"] !== "link") {
      log.info("update_not_told", { type: event.type });
      message.ack();
      return;
    }
    if (isStale(event.occurredAt, Date.now())) {
      // D-158 item 4: an old payment event is never texted.
      staleLog(log, event.type, message.attempts);
      message.ack();
      return;
    }
  }
  if (
    (event.type === "order.ready" &&
      (config.PICKUP_READY_ENABLED !== "true" || event.data["fulfilment"] !== "pickup")) ||
    (event.type === "delivery.no_courier" && config.PICKUP_READY_ENABLED !== "true")
  ) {
    // A delivery order's customer hears of its driver's pick-up instead (delivery.picked_up). The
    // "no courier" offer needs the ready text: whoever answers "pickup" gets their code in it.
    log.info("update_not_told", { type: event.type });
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
  if (waitsForOrderBooking(event, status.status)) {
    // order-booking takes the same event from its own lane and has not failed the order yet: ask
    // again in a minute (D-158 item 5, about 4 minutes in all). Past the last try the event goes to
    // the dead-letter queue and nothing is texted; ops is told.
    if (message.attempts >= 5) log.error("payment_failed_unconfirmed", { type: event.type });
    else log.warn("payment_failed_waiting", { attempts: message.attempts });
    message.retry({ delaySeconds: 60 });
    return;
  }
  const facts: StatusFacts = {
    vendorName: status.vendorName,
    status: status.status,
    ...(status.fulfilment === undefined ? {} : { fulfilment: status.fulfilment }),
    ...(status.etaAt === undefined ? {} : { etaAt: status.etaAt }),
    // A booking's final price (D-187 item 1), for the final-price text and its link's key.
    ...(status.booking?.finalQuote === undefined ? {} : { finalQuote: status.booking.finalQuote }),
  };
  const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromString(route.doKey));
  const out = await stub.notify({ event, ref: route.ref, facts, ownerId: route.userId });
  log.info("update", { type: event.type, outcome: out });
  message.ack();
}

/**
 * A PIN notice (src/notices.ts) to each conversation of its person (`agent.conversations`): the flag
 * off, an event over 30 minutes old (D-158 item 4) or one that breaks its contract: acked, nothing
 * sent. No conversation: nothing to tell. The ConversationDO checks the number is still that
 * person's before it texts (D-135 item 3); its failures are retried.
 */
async function handleNotice(
  message: QueueMessage,
  env: Env,
  config: Config,
  log: Logger,
): Promise<void> {
  const event = parseNotice(message.body);
  if (event === undefined || "invalid" in event) {
    log.warn("event_invalid", { fields: event === undefined ? [] : event.invalid });
    message.ack();
    return;
  }
  if (config.AGENT_ENABLED !== "true") {
    message.ack();
    return;
  }
  if (isStale(event.occurredAt, Date.now())) {
    staleLog(log, event.type, message.attempts);
    message.ack();
    return;
  }
  const db = postgresDb(hyperdriveConnect(env.HYPERDRIVE));
  const keys = await db.transaction((tx) => conversationsOf(tx, event.userId));
  // One conversation per number and one number per person (users.phone_e164 is unique): only the
  // conversation on the person's current number passes `stillHeldBy`, so the reset link's key is
  // never used by two of them.
  for (const key of keys) {
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromString(key));
    const out = await stub.notice({ event });
    log.info("notice", { type: event.type, outcome: out });
  }
  if (keys.length === 0) log.info("notice_no_conversation", { type: event.type });
  message.ack();
}

/**
 * D-158 item 1: the Vault offer right after sign-up, to each conversation of the person
 * (`agent.conversations`). Either flag off (AGENT_ENABLED, VAULT_ENABLED: D-158 item 2), an event
 * over 30 minutes old (no longer "right after"), or one that breaks its contract: acked, nothing
 * offered. The ConversationDO offers only once user-service accepts VAULT_OFFERED (step 8).
 */
async function handleVerified(
  message: QueueMessage,
  env: Env,
  config: Config,
  log: Logger,
): Promise<void> {
  const event = parseVerified(message.body);
  if (event === undefined || "invalid" in event) {
    log.warn("event_invalid", { fields: event === undefined ? [] : event.invalid });
    message.ack();
    return;
  }
  if (config.AGENT_ENABLED !== "true" || config.VAULT_ENABLED !== "true") {
    message.ack();
    return;
  }
  if (isStale(event.occurredAt, Date.now())) {
    staleLog(log, "user.verified", message.attempts);
    message.ack();
    return;
  }
  const db = postgresDb(hyperdriveConnect(env.HYPERDRIVE));
  const keys = await db.transaction((tx) => conversationsOf(tx, event.userId));
  for (const key of keys) {
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromString(key));
    const out = await stub.offerVault({ event });
    log.info("vault_offer", { outcome: out });
  }
  if (keys.length === 0) log.info("vault_offer_no_conversation");
  message.ack();
}

/**
 * D-158 item 4's skip. Stale on its first delivery: info. Stale only after waiting on retries (an
 * outage, or order-booking not yet done): its person was never told, so ops is (an error).
 */
function staleLog(log: Logger, type: string, attempts: number): void {
  if (attempts > 1) log.error("event_stale_after_retry", { type });
  else log.info("event_stale", { type });
}
