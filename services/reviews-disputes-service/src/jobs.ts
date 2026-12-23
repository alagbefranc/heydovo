import { privacyEvents } from "@heydovo/contracts";

import { updateStatus } from "./disputes";
import { emit, erasureLock, errorType, EVIDENCE_LOCK, requestHash, sqlState, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import type { Logger } from "./lib/logger";
import type { Tx } from "./store";

/**
 * The timers and the privacy work (docs/ALGORITHMS.md §22; D-059, D-060, D-061):
 * - `runTimers` (every 15 minutes): a dispute still awaiting the vendor after 48 hours goes back
 *   to staff (`dispute.updated`, status open); one past its 3-business-day SLA is flagged once and
 *   logged at warn. admin-service has the SLA from `dispute.opened` (`slaDueAt`) for its queue.
 * - `eraseUser` (after `user.closed`, retried daily while pending): unless a legal hold stands (an
 *   open dispute or an open chargeback of that customer, D-059), the customer's part in the
 *   database goes (§22's row: the link from each review to its author, dispute descriptions,
 *   notes and messages; the outcomes stay) and `privacy.erasure_completed`. Evidence files go only
 *   once the dispute and chargeback windows have passed (§22's R2 row): those of disputes closed
 *   more than `CHARGEBACK_WINDOW_MS` ago at once, the rest by the daily job when their window ends.
 *   All of it but the backup copies is one transaction holding the customer's and the evidence
 *   locks, so a dispute or a chargeback that lands meanwhile waits for it rather than finding the
 *   evidence half gone.
 * - `runDaily`: evidence of disputes closed 24 months ago (D-060) or of an erased customer's
 *   disputes past the chargeback window, unless a chargeback on the same ref is open; pending
 *   erasures; keyed answers older than 30 days. Each part runs on its own: one that fails is
 *   logged and taken again the next day, and never stops the others. Then the run itself fails, so
 *   Cloudflare shows it as failed.
 */

/** Rows a query of src/db.ts gives at most, and keys r2-backup takes in one call. */
const BATCH = 100;
/**
 * Calls to r2-backup. Cloudflare allows 32 calls to other Workers in one run and throws on the next
 * (https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/, Limits). The
 * daily job makes 20 at most, half for each of its first two parts, since a call erases up to 100
 * photos one after the other and a cron run has 15 minutes. Evidence takes one call a round, so
 * that is its rounds too.
 */
const EVIDENCE_CALLS = 10;
const ERASURE_CALLS = 10;
/** For the erasure after one `user.closed`: a queue run holds up to 10 events. */
export const EVENT_CALLS = 3;
/** Batches of pending erasures one daily run takes. */
const ERASURE_BATCHES = 3;
/** The calls to r2-backup still allowed, counted down as they are made. */
export interface Calls {
  left: number;
}
const DAY_MS = 86_400_000;
export const KEYED_TTL_MS = 30 * DAY_MS;
/**
 * How long after a dispute closes a chargeback can still come (§22: evidence goes "once the
 * dispute and chargeback windows have passed"). Card networks allow about 120 days from the
 * transaction or the expected delivery; counted from the dispute's resolution, which is later,
 * with a margin [CONFIRM with the lawyer and Stripe] (docs/overnight/step-15-decisions.md).
 */
export const CHARGEBACK_WINDOW_MS = 180 * DAY_MS;

/**
 * The backup copies of these photos go first (D-061), before any lock is taken: the call can take
 * many seconds, and a chargeback must not wait for it. The originals go after, with their rows
 * (`deleteOriginals`), once a hold has been looked for again. So a failed call, or a chargeback that
 * lands in between, leaves every original in place. r2-backup's tombstone, kept for a week, stops
 * its copy job from bringing a photo back meanwhile; one still here after that is copied again.
 * False, with nothing erased, when too few calls are left.
 */
async function eraseCopies(
  deps: Deps,
  purpose: "erasure" | "retention",
  keys: string[],
  calls: Calls,
): Promise<boolean> {
  const needed = Math.ceil(keys.length / BATCH);
  if (needed > calls.left) return false;
  calls.left -= needed;
  for (let i = 0; i < keys.length; i += BATCH) {
    const batch = keys.slice(i, i + BATCH);
    // A hash of the keys, so a retry of the same batch is the same request.
    const hash = await requestHash({ purpose, keys: batch });
    await deps.copies.eraseCopies({ keys: batch, idempotencyKey: `evidence:${hash}` });
  }
  return true;
}

/** Under the evidence lock. R2 takes 1,000 keys at once, all that a run's calls can cover. */
async function deleteOriginals(
  deps: Deps,
  tx: Tx,
  disputeIds: string[],
  keys: string[],
): Promise<void> {
  if (keys.length > 0) await deps.evidence.delete(keys);
  await tx.markEvidenceErased(disputeIds, new Date(deps.now()));
}

/** "unfinished", with nothing erased: too few calls are left for the customer's old photos. */
export async function eraseUser(
  deps: Deps,
  userId: string,
  correlationId: string,
  calls: Calls,
): Promise<"erased" | "held" | "unfinished"> {
  const old = await deps.store.tx(SYSTEM, async (tx) =>
    (await tx.userHeld(userId))
      ? undefined
      : tx.userEvidence(userId, new Date(deps.now() - CHARGEBACK_WINDOW_MS)),
  );
  if (old === undefined) return "held";
  const keys = [...new Set(old.keys)];
  if (!(await eraseCopies(deps, "erasure", keys, calls))) return "unfinished";
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey(...erasureLock(userId));
      await tx.lockKey(...EVIDENCE_LOCK);
      if (await tx.userHeld(userId)) return "held" as const;
      // A failure here rolls the customer's part back; the daily job retries it.
      await deleteOriginals(deps, tx, old.disputeIds, keys);
      await tx.anonymiseUser(userId);
      await tx.completeErasure(userId, new Date(deps.now()));
      await emit(tx, deps.now, privacyEvents["privacy.erasure_completed"], {
        data: { userId, service: "reviews-disputes-service" },
        actor: { kind: "system" },
        correlationId,
        idempotencyKey: `erasure_completed:${userId}`,
      });
      return "erased" as const;
    },
    "write",
  );
}

