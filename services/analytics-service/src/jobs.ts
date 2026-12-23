import { postgresProcessed } from "@heydovo/sdk";

import {
  alone,
  asSystem,
  errorFields,
  PURGE_ERASED_SQL,
  PURGE_ORDERS_SQL,
  PURGE_PEOPLE_SQL,
  PURGE_REFUNDS_SQL,
  PURGE_VENDORS_SQL,
  sqlTx,
} from "./db";
import type { Deps } from "./events";
import type { Logger } from "./lib/logger";

/**
 * How long a fact is kept, in calendar months from the last event about its order or person: the
 * two years a report may reach back (src/metrics.ts REPORT_MONTHS) and one month more. Every time a
 * report counts by is at or before that last event, a late refund's too, so an order goes only once
 * nothing of it is in reach. [CONFIRM with the owner: no document gives analytics a period.]
 */
export const FACT_MONTHS = 25;

/**
 * How long the empty links of an erased person and the ids of handled events are kept: an event can
 * still arrive for 28 days (14 in the queue, 14 in its dead-letter queue), and later if ops replay
 * it by hand. After this, nothing of theirs is left here but orders and refunds that belong to
 * nobody.
 */
export const ARRIVAL_DAYS = 90;

const DAY_MS = 86_400_000;

/** Rows a transaction deletes at most: events wait while one runs (src/db.ts `alone`). */
const BATCH = 500;

/**
 * The daily retention (§22), in parts that each stand alone: orders with their refunds and over-cap
 * facts, bookings' refunds, then people and vendors no order or refund names any more, empty links,
 * and handled event ids. A part that fails is logged and the others still run; the job then ends as
 * a failure, and the next day's run does what was left.
 */
export async function runRetention(deps: Deps, log: Logger): Promise<void> {
  const facts = new Date(deps.now());
  facts.setUTCMonth(facts.getUTCMonth() - FACT_MONTHS);
  const arrivals = new Date(deps.now() - ARRIVAL_DAYS * DAY_MS);

  /** Batch after batch, each alone with the facts, until one comes back short. */
  const purge =
    (sql: string, ...before: Date[]) =>
    async () => {
      let deleted: number;
      do {
        deleted = await asSystem(
          deps.connect,
          async (db) => {
            await alone(db);
            return (await db.query(sql, [...before, BATCH])).rows.length;
          },
          "write",
        );
      } while (deleted >= BATCH);
    };

  const parts: Record<string, () => Promise<unknown>> = {
    orders: purge(PURGE_ORDERS_SQL, facts),
    booking_refunds: purge(PURGE_REFUNDS_SQL, facts),
    people: purge(PURGE_PEOPLE_SQL, facts),
    vendors: purge(PURGE_VENDORS_SQL),
    empty_links: purge(PURGE_ERASED_SQL, arrivals),
    handled_events: () =>
      asSystem(
        deps.connect,
        (db) => postgresProcessed("analytics").prune(sqlTx(db), ARRIVAL_DAYS * DAY_MS),
        "write",
      ),
  };
  let failed = 0;
  for (const [part, run] of Object.entries(parts)) {
    try {
      await run();
    } catch (error) {
      failed += 1;
      log.error("retention_failed", { part, ...errorFields(error) });
    }
  }
  if (failed > 0) throw new Error("retention failed in part");
  log.info("retention_done");
}
