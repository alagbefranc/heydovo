import { envelopeFor } from "@heydovo/contracts";
import type { Envelope, EventDef } from "@heydovo/contracts";
import type { z } from "zod";

import { uuidv7 } from "../ids";
import { checkSchemaName } from "./sql";
import type { SqlDb, SqlTx } from "./sql";

/**
 * The outbox (docs/SYSTEM_DESIGN.md, point 18; docs/RLS_POLICIES.md, "Outbox and consumer dedupe").
 * A service writes the event in the same transaction as the state change, so a crash can never
 * lose one; `flushOutbox` sends it afterwards. Delivery is at least once: a crash between sending
 * and deleting sends it again, and consumers drop the duplicate by envelope id (`processOnce`).
 * A sent row is deleted, never kept, because some events carry a pickup code.
 */

export interface OutboxRow {
  id: string;
  envelope: Envelope;
  attempts: number;
}

export interface OutboxStore {
  insert(tx: SqlTx, envelope: Envelope): Promise<void>;
  /** Takes up to `limit` rows that are due and not claimed, for `leaseMs`. */
  claim(tx: SqlTx, limit: number, leaseMs: number): Promise<OutboxRow[]>;
  remove(tx: SqlTx, ids: readonly string[]): Promise<void>;
  /** Puts rows back for a later try. Only an error code is kept, never the envelope or a message. */
  retryLater(tx: SqlTx, ids: readonly string[], delayMs: number, errorCode: string): Promise<void>;
  /** How long the oldest unsent row has waited, for the "outbox stuck" alert (point 19). */
  oldestPendingAgeMs(tx: SqlTx): Promise<number | null>;
}

export interface EventInput<Data> {
  data: Data;
  correlationId: string;
  /** The key of the action that caused it (golden rule 9). */
  idempotencyKey: string;
  actor: Envelope["actor"];
}

/**
 * Builds the envelope and checks it against the event's contract before anything is written, so a
 * malformed event fails the business write instead of becoming a row that can never be sent.
 */
export function buildEnvelope<Type extends string, Data extends z.ZodType>(
  def: EventDef<Type, Data>,
  input: EventInput<z.input<Data>>,
  now: () => number = Date.now,
): Envelope {
  const parsed = envelopeFor(def).safeParse({
    id: uuidv7(now()),
    type: def.type,
    version: def.version,
    occurredAt: new Date(now()).toISOString(),
    correlationId: input.correlationId,
    idempotencyKey: input.idempotencyKey,
    actor: input.actor,
    data: input.data,
  });
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.map(String).join("."));
    throw new Error(`${def.type}: the event breaks its contract (${fields.join(", ")})`);
  }
  return parsed.data as Envelope;
}

/** Writes an event inside the caller's transaction (the one that changes the state). */
export async function writeEvent<Type extends string, Data extends z.ZodType>(
  tx: SqlTx,
  store: OutboxStore,
  def: EventDef<Type, Data>,
  input: EventInput<z.input<Data>>,
  now?: () => number,
): Promise<Envelope> {
  const envelope = buildEnvelope(def, input, now);
  await store.insert(tx, envelope);
  return envelope;
}

/** Sends one envelope to wherever its type goes. Throws (with a `code`, ideally) on failure. */
export type SendEvent = (envelope: Envelope) => Promise<void>;

export interface QueueLike {
  send(body: unknown): Promise<void>;
}

/**
 * A sender over Cloudflare Queues: each event type goes to the queues listed for it. The topology
 * (one queue per consumer, or a router) is decided in step 3 (infra), so it is configuration here.
 * An event with no route is not dropped: it stays in the outbox and the "no route" code is kept.
 */
export function queueSender(routes: Readonly<Record<string, readonly QueueLike[]>>): SendEvent {
  return async (envelope) => {
    const queues = routes[envelope.type];
    if (queues === undefined || queues.length === 0) {
      throw Object.assign(new Error("No route for this event type"), { code: "NO_ROUTE" });
    }
    // Every queue gets it; if one fails the whole row is retried, and the queues that already
    // have it see a duplicate, which their consumers drop.
    for (const queue of queues) await queue.send(envelope);
  };
}

export interface FlushOptions {
  db: SqlDb;
  store: OutboxStore;
  send: SendEvent;
  limit?: number;
  leaseMs?: number;
  /** Delay before the next try of a row that failed, by how many tries it has had. */
  retryDelayMs?: (attempts: number) => number;
}

