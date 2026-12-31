import { SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { expireImports } from "./imports";
import { expireQuotes } from "./quotes";
import type { JobClaim, Tx } from "./store";

/**
 * The scheduled work (wrangler.jsonc crons):
 * - every minute: quote expiry, imports past their 30 days (D-221), the outbox, then the embedding
 *   jobs (§2);
 * - daily: retention (§22).
 * Each part runs on its own, so one failing does not stop the others (logged, tried again on the
 * next run). The embeddings come last: they wait for another company's answer, and a run that dies
 * there has done the rest. They write no event, so the outbox needs no second turn after them.
 */

const DAY = 86_400_000;
/**
 * An embedding is a paid call, so a listing gets this many tries (over about 14 hours, src/db.ts
 * JOBS_CLAIM_SQL) and then none until it is changed. Search still finds it by its words.
 */
export const EMBED_TRIES = 5;
/**
 * Listings a run, one after another. Each is taken just before its own call, so a slow run holds
 * none it has not reached.
 */
const BATCH = 20;
/**
 * Quote requests' descriptions, photo keys and vendors' notes are kept 12 months from the request,
 * as conversations are (§22); a quote still open then ends with them, with no event. The period is a
 * reading, not an owner decision: [CONFIRM owner] (docs/PENDING.md).
 */
export const QUOTE_TEXT_DAYS = 365;
/** Consumer dedupe and keyed answers: longer than Queue and DLQ retention (packages/sdk). */
const DEDUPE_DAYS = 30;

const errorType = (error: unknown) => (error instanceof Error ? error.name : typeof error);

/**
 * A short transaction on the embedding jobs, one at a time whoever runs it. Without the lock, a run
 * that waited for a listing another run was taking would find it taken and get none, as if nothing
 * were due; with it, a run always takes the next listing due, and no answer means there is none.
 * Never held during a paid call.
 */
const withJobs = <T>(deps: Pick<Deps, "store">, work: (tx: Tx) => Promise<T>): Promise<T> =>
  deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey("embeddingJobs", "all");
      return work(tx);
    },
    "write",
  );

/**
 * Makes the embeddings of up to 20 changed listings, outside any transaction. The try is counted as
 * the listing is taken, before its paid call, so a run that dies has used one. A listing out of
 * tries is given up: an error names it, by its id only, and its job is dropped. At once when the
 * last try failed; when its run died, once the wait after it (about 43 hours) is over.
 */
export async function runEmbeddings(
  deps: Pick<Deps, "store" | "now" | "logger" | "embedder">,
  correlationId: string,
): Promise<number> {
  const embedder = deps.embedder;
  if (embedder === undefined) return 0;
  const log = deps.logger(correlationId);
  const finish = (tx: Tx, job: JobClaim) =>
    tx.finishEmbeddingJobs(job.entity, job.entityId, job.requestedAt);
  // Said before the job goes: a run that dies here says it twice, never not at all.
  const giveUp = (tx: Tx, job: JobClaim) => {
    log.error("embedding_given_up", { entity: job.entity, entityId: job.entityId });
    return finish(tx, job);
  };
  let done = 0;
  await withJobs(deps, (tx) => tx.dropSupersededJobs());
  for (let taken = 0; taken < BATCH; taken += 1) {
    const job = await withJobs(deps, async (tx) => {
      const [next] = await tx.claimEmbeddingJobs(new Date(deps.now()), EMBED_TRIES + 1, 1);
      // Nobody answered for its last try: that run died. There is no sixth call.
      if (next !== undefined && next.attempts > EMBED_TRIES) await giveUp(tx, next);
      return next;
    });
    if (job === undefined) break;
    if (job.attempts > EMBED_TRIES) continue;
    const { entity, entityId } = job;
    try {
      const text = await deps.store.tx(SYSTEM, (tx) => tx.embeddingText(entity, entityId));
      const vector = text === undefined ? undefined : await embedder.embed(text, log);
      await withJobs(deps, async (tx) => {
        // Only while its job is still there: otherwise another run has done the listing since,
        // perhaps from a newer text.
        if ((await finish(tx, job)) > 0 && vector !== undefined) {
          await tx.putEmbedding(entity, entityId, embedder.model, vector);
        }
      });
      done += 1;
    } catch (error) {
      log.warn("embedding_failed", { entity, entityId, errorType: errorType(error) });
      if (job.attempts >= EMBED_TRIES) await withJobs(deps, (tx) => giveUp(tx, job));
    }
  }
  return done;
}

/** `publish` sends the outbox (src/index.ts): the expiries' events do not wait for a paid call. */
export async function runMinute(
  deps: Deps,
  correlationId: string,
  publish: () => Promise<void> = () => Promise.resolve(),
): Promise<void> {
  const log = deps.logger(correlationId);
  for (const [name, work] of [
    ["quote_expiry", () => expireQuotes(deps, correlationId)],
    ["import_expiry", () => expireImports(deps, correlationId)],
    ["outbox", publish],
    ["embeddings", () => runEmbeddings(deps, correlationId)],
  ] as const) {
    try {
      await work();
    } catch (error) {
      log.error("job_failed", { job: name, errorType: errorType(error) });
    }
  }
}

export async function runDaily(deps: Deps, correlationId: string): Promise<void> {
  const log = deps.logger(correlationId);
  const now = deps.now();
  try {
    // Every change of a listing queues a job; with no embedder nothing else would drop them.
    const dropped = await withJobs(deps, (tx) => tx.dropSupersededJobs());
    log.info("jobs_superseded", { dropped });
  } catch (error) {
    log.error("job_failed", { job: "jobs_superseded", errorType: errorType(error) });
  }
  // Each in its own transaction: quotes that cannot be erased must not keep the rest for good.
  const counts: Record<string, number> = {};
  for (const [name, work] of [
    ["quotes", (tx: Tx) => tx.eraseOldQuotes(new Date(now - QUOTE_TEXT_DAYS * DAY), new Date(now))],
    ["keyed", (tx: Tx) => tx.pruneKeyed(new Date(now - DEDUPE_DAYS * DAY))],
    ["events", (tx: Tx) => tx.pruneEvents(new Date(now - DEDUPE_DAYS * DAY))],
  ] as const) {
    try {
      counts[name] = await deps.store.tx(SYSTEM, work, "write");
    } catch (error) {
      log.error("job_failed", { job: `retention_${name}`, errorType: errorType(error) });
    }
  }
  if (Object.keys(counts).length > 0) log.info("retention_done", counts);
}
