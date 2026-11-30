import { envelopeFor } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import type { z } from "zod";

import { checkSchemaName } from "./sql";
import type { SqlDb, SqlTx } from "./sql";

/**
 * Consumers (docs/SYSTEM_DESIGN.md, point 13): events arrive at least once and in any order.
 * - `parseEvent` checks a message against its event's contract; a message that breaks it is never
 *   handled (send it to the dead-letter queue and alert).
 * - `processOnce` records the envelope id in the same transaction as the handler's writes, so a
 *   redelivered event changes nothing, and a handler that fails leaves no record behind.
 * - Consumers rely on no ordering: each applies its own forward-only rule (a late event never moves
 *   a state backwards) and reads current state by RPC where the event could be stale.
 */

export interface ProcessedStore {
  /** True the first time this event id is recorded, false for a duplicate. */
  recordOnce(tx: SqlTx, eventId: string): Promise<boolean>;
  /** Deletes records older than `olderThanMs` (keep ~30 days: longer than Queue and DLQ retention). */
  prune(tx: SqlTx, olderThanMs: number): Promise<number>;
}

export type Parsed<T> = { ok: true; event: T } | { ok: false; fields: string[] };

export function parseEvent<Type extends string, Data extends z.ZodType>(
  def: EventDef<Type, Data>,
  body: unknown,
): Parsed<z.output<ReturnType<typeof envelopeFor<Type, Data>>>> {
  const parsed = envelopeFor(def).safeParse(body);
  if (parsed.success) return { ok: true, event: parsed.data };
  return {
    ok: false,
    fields: parsed.error.issues.map((issue) => issue.path.map(String).join(".") || "(event)"),
  };
}

export async function processOnce(
  db: SqlDb,
  store: ProcessedStore,
  eventId: string,
  handler: (tx: SqlTx) => Promise<void>,
): Promise<"processed" | "duplicate"> {
  return db.transaction(async (tx) => {
    if (!(await store.recordOnce(tx, eventId))) return "duplicate";
    await handler(tx);
    return "processed";
  });
}

/**
 * The idempotency key for an RPC a handler makes because of an event: the same on every delivery,
 * so a redelivered event cannot do the same thing twice downstream either.
 */
export function stepKey(eventId: string, step: string): string {
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(step)) throw new Error(`Not a valid step name: ${step}`);
  return `${eventId}:${step}`;
}

export function postgresProcessed(schemaName: string): ProcessedStore {
  const table = `${checkSchemaName(schemaName)}.processed_events`;
  return {
    async recordOnce(tx, eventId) {
      const rows = await tx.query(
        `insert into ${table} (event_id) values ($1) on conflict (event_id) do nothing returning event_id`,
        [eventId],
      );
      return rows.length === 1;
    },
    async prune(tx, olderThanMs) {
      const rows = await tx.query(
        `delete from ${table} where processed_at < now() - ($1 * interval '1 millisecond') returning event_id`,
        [olderThanMs],
      );
      return rows.length;
    },
  };
}
