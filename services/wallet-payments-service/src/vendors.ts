import { SETTINGS_DEFAULTS, walletPaymentsEvents } from "@heydovo/contracts";
import type { RefType } from "@heydovo/contracts";

import { DAY_MS, emit, keyedWrite, stableId, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { payoutLines, vendorPayable } from "./ledger";
import { isUuid } from "./lib/ids";
import { refuse } from "./refuse";
import { StripeError } from "./stripe";
import type { Actor, PayoutRow } from "./store";

/**
 * The vendor's money (docs/ALGORITHMS.md §13; D-028, D-036, D-047): payouts through Stripe Connect,
 * statements, earnings and the payout account. Vendor reads take api-gateway's verified actor and
 * read only that vendor's figures (RLS binds the vendor too); a paused or closed vendor still reads
 * (D-047). The payout account is set up only by the owner with a 2FA in the last 10 minutes (D-036).
 */

interface VendorActorInput {
  kind: "vendor";
  id: string;
  vendorId: string;
  role: "owner" | "manager" | "staff";
  vendorStatus: string;
}
interface Period {
  from: string;
  to: string;
}

const READERS = new Set(["owner", "manager"]);
const READ_STATUSES = new Set(["approved", "paused", "closed"]);

/** The RLS actor for a vendor's own reads, after the role and status checks. */
function reader(actor: VendorActorInput): Actor {
  if (!READERS.has(actor.role) || !READ_STATUSES.has(actor.vendorStatus)) throw refuse("FORBIDDEN");
  return { kind: "vendor", vendorId: actor.vendorId, role: actor.role, status: actor.vendorStatus };
}

const dayStart = (date: string) => new Date(`${date}T00:00:00.000Z`);
const dayEnd = (date: string) => new Date(`${date}T23:59:59.999Z`);

async function figures(deps: Deps, actor: VendorActorInput, period: Period) {
  return deps.store.tx(
    reader(actor),
    async (tx) => {
      const sales = await tx.vendorSales(actor.vendorId, dayStart(period.from), dayEnd(period.to));
      const payouts = await tx.payouts(
        actor.vendorId,
        { from: period.from, to: period.to },
        undefined,
        100,
      );
      const refunds = await Promise.all(sales.map((h) => tx.refundsFor(h.refType, h.refId)));
      return {
        salesCents: sales.reduce((a, h) => a + h.itemsSubtotalCents, 0),
        commissionCents: sales.reduce((a, h) => a + h.commissionCents, 0),
        taxCollectedCents: sales.reduce((a, h) => a + h.vendorTaxCents, 0),
        // Refunds the vendor bears (§12): those its own fault reasons charge back to it.
        refundsCents: refunds
          .flat()
          .filter((r) =>
            ["item_issue", "substitution_refused", "vendor_declined"].includes(r.reasonKind),
          )
          .reduce((a, r) => a + r.amountCents, 0),
        paidCents: payouts
          .filter((p) => p.status === "sent")
          .reduce((a, p) => a + p.amountCents, 0),
        payouts,
        balance: -(await tx.balance(vendorPayable(actor.vendorId))),
        inDispute: await tx.openChargebackCents(actor.vendorId),
      };
    },
    "read",
  );
}

export async function getVendorEarnings(
  deps: Deps,
  input: { actor: VendorActorInput; period: Period },
) {
  const f = await figures(deps, input.actor, input.period);
  const held = Math.max(0, f.balance);
  return {
    period: input.period,
    salesCents: f.salesCents,
    commissionCents: f.commissionCents,
    refundsCents: f.refundsCents,
    taxCollectedCents: f.taxCollectedCents,
    paidCents: f.paidCents,
    heldCents: held,
    inDisputeCents: f.inDispute,
  };
}

const csvCell = (value: string | number) => {
  const s = String(value);
  // Never a formula in a spreadsheet (CSV injection), always quoted.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replaceAll('"', '""')}"`;
};

export async function getVendorStatement(
  deps: Deps,
  input: { actor: VendorActorInput; period: Period; format: "json" | "csv" },
) {
  const f = await figures(deps, input.actor, input.period);
  const line = {
    period: input.period,
    salesCents: f.salesCents,
    commissionCents: f.commissionCents,
    refundsCents: f.refundsCents,
    taxCollectedCents: f.taxCollectedCents,
    paidCents: f.paidCents,
    status:
      f.paidCents > 0
        ? ("paid" as const)
        : f.inDispute > 0
          ? ("held" as const)
          : ("pending" as const),
  };
  if (input.format === "json")
    return { format: "json" as const, lines: [line], totalPaidCents: f.paidCents };
  const header = [
    "from",
    "to",
    "sales_cents",
    "commission_cents",
    "refunds_cents",
    "tax_collected_cents",
    "paid_cents",
    "status",
  ];
  const row = [
    input.period.from,
    input.period.to,
    line.salesCents,
    line.commissionCents,
    line.refundsCents,
    line.taxCollectedCents,
    line.paidCents,
    line.status,
  ];
  return {
    format: "csv" as const,
    filename: `hey-dovo-statement-${input.period.from}-${input.period.to}.csv`,
    csv: `${header.map(csvCell).join(",")}\r\n${row.map(csvCell).join(",")}\r\n`,
  };
}

export async function listVendorPayouts(
  deps: Deps,
  input: {
    actor: VendorActorInput;
    status?: PayoutRow["status"][] | undefined;
    period?: Period | undefined;
    page: { cursor?: string | undefined; limit: number };
  },
) {
  const limit = Math.min(input.page.limit, 50);
  // The cursor is the last payout's id (src/db.ts compares ids): anything else is refused.
  if (input.page.cursor !== undefined && !isUuid(input.page.cursor))
    throw refuse("VALIDATION_FAILED");
  const rows = await deps.store.tx(
    reader(input.actor),
    (tx) =>
      tx.payouts(
        input.actor.vendorId,
        {
          statuses: input.status,
          ...(input.period === undefined ? {} : { from: input.period.from, to: input.period.to }),
        },
        input.page.cursor,
        limit + 1,
      ),
    "read",
  );
  const items = rows.slice(0, limit).map((p) => ({
    payoutId: p.id,
    period: { from: p.periodFrom, to: p.periodTo },
    amountCents: p.amountCents,
    status: p.status,
    ...(p.sentAt === undefined ? {} : { sentAt: p.sentAt.toISOString() }),
  }));
  const last = rows[limit - 1];
  return { items, ...(rows.length > limit && last !== undefined ? { nextCursor: last.id } : {}) };
}

/**
 * The payout account (Accounts v2, a recipient with the Express dashboard; PENDING recommended
 * setup). Owner only, with a 2FA in the last 10 minutes, checked here again (D-036). Answers
 * Stripe's hosted onboarding link: the embedded onboarding needs an account session's client
 * secret, which the contract does not carry yet (docs/overnight/step-12-decisions.md).
 */
export async function createConnectOnboardingLink(
  deps: Deps,
  input: { actor: VendorActorInput; twoFactorAt: string; idempotencyKey: string },
  correlationId: string,
) {
  const { actor } = input;
  if (actor.role !== "owner") throw refuse("FORBIDDEN");
  if (["rejected", "closed"].includes(actor.vendorStatus)) throw refuse("FORBIDDEN");
  const at = Date.parse(input.twoFactorAt);
  if (!Number.isFinite(at) || at > deps.now() + 60_000 || deps.now() - at > 10 * 60_000)
    throw refuse("TWO_FACTOR_REQUIRED");
  const payoutEmail = deps.payoutEmail;
  if (payoutEmail === undefined) {
    deps.logger(correlationId).warn("connect_onboarding_unavailable", {
      reason:
        "no contact email source: vendor-service's contact method is not built (docs/PENDING.md)",
    });
    throw refuse("UNAVAILABLE");
  }
  return keyedWrite(deps, {
    method: "createConnectOnboardingLink",
    input: { ...input },
    prepare: async () => {
      const existing = await deps.store.tx(SYSTEM, (tx) => tx.connectAccount(actor.vendorId));
      try {
        const accountId =
          existing ??
          (
            await deps.stripe.createRecipientAccount({
              vendorId: actor.vendorId,
              contactEmail: await payoutEmail(actor.vendorId),
              idempotencyKey: `wallet:connect:${actor.vendorId}`,
            })
          ).id;
        const link = await deps.stripe.createAccountLink({
          accountId,
          refreshUrl: `${deps.urls.vendorPortal}/settings/payouts?refresh=1`,
          returnUrl: `${deps.urls.vendorPortal}/settings/payouts?done=1`,
        });
        return { accountId, fresh: existing === undefined, link };
      } catch (error) {
        if (error instanceof StripeError) throw refuse("UNAVAILABLE");
        throw error;
      }
    },
    work: async (tx, p) => {
      if (p.fresh) {
        await tx.insertConnectAccount(actor.vendorId, p.accountId);
        // Every payout account change emails the owner (answer 3, 2026-11-30).
        await emit(tx, deps.now, walletPaymentsEvents["payout_account.changed"], {
          data: { vendorId: actor.vendorId, changedAt: new Date(deps.now()).toISOString() },
          correlationId,
          idempotencyKey: `payout_account.changed:${actor.vendorId}:${p.accountId}`,
        });
      }
      return { url: p.link.url, expiresAt: new Date(p.link.expiresAt).toISOString() };
    },
  });
}

/**
 * Pays every vendor what is due for a period that is over (§13): the vendor payable from orders
 * completed by the period's end and more than the dispute buffer (7 days) ago, less open
 * chargebacks on its orders.
 * One payout per vendor and period (its id derives from them). A vendor never has two payouts in
 * flight: an earlier payout left `pending` or `failed` is settled first, so a later period never
 * counts money that one may already have sent (src/vendors.ts `payVendor`).
 * shortcut: runs inline, no Workflow binding yet; the answer names the run.
 */
export async function runPayouts(
  deps: Deps,
  input: { period: Period; idempotencyKey: string },
  correlationId: string,
) {
  const log = deps.logger(correlationId);
  const bufferDays = SETTINGS_DEFAULTS.payoutDisputeBufferDays;
  // A period is paid once it is over; within it, only orders completed more than the buffer ago.
  if (+dayEnd(input.period.to) > deps.now()) throw refuse("CONFLICT");
  const cutoff = new Date(Math.min(+dayEnd(input.period.to), deps.now() - bufferDays * DAY_MS));
  const workflowId = `payouts:${input.period.from}:${input.period.to}`;
  // A page of vendors at a time, in id order, until a short page: every vendor is reached.
  let after = "";
  for (;;) {
    const page = await deps.store.tx(SYSTEM, (tx) =>
      tx.vendorsWithPayable(after, VENDORS_PER_PAGE),
    );
    for (const vendorId of page) {
      try {
        await payVendor(deps, vendorId, input.period, cutoff, correlationId);
      } catch (error) {
        log.error("payout failed", {
          errorType: error instanceof Error ? error.name : typeof error,
        });
      }
    }
    if (page.length < VENDORS_PER_PAGE) break;
    after = page.at(-1) ?? "";
  }
  return { workflowId };
}

const VENDORS_PER_PAGE = 500;
const UNSETTLED: PayoutRow["status"][] = ["pending", "failed"];

/**
 * One vendor's payout. Under a lock on the vendor: an unsettled payout (any period) is the one paid
 * now; otherwise this period's, made if anything is due. Before an unsettled payout is sent again,
 * Stripe is asked whether its transfer exists (Stripe forgets an idempotency key after 24 hours);
 * if not, it is sent for what is due now (never a stale amount), under a key naming that amount.
 * Only a sent payout is posted to the ledger, so `due` counts nothing that has not left.
 */
async function payVendor(
  deps: Deps,
  vendorId: string,
  period: Period,
  cutoff: Date,
  correlationId: string,
) {
  const plan = await deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey("payout", vendorId);
      const unsettled = (await tx.payouts(vendorId, { statuses: UNSETTLED }, undefined, 1))[0];
      const prior = unsettled ?? (await tx.payoutFor(vendorId, period.from, period.to));
      if (prior?.status === "sent") return undefined;
      const account = await tx.connectAccount(vendorId);
      if (account === undefined) return undefined;
      const due =
        (await tx.vendorPayableDue(vendorId, cutoff)) - (await tx.openChargebackCents(vendorId));
      if (prior !== undefined) return { account, due, row: prior, retry: true };
      if (due <= 0) return undefined;
      const row: PayoutRow = {
        id: await stableId(`payout:${vendorId}:${period.from}:${period.to}`),
        vendorId,
        periodFrom: period.from,
        periodTo: period.to,
        amountCents: due,
        status: "pending",
        createdAt: new Date(deps.now()),
      };
      await tx.insertPayout(row);
      return { account, due, row, retry: false };
    },
    "write",
  );
  if (plan === undefined) return;
  const payoutId = plan.row.id;
  const group = `payout:${payoutId}`;
  let sent: { id: string; amountCents: number } | undefined;
  try {
    if (plan.retry) sent = await deps.stripe.transferInGroup(group);
    if (sent === undefined) {
      // Nothing left Stripe for this payout: what is due now, or nothing if nothing is.
      if (plan.due <= 0) return;
      const amountCents = plan.due;
      const transfer = await deps.stripe.createTransfer({
        destination: plan.account,
        amountCents,
        transferGroup: group,
        payoutId,
        idempotencyKey: `wallet:payout:${payoutId}:${String(amountCents)}`,
      });
      sent = { id: transfer.id, amountCents };
    }
  } catch (error) {
    const reasonCode = error instanceof StripeError ? error.failure : "error";
    // Stripe's short code (e.g. balance_insufficient), never its message: the only trace of why.
    // "failed", not "refused": a timeout (`unavailable`) may still have moved the money.
    deps.logger(correlationId).warn("payout_transfer_failed", {
      failure: reasonCode,
      reason: error instanceof StripeError ? (error.stripeCode ?? null) : null,
    });
    await deps.store.tx(
      SYSTEM,
      async (tx) => {
        await tx.lockKey("payout", vendorId);
        const now = await tx.payoutFor(vendorId, plan.row.periodFrom, plan.row.periodTo);
        // Another run may have sent it meanwhile: a sent payout is never marked failed.
        if (now === undefined || now.status === "sent") return;
        await tx.savePayout({ ...now, status: "failed" });
        await emit(tx, deps.now, walletPaymentsEvents["payout.failed"], {
          data: { payoutId, vendorId, amountCents: now.amountCents, period, reasonCode },
          correlationId,
          idempotencyKey: `payout.failed:${payoutId}:${reasonCode}`,
        });
      },
      "write",
    );
    return;
  }
  const done = sent;
  await deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey("payout", vendorId);
      const now = new Date(deps.now());
      const posted = await tx.post({
        id: await stableId(`tx:payout:${payoutId}`),
        kind: "payout",
        entryKey: `payout:${payoutId}`,
        lines: payoutLines(vendorId, done.amountCents),
        createdAt: now,
      });
      if (!posted) return;
      await tx.savePayout({
        ...plan.row,
        amountCents: done.amountCents,
        status: "sent",
        transferId: done.id,
        sentAt: now,
      });
      await emit(tx, deps.now, walletPaymentsEvents["payout.sent"], {
        data: {
          payoutId,
          vendorId,
          amountCents: done.amountCents,
          period: { from: plan.row.periodFrom, to: plan.row.periodTo },
        },
        correlationId,
        idempotencyKey: `payout.sent:${payoutId}`,
      });
    },
    "write",
  );
}

