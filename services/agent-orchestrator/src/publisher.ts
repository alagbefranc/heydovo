import { agentOrchestratorEvents, privacyEvents } from "@heydovo/contracts";
import { flushOutbox, postgresOutbox, queueSender } from "@heydovo/sdk";
import type { FlushResult, OutboxStore, QueueLike, SqlDb } from "@heydovo/sdk";

/**
 * The outbox publisher (packages/sdk, the house pattern; docs/SYSTEM_DESIGN.md point 18), from
 * messaging-gateway's: each event in `agent.outbox` goes to the inbox of every service the contract
 * lists as its consumer, then its row is deleted. A consumer without a bound queue keeps the event
 * in the outbox (NO_ROUTE), never half-sent. Run after a commit that wrote one, and every minute for
 * what a failed send left behind (src/index.ts `scheduled`); with nothing waiting that is one query.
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
/** The daily retention's cron; wrangler.jsonc's other cron (every minute) publishes. */
export const RETENTION_CRON = "23 5 * * *";

/**
 * How long a run holds the rows it claimed: as long as a run can live. Cloudflare ends a cron or a
 * queue run at 15 minutes, so a row is claimed again only once the run that had it is over, and
 * runs that overlap never send one twice. packages/sdk's default, a minute, is the cron's own
 * interval. A run that dies half-way delays its rows by this long.
 */
export const LEASE_MS = 15 * 60 * 1000;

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
  store: OutboxStore = outbox,
): Promise<FlushResult> {
  return flushOutbox({ db, store, send: queueSender(routes(bindings)), leaseMs: LEASE_MS });
}
