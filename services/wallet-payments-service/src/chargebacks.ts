import { walletPaymentsEvents } from "@heydovo/contracts";

import { emit, keyedWrite, stableId, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { chargebackLines } from "./ledger";
import { clawbackAt } from "./payments";
import { refuse } from "./refuse";
import type { ChargebackRow, Tx } from "./store";

/**
 * Chargebacks (docs/ALGORITHMS.md §21; D-059, D-088 item 2, D-089). Stripe takes the disputed
 * amount when the dispute opens: the wallet records the case, posts the reserve, takes back the
 * points the order earned and publishes `chargeback.opened` (auth-security pauses ordering on it,
 * admin-service opens the review item). Evidence goes to Stripe only with two staff approvals.
 * The outcome releases the reserve (won) or books the loss (lost).
 */

export async function disputeOpened(
  tx: Tx,
  deps: Deps,
  d: { disputeId: string; paymentIntentId: string; amountCents: number; dueBy: number },
  correlationId: string,
): Promise<"opened" | "ignored"> {
  if (await tx.chargebackByDispute(d.disputeId)) return "ignored";
  const h = await tx.holdByPaymentIntent(d.paymentIntentId);
  if (h === undefined) return "ignored";
  const now = new Date(deps.now());
  const row: ChargebackRow = {
    id: await stableId(`chargeback:${d.disputeId}`),
    disputeId: d.disputeId,
    holdId: h.id,
    userId: h.userId,
    refType: h.refType,
    refId: h.refId,
    vendorId: h.vendorId,
    amountCents: d.amountCents,
    status: "open",
    evidenceDueAt: new Date(d.dueBy * 1000),
    openedAt: now,
  };
  await tx.insertChargeback(row);
  await tx.post({
    id: await stableId(`tx:chargeback:${d.disputeId}:opened`),
    kind: "chargeback_opened",
    refType: h.refType,
    refId: h.refId,
    entryKey: `chargeback:${d.disputeId}:opened`,
    lines: chargebackLines.opened(d.amountCents),
    createdAt: now,
  });
  // A charged-back order takes back the points it earned (§6, D-089).
  const left = h.pointsEarned - h.pointsClawedBack;
  if (left > 0) {
    await tx.insertPoints({
      id: await stableId(`points:clawback:dispute:${d.disputeId}`),
      userId: h.userId,
      kind: "clawback",
      points: -left,
      refType: h.refType,
      refId: h.refId,
      entryKey: `clawback:dispute:${d.disputeId}`,
      availableAt: clawbackAt(h, now),
      createdAt: now,
    });
    await tx.saveHold({ ...h, pointsClawedBack: h.pointsEarned });
  }
  await emit(tx, deps.now, walletPaymentsEvents["chargeback.opened"], {
    data: {
      caseId: row.id,
      userId: row.userId,
      refType: row.refType,
      refId: row.refId,
      amountCents: row.amountCents,
      evidenceDueAt: row.evidenceDueAt.toISOString(),
    },
    correlationId,
    idempotencyKey: `chargeback.opened:${row.id}`,
  });
  return "opened";
}

/** Thrown inside the webhook's transaction: roll back and answer Stripe 500 to be redelivered. */
export class DisputeNotOpenYet extends Error {
  constructor() {
    super("dispute closed before it was opened here: redeliver");
    this.name = "DisputeNotOpenYet";
  }
}

/**
 * A dispute closes (review Medium 11). Only `lost` books a loss; every other closing status (`won`,
 * `warning_closed` for an inquiry, any status Stripe adds) gives the reserve back, so a case never
 * stays open holding back the vendor's payouts. A close for one of our payments that arrives
 * before its open is redelivered until the open has landed.
 */
export async function disputeClosed(
  tx: Tx,
  deps: Deps,
  d: { disputeId: string; status: string; paymentIntentId?: string | undefined },
  correlationId: string,
): Promise<"closed" | "ignored"> {
  const c = await tx.chargebackByDispute(d.disputeId);
  if (c === undefined) {
    const ours =
      d.paymentIntentId !== undefined &&
      (await tx.holdByPaymentIntent(d.paymentIntentId)) !== undefined;
    if (ours) throw new DisputeNotOpenYet();
    return "ignored";
  }
  if (c.status === "won" || c.status === "lost") return "ignored";
  const outcome = d.status === "lost" ? "lost" : "won";
  const now = new Date(deps.now());
  await tx.post({
    id: await stableId(`tx:chargeback:${d.disputeId}:${outcome}`),
    kind: `chargeback_${outcome}`,
    refType: c.refType,
    refId: c.refId,
    entryKey: `chargeback:${d.disputeId}:closed`,
    lines: chargebackLines[outcome](c.amountCents),
    createdAt: now,
  });
  await tx.saveChargebackStatus(c.id, outcome, now);
  await emit(tx, deps.now, walletPaymentsEvents["chargeback.closed"], {
    data: { caseId: c.id, outcome, amountCents: c.amountCents },
    correlationId,
    idempotencyKey: `chargeback.closed:${c.id}`,
  });
  return "closed";
}

export async function getChargebackCase(deps: Deps, input: { caseId: string }) {
  const c = await deps.store.tx(SYSTEM, (tx) => tx.chargeback(input.caseId));
  if (c === undefined) throw refuse("NOT_FOUND");
  return {
    caseId: c.id,
    userId: c.userId,
    refType: c.refType,
    refId: c.refId,
    amountCents: c.amountCents,
    reservedCents: c.status === "won" || c.status === "lost" ? 0 : c.amountCents,
    status: c.status,
    evidenceDueAt: c.evidenceDueAt.toISOString(),
    openedAt: c.openedAt.toISOString(),
  };
}

/**
 * Stages the evidence at Stripe after auth-security redeemed two staff approvals bound to this case
 * (D-088 item 2). Stripe takes evidence once, so it is staged (`submit=false`), never submitted:
 * the files stay in R2 and staff attach them and submit in Stripe's dashboard before the due date,
 * until the wallet may read the evidence bucket and upload through Stripe's Files API (an
 * allow-list row; docs/overnight/step-12-decisions.md 16, revised after review High 3). The case
 * stays `open`: nothing has been submitted.
 */
export async function submitChargebackEvidence(
  deps: Deps,
  input: { caseId: string; evidenceKeys: string[]; approvalIds: string[]; idempotencyKey: string },
  correlationId: string,
) {
  return keyedWrite(deps, {
    method: "submitChargebackEvidence",
    input: { ...input },
    prepare: async () => {
      const c = await deps.store.tx(SYSTEM, (tx) => tx.chargeback(input.caseId));
      if (c === undefined) throw refuse("NOT_FOUND");
      if (c.status !== "open") throw refuse("CONFLICT");
      await deps.auth.redeemStaffApprovals(
        {
          approvalIds: input.approvalIds,
          bound: { action: "chargeback_evidence", refType: "chargeback", refId: c.id },
          idempotencyKey: input.idempotencyKey,
        },
        correlationId,
      );
      try {
        await deps.stripe.stageDisputeEvidence({
          disputeId: c.disputeId,
          evidence: {
            uncategorized_text: `Hey Dovo evidence pack ${c.id}: ${String(input.evidenceKeys.length)} documents, held by Hey Dovo on request.`,
          },
          idempotencyKey: `wallet:evidence:${c.id}:${input.idempotencyKey}`,
        });
      } catch {
        throw refuse("UNAVAILABLE");
      }
      return c;
    },
    work: async (tx, c) => {
      const now = await tx.chargeback(c.id);
      if (now?.status !== "open") throw refuse("CONFLICT");
      return { ok: true as const };
    },
  });
}