/** The ledger for finance (admin-service), filtered, oldest first, at most 100 a page. */
export async function getLedger(
  deps: Deps,
  input: {
    filter: {
      userId?: string | undefined;
      vendorId?: string | undefined;
      refType?: RefType | undefined;
      refId?: string | undefined;
      period?: Period | undefined;
    };
    page: { cursor?: string | undefined; limit: number };
  },
) {
  const f = input.filter;
  const rows = await deps.store.tx(
    SYSTEM,
    (tx) =>
      tx.ledger(
        {
          userId: f.userId,
          account: f.vendorId === undefined ? undefined : vendorPayable(f.vendorId),
          refType: f.refType,
          refId: f.refId,
          from: f.period === undefined ? undefined : dayStart(f.period.from),
          to: f.period === undefined ? undefined : dayEnd(f.period.to),
        },
        input.page.cursor,
        input.page.limit + 1,
      ),
    "read",
  );
  const items = rows.slice(0, input.page.limit);
  const last = items.at(-1);
  return {
    items: items.map((r) => ({
      transactionId: r.transactionId,
      kind: r.kind,
      account: r.account,
      amountCents: r.amountCents,
      ...(r.refType === undefined ? {} : { refType: r.refType }),
      ...(r.refId === undefined ? {} : { refId: r.refId }),
      createdAt: r.createdAt.toISOString(),
    })),
    ...(rows.length > input.page.limit && last !== undefined ? { nextCursor: last.id } : {}),
  };
}
