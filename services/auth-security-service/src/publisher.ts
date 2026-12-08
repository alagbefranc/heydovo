import { authSecurityEvents } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, QueueLike, SqlDb } from "@heydovo/sdk";

import type { Logger } from "./lib/logger";

/**
 * The outbox publisher (packages/sdk, as order-booking-service and delivery-service): each event in
 * `authsec.outbox` goes to every consumer the contract names, then its row is deleted. Every event
 * this service publishes has it as its only producer, so it travels only on each consumer's
 * private lane `<consumer>-from-auth-security`, never an inbox (D-058; Terraform
 * private-lanes.json). A consumer without a bound lane keeps the event in the outbox (never
 * half-sent). Run after each write and every minute; a run takes batches of 50 until the outbox has
 * no more due rows, at most `MAX_BATCHES` (the rest wait for the next run).
 */

const BATCH = 50;
const MAX_BATCHES = 20;

export const LANE_BINDINGS = {
  "admin-service": "LANE_ADMIN",
  "agent-orchestrator": "LANE_AGENT_ORCHESTRATOR",
  "notification-service": "LANE_NOTIFICATION",
  "order-booking-service": "LANE_ORDER_BOOKING",
  "user-service": "LANE_USER_SERVICE",
  // `security.block_set` only (the contract): a freeze closes the customer's pay links (D-152
  // amendment, D-164).
  "wallet-payments-service": "LANE_WALLET",
} as const;

/** Each event type this service alone publishes → its consumers' lanes (from the contracts). */
export function routes(
  bindings: Readonly<Record<string, unknown>>,
): Record<string, readonly QueueLike[]> {
  const out: Record<string, QueueLike[]> = {};
  for (const [type, def] of Object.entries(authSecurityEvents)) {
    const only = def.producers.length === 1 && def.producers[0] === "auth-security-service";
    const queues = def.consumers.map((consumer) => {
      const name = (LANE_BINDINGS as Record<string, string | undefined>)[consumer];
      return name === undefined ? undefined : (bindings[name] as QueueLike | undefined);
    });
    const bound = queues.filter((q): q is QueueLike => q !== undefined);
    out[type] = only && bound.length === queues.length ? bound : [];
  }
  return out;
}

export async function publish(
  db: SqlDb,
  bindings: Readonly<Record<string, unknown>>,
  log: Logger,
): Promise<FlushResult> {
  const send = queueSender(routes(bindings));
  const result: FlushResult = { sent: 0, failed: 0 };
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const one = await flushOutbox({ db, store: postgresOutbox("authsec"), send, limit: BATCH });
    result.sent += one.sent;
    result.failed += one.failed;
    if (one.sent + one.failed < BATCH) break;
  }
  if (result.failed > 0) log.warn("outbox_publish_failed", { ...result });
  return result;
}