export async function runTimers(deps: Deps, log: Logger, correlationId: string): Promise<void> {
  await deps.store.tx(
    SYSTEM,
    async (tx) => {
      const now = new Date(deps.now());
      for (const dispute of await tx.vendorLapsed(now)) {
        dispute.vendorLapsedAt = now;
        await updateStatus(
          tx,
          deps,
          dispute,
          "open",
          { kind: "system" },
          correlationId,
          `dispute.vendor_lapsed:${dispute.id}`,
        );
      }
      for (const dispute of await tx.slaOverdue(now)) {
        dispute.slaFlaggedAt = now;
        await tx.saveDispute(dispute);
        log.warn("dispute_sla_overdue", { disputeId: dispute.id });
      }
    },
    "write",
  );
}

/** 24 calendar months before `now` (D-060). */
export function evidenceCutoff(now: number): Date {
  const cutoff = new Date(now);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 24);
  return cutoff;
}

/**
 * Evidence whose time is up, oldest first, in rounds: each takes as many disputes as fit in one call
 * to r2-backup (one at least), so the evidence lock is held for one short deletion at a time.
 */
async function expireEvidence(deps: Deps, log: Logger): Promise<PartResult> {
  const now = deps.now();
  const due = (tx: Tx) => tx.evidenceDue(evidenceCutoff(now), new Date(now - CHARGEBACK_WINDOW_MS));
  const calls = { left: EVIDENCE_CALLS };
  let expired = 0;
  try {
    for (let rounds = 0; ; rounds += 1) {
      const round = await deps.store.tx(SYSTEM, async (tx) => {
        const taken: { id: string; keys: string[] }[] = [];
        let photos = 0;
        for (const dispute of await due(tx)) {
          const keys = new Set(dispute.evidenceKeys);
          for (const { evidenceKeys } of await tx.messages(dispute.id)) {
            for (const key of evidenceKeys) keys.add(key);
          }
          for (const key of await tx.retainedKeys([dispute.id])) keys.add(key);
          if (taken.length > 0 && photos + keys.size > BATCH) break;
          taken.push({ id: dispute.id, keys: [...keys] });
          photos += keys.size;
        }
        return taken;
      });
      if (round.length === 0) return {};
      if (rounds === EVIDENCE_CALLS) return { backlog: true };
      const keys = round.flatMap((d) => d.keys);
      if (!(await eraseCopies(deps, "retention", keys, calls))) return { backlog: true };
      expired += await deps.store.tx(
        SYSTEM,
        async (tx) => {
          await tx.lockKey(...EVIDENCE_LOCK);
          // A chargeback that landed since the round was read keeps its dispute's photos.
          const still = new Set((await due(tx)).map((d) => d.id));
          const gone = round.filter((d) => still.has(d.id));
          await deleteOriginals(
            deps,
            tx,
            gone.map((d) => d.id),
            gone.flatMap((d) => d.keys),
          );
          return gone.length;
        },
        "write",
      );
    }
  } finally {
    if (expired > 0) log.info("evidence_expired", { disputes: expired });
  }
}

