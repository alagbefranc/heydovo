import { requestHash, SYSTEM } from "./deps";
import type { Deps } from "./deps";

/**
 * The minute job's items that fail (a quote to expire, an import to delete). Each is tried on the
 * next runs, three times a day (UTC) at most, so a passing fault costs a minute or two, and one that
 * can never be saved neither runs every minute for good nor stands in front of the others. It is
 * tried again each day: nothing else would end it once its cause is gone.
 *
 * shortcut: the failed tries are the system's own rows among the keyed answers (the daily job prunes
 * them after 30 days), found one item at a time. Columns beside the item, as `embedding_jobs` has,
 * would let the query leave those items out; that needs a migration.
 */
const TRIES_A_DAY = 3;

type Job = "expireQuote" | "expireImport";

const keyOf = (id: string, at: number, n: number): string =>
  `${id}:${new Date(at).toISOString().slice(0, 10)}:${String(n)}`;

/** Of these items, those with a try left today, in the same order. */
export async function withTriesLeft(
  deps: Pick<Deps, "store" | "now">,
  job: Job,
  ids: readonly string[],
): Promise<string[]> {
  if (ids.length === 0) return [];
  const now = deps.now();
  return deps.store.tx(SYSTEM, async (tx) => {
    const left: string[] = [];
    for (const id of ids) {
      if ((await tx.keyed(job, keyOf(id, now, TRIES_A_DAY))) === undefined) left.push(id);
    }
    return left;
  });
}

/**
 * Counts a try that failed. Never throws: a count that cannot be kept (the database is down, or
 * another run counted at the same moment) leaves the item one try more.
 */
export async function countFailedTry(
  deps: Pick<Deps, "store" | "now">,
  job: Job,
  id: string,
): Promise<void> {
  const now = deps.now();
  const hash = await requestHash({ id });
  await deps.store
    .tx(
      SYSTEM,
      async (tx) => {
        for (let n = 1; n <= TRIES_A_DAY; n += 1) {
          const key = keyOf(id, now, n);
          if ((await tx.keyed(job, key)) !== undefined) continue;
          await tx.putKeyed(job, key, {}, { requestHash: hash, response: {} });
          return;
        }
      },
      "write",
    )
    .catch(() => undefined);
}