export interface FlushResult {
  sent: number;
  failed: number;
}

const defaultRetryDelay = (attempts: number): number => Math.min(300_000, 1_000 * 2 ** attempts);

const errorCodeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code) ? code : "SEND_FAILED";
};

/**
 * Sends what is due: claim in a short transaction, send outside any transaction (never hold a row
 * lock across a network call), then delete what was sent and put back what was not. Run it right
 * after a commit (ctx.waitUntil) and from a scheduled sweeper every minute.
 */
export async function flushOutbox(options: FlushOptions): Promise<FlushResult> {
  const { db, store, send } = options;
  const rows = await db.transaction((tx) =>
    store.claim(tx, options.limit ?? 50, options.leaseMs ?? 60_000),
  );
  const sent: string[] = [];
  const failed = new Map<string, { attempts: number; code: string }>();
  for (const row of rows) {
    try {
      await send(row.envelope);
      sent.push(row.id);
    } catch (error) {
      failed.set(row.id, { attempts: row.attempts, code: errorCodeOf(error) });
    }
  }
  if (sent.length > 0) await db.transaction((tx) => store.remove(tx, sent));
  const retryDelay = options.retryDelayMs ?? defaultRetryDelay;
  for (const [id, { attempts, code }] of failed) {
    await db.transaction((tx) => store.retryLater(tx, [id], retryDelay(attempts), code));
  }
  return { sent: sent.length, failed: failed.size };
}

/** The tables, for each service's first migration. `schema` is the service's own schema. */
export function outboxMigrationSql(schemaName: string): string {
  const schema = checkSchemaName(schemaName);
  return `create table ${schema}.outbox (
  id uuid primary key,
  type text not null,
  envelope jsonb not null,
  created_at timestamptz not null default now(),
  available_at timestamptz not null default now(),
  claimed_until timestamptz,
  attempts integer not null default 0,
  last_error text
);
create index outbox_due on ${schema}.outbox (available_at);
alter table ${schema}.outbox enable row level security;
alter table ${schema}.outbox force row level security;

create table ${schema}.processed_events (
  event_id uuid primary key,
  processed_at timestamptz not null default now()
);
create index processed_events_age on ${schema}.processed_events (processed_at);
alter table ${schema}.processed_events enable row level security;
alter table ${schema}.processed_events force row level security;
-- Policies come with the service's RLS baseline (docs/RLS_POLICIES.md, "Outbox and consumer dedupe").
`;
}

/** The Postgres store. Every value is a parameter; only the checked schema name is in the text. */
export function postgresOutbox(schemaName: string): OutboxStore {
  const table = `${checkSchemaName(schemaName)}.outbox`;
  return {
    async insert(tx, envelope) {
      await tx.query(`insert into ${table} (id, type, envelope) values ($1, $2, $3)`, [
        envelope.id,
        envelope.type,
        JSON.stringify(envelope),
      ]);
    },
    async claim(tx, limit, leaseMs) {
      const rows = await tx.query(
        `update ${table} set claimed_until = now() + ($2 * interval '1 millisecond'), attempts = attempts + 1
         where id in (
           select id from ${table}
           where available_at <= now() and (claimed_until is null or claimed_until < now())
           order by id
           limit $1
           for update skip locked
         )
         returning id, envelope, attempts`,
        [limit, leaseMs],
      );
      return rows.map((row) => ({
        id: String(row["id"]),
        envelope: (typeof row["envelope"] === "string"
          ? JSON.parse(row["envelope"])
          : row["envelope"]) as Envelope,
        attempts: Number(row["attempts"]),
      }));
    },
    async remove(tx, ids) {
      await tx.query(`delete from ${table} where id = any($1::uuid[])`, [ids]);
    },
    async retryLater(tx, ids, delayMs, errorCode) {
      await tx.query(
        `update ${table} set claimed_until = null, last_error = $3,
           available_at = now() + ($2 * interval '1 millisecond')
         where id = any($1::uuid[])`,
        [ids, delayMs, errorCode],
      );
    },
    async oldestPendingAgeMs(tx) {
      const rows = await tx.query(
        `select (extract(epoch from (now() - min(created_at))) * 1000)::bigint as age from ${table}`,
      );
      const age = rows[0]?.["age"];
      return age === null || age === undefined ? null : Number(age);
    },
  };
}
