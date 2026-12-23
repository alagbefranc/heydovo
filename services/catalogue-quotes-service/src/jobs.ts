import { SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { expireQuotes } from "./quotes";

/**
 * The scheduled work (wrangler.jsonc crons):
 * - every minute: the embedding jobs (§2) and quote expiry;
 * - daily: retention (§22).
 * Each part runs on its own, so one failing does not stop the others (logged, tried again on the
 * next run).
 */

const MINUTE = 60_000;
const DAY = 86_400_000;
/** A claimed job not finished (the embedder failed, the run died) is tried again after this. */
const RETRY_MS = 10 * MINUTE;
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

/** Makes the embeddings of up to 20 changed listings, outside any transaction. */
export async function runEmbeddings(deps: Deps, correlationId: string): Promise<number> {
  const embedder = deps.embedder;
  if (embedder === undefined) return 0;
  const log = deps.logger(correlationId);
  const now = deps.now();
  const claims = await deps.store.tx(
    SYSTEM,
    (tx) => tx.claimEmbeddingJobs(new Date(now), new Date(now + RETRY_MS), BATCH),
    "write",
  );
  let done = 0;
  for (const claim of claims) {
    try {
      const text = await deps.store.tx(SYSTEM, (tx) =>
        tx.embeddingText(claim.entity, claim.entityId),
      );
      const vector = text === undefined ? undefined : await embedder.embed(text, log);
      await deps.store.tx(
        SYSTEM,
        async (tx) => {
          if (vector !== undefined) {
            await tx.putEmbedding(claim.entity, claim.entityId, embedder.model, vector);
          }
          await tx.finishEmbeddingJobs(claim.entity, claim.entityId, claim.requestedAt);
        },
        "write",
      );
      done += 1;
    } catch (error) {
      log.warn("embedding_failed", { entity: claim.entity, errorType: errorType(error) });
    }
  }
  return done;
}

export async function runMinute(deps: Deps, correlationId: string): Promise<void> {
  const log = deps.logger(correlationId);
  for (const [name, work] of [
    ["embeddings", () => runEmbeddings(deps, correlationId)],
    ["quote_expiry", () => expireQuotes(deps, correlationId)],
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
    const counts = await deps.store.tx(
      SYSTEM,
      async (tx) => ({
        quotes: await tx.eraseOldQuotes(new Date(now - QUOTE_TEXT_DAYS * DAY), new Date(now)),
        keyed: await tx.pruneKeyed(new Date(now - DEDUPE_DAYS * DAY)),
        events: await tx.pruneEvents(new Date(now - DEDUPE_DAYS * DAY)),
      }),
      "write",
    );
    log.info("retention_done", counts);
  } catch (error) {
    log.error("job_failed", { job: "retention", errorType: errorType(error) });
  }
}
