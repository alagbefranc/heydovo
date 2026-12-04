import { privacyEvents } from "@heydovo/contracts";

import { updateStatus } from "./disputes";
import { emit, erasureLock, EVIDENCE_LOCK, requestHash, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import type { Logger } from "./lib/logger";

/**
 * The timers and the privacy work (docs/ALGORITHMS.md §22; D-059, D-060, D-061):
 * - `runTimers` (every 15 minutes): a dispute still awaiting the vendor after 48 hours goes back
 *   to staff (`dispute.updated`, status open); one past its 3-business-day SLA is flagged once and
 *   logged at warn. admin-service has the SLA from `dispute.opened` (`slaDueAt`) for its queue.
 * - `eraseUser` (after `user.closed`, retried daily while pending): unless a legal hold stands (an
 *   open dispute or an open chargeback of that customer, D-059), the customer's part in the
 *   database goes (§22's row: the link from each review to its author, dispute descriptions,
 *   notes and messages; the outcomes stay) and `privacy.erasure_completed`. Evidence files go
 *   (from R2, then their backup copies through r2-backup, D-061) only once the dispute and
 *   chargeback windows have passed (§22's R2 row): those of disputes closed more than
 *   `CHARGEBACK_WINDOW_MS` ago at once, the rest by the daily job when their window ends. All of
 *   it is one transaction holding the customer's and the evidence locks, so a dispute or a
 *   chargeback that lands meanwhile waits for it rather than finding the evidence half gone.
 * - `runDaily`: evidence of disputes closed 24 months ago (D-060) or of an erased customer's
 *   disputes past the chargeback window, unless a chargeback on the same ref is open (under the
 *   evidence lock too); pending erasures; keyed answers older than 30 days.
 */

const BATCH = 100;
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
 * The originals first, then their backup copies (r2-backup tombstones each erased key). Each
 * batch's idempotency key is a hash of its keys, so a retry of the same batch is the same request.
 */
async function deleteEvidence(deps: Deps, keys: string[], purpose: string): Promise<void> {
  for (let i = 0; i < keys.length; i += BATCH) {
    const batch = keys.slice(i, i + BATCH);
    await deps.evidence.delete(batch);
    const hash = await requestHash({ purpose, keys: batch });
    await deps.copies.eraseCopies({ keys: batch, idempotencyKey: `evidence:${hash}` });
  }
}

export async function eraseUser(
  deps: Deps,
  userId: string,
  correlationId: string,
): Promise<"erased" | "held"> {
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey(...erasureLock(userId));
      await tx.lockKey(...EVIDENCE_LOCK);
      if (await tx.userHeld(userId)) return "held" as const;
      const at = new Date(deps.now());
      const found = await tx.userEvidence(userId, new Date(deps.now() - CHARGEBACK_WINDOW_MS));
      // A failure here rolls the whole erasure back; the daily job retries it.
      await deleteEvidence(deps, found.keys, "erasure");
      await tx.markEvidenceErased(found.disputeIds, at);
      await tx.anonymiseUser(userId);
      await tx.completeErasure(userId, at);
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

export async function runDaily(deps: Deps, log: Logger, correlationId: string): Promise<void> {
  const expired = await deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey(...EVIDENCE_LOCK);
      const now = deps.now();
      const disputes = await tx.evidenceDue(
        evidenceCutoff(now),
        new Date(now - CHARGEBACK_WINDOW_MS),
      );
      if (disputes.length === 0) return 0;
      const ids = disputes.map((d) => d.id);
      const keys: string[] = [];
      for (const dispute of disputes) {
        keys.push(...dispute.evidenceKeys);
        for (const message of await tx.messages(dispute.id)) keys.push(...message.evidenceKeys);
      }
      keys.push(...(await tx.retainedKeys(ids)));
      await deleteEvidence(deps, keys, "retention");
      await tx.markEvidenceErased(ids, new Date(now));
      return ids.length;
    },
    "write",
  );
  if (expired > 0) log.info("evidence_expired", { disputes: expired });
  const pending = await deps.store.tx(SYSTEM, (tx) => tx.pendingErasures());
  for (const userId of pending) {
    try {
      await eraseUser(deps, userId, correlationId);
    } catch (error) {
      log.error("erasure_failed", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  await deps.store.tx(SYSTEM, (tx) => tx.purgeKeyed(new Date(deps.now() - KEYED_TTL_MS)), "write");
}
