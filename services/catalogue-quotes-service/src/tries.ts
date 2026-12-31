import { requestHash, SYSTEM } from "./deps";
import type { Deps } from "./deps";

/**
 * The minute job's items that fail (a quote to expire, an import to delete). One that failed is not
 * tried again in the same clock hour (UTC): a passing fault costs an hour at most, and one that can
 * never be saved is tried 24 times a day, never each minute, and does not stand in front of the
 * others. Nothing else would end it once its cause is gone, so the tries never stop.
 *
 * shortcut: a failed try is the system's own row among the keyed answers (the daily job prunes it
 * after 30 days), so the items out of tries are read and then left out, up to EXPIRY_LOOK of them.
 * Columns beside the item, as `embedding_jobs` has, would let the query leave them out; that needs
 * a migration.
 */

/** What the tries are kept under, beside the RPC methods' answers: never the name of a method. */
export const TRY_JOBS = ["jobExpireQuote", "jobExpireImport"] as const;
type TryJob = (typeof TRY_JOBS)[number];

/** How many items past their time one run looks at, those with no try left this hour included. */
export const EXPIRY_LOOK = 1_600;

/** The item and the hour, `2026-12-31T09`: one failed try each. */
const keyOf = (id: string, at: number): string =>
  `${id}:${new Date(at).toISOString().slice(0, 13)}`;

/** Of these items, those that have not failed this hour, in the same order. */
export async function withTryLeft(
  deps: Pick<Deps, "store" | "now">,
  job: TryJob,
  ids: readonly string[],
): Promise<string[]> {
  if (ids.length === 0) return [];
  const now = deps.now();
  const failed = new Set(
    await deps.store.tx(SYSTEM, (tx) =>
      tx.keyedAmong(
        job,
        ids.map((id) => keyOf(id, now)),
      ),
    ),
  );
  return ids.filter((id) => !failed.has(keyOf(id, now)));
}

/**
 * Keeps a try that failed. Never throws: one that cannot be kept (the database is down, or another
 * run kept it at the same moment) leaves the item another try at most.
 */
export async function keepFailedTry(
  deps: Pick<Deps, "store" | "now">,
  job: TryJob,
  id: string,
): Promise<void> {
  const key = keyOf(id, deps.now());
  const row = { requestHash: await requestHash({ id }), response: {} };
  await deps.store
    .tx(SYSTEM, (tx) => tx.putKeyed(job, key, {}, row), "write")
    .catch(() => undefined);
}