/** Erasures still pending, oldest first; one that fails stops no other. */
async function finishErasures(deps: Deps, log: Logger, correlationId: string): Promise<PartResult> {
  const calls = { left: ERASURE_CALLS };
  // Those held, failed or unfinished stay pending, so the next batch gives them again.
  const tried = new Set<string>();
  let failed = 0;
  let unfinished = false;
  for (let i = 0; i < ERASURE_BATCHES; i += 1) {
    const pending = await deps.store.tx(SYSTEM, (tx) => tx.pendingErasures());
    for (const userId of pending) {
      if (tried.has(userId)) continue;
      tried.add(userId);
      try {
        if ((await eraseUser(deps, userId, correlationId, calls)) === "unfinished") {
          unfinished = true;
        }
      } catch (error) {
        failed += 1;
        log.error("erasure_failed", { errorType: errorType(error), sqlState: sqlState(error) });
      }
    }
    if (pending.length < BATCH) return { backlog: unfinished, failed };
  }
  return { backlog: true, failed };
}

interface PartResult {
  /** Something is left for the next day because the run has a limit. */
  backlog?: boolean;
  /** How many of its items failed. */
  failed?: number;
}

/** One part of the daily job; false when it, or anything in it, failed. */
async function runPart(
  log: Logger,
  part: string,
  work: () => Promise<PartResult>,
): Promise<boolean> {
  try {
    const { backlog = false, failed = 0 } = await work();
    if (backlog) log.warn("daily_backlog", { part });
    if (failed > 0) log.error("daily_part_failed", { part, failed });
    return failed === 0;
  } catch (error) {
    log.error("daily_part_failed", {
      part,
      errorType: errorType(error),
      sqlState: sqlState(error),
    });
    return false;
  }
}

export async function runDaily(deps: Deps, log: Logger, correlationId: string): Promise<void> {
  const parts: Record<string, () => Promise<PartResult>> = {
    expired_evidence: () => expireEvidence(deps, log),
    pending_erasures: () => finishErasures(deps, log, correlationId),
    keyed_answers: async () => {
      const before = new Date(deps.now() - KEYED_TTL_MS);
      await deps.store.tx(SYSTEM, (tx) => tx.purgeKeyed(before), "write");
      return {};
    },
  };
  const failed: string[] = [];
  for (const [part, work] of Object.entries(parts)) {
    if (!(await runPart(log, part, work))) failed.push(part);
  }
  if (failed.length > 0) throw new Error(`daily job failed: ${failed.join(", ")}`);
}
