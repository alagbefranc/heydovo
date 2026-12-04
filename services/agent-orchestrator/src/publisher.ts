import { agentOrchestratorEvents, privacyEvents } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, QueueLike, SqlDb } from "@heydovo/sdk";

/**
 * The outbox publisher (packages/sdk, the house pattern; docs/SYSTEM_DESIGN.md point 18), from
 * messaging-gateway's: each event in `agent.outbox` goes to the inbox of every service the contract
 * lists as its consumer, then its row is deleted. A consumer without a bound queue keeps the event
 * in the outbox (NO_ROUTE), never half-sent. Run after a commit that wrote one, and every day.
 */

/** The inbox producer bindings in wrangler.jsonc, by consuming service. */
export const INBOX_BINDINGS = {
  "admin-service": "TO_ADMIN",
  "notification-service": "TO_NOTIFICATION",
  "user-service": "TO_USER_SERVICE",
} as const;

/** handoff.requested / handoff.ended, and the erasure answer. */
const PUBLISHED = { ...agentOrchestratorEvents, ...privacyEvents };

export const outbox = postgresOutbox("agent");

export function routes(
  bindings: Readonly<Record<string, unknown>>,
): Record<string, readonly QueueLike[]> {
  const out: Record<string, QueueLike[]> = {};
  for (const [type, def] of Object.entries(PUBLISHED)) {
    if (!(def.producers as readonly string[]).includes("agent-orchestrator")) continue;
    const queues = def.consumers.map((consumer) => {
      const name = (INBOX_BINDINGS as Record<string, string | undefined>)[consumer];
      return name === undefined ? undefined : (bindings[name] as QueueLike | undefined);
    });
    const bound = queues.filter((q): q is QueueLike => q !== undefined);
    out[type] = bound.length === queues.length ? bound : [];
  }
  return out;
}

export function publish(
  db: SqlDb,
  bindings: Readonly<Record<string, unknown>>,
): Promise<FlushResult> {
  return flushOutbox({ db, store: outbox, send: queueSender(routes(bindings)) });
}
