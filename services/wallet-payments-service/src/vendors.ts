import { SETTINGS_DEFAULTS, walletPaymentsEvents } from "@heydovo/contracts";
import type { RefType } from "@heydovo/contracts";

import { DAY_MS, emit, keyedWrite, stableId, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { payoutLines, vendorPayable } from "./ledger";
import { isUuid } from "./lib/ids";
import { payoutSetup } from "./payout-setup";
import type { PayoutSetup } from "./payout-setup";
import { refuse } from "./refuse";
import { storeDays } from "./store-days";
import { StripeError } from "./stripe";
import type { Actor, PayoutRow } from "./store";

/**
 * The vendor's money (docs/ALGORITHMS.md §13; D-028, D-036, D-047): payouts through Stripe Connect,
 * statements, earnings and the payout account. Vendor reads take api-gateway's verified actor and
 * read only that vendor's figures (RLS binds the vendor too); a paused or closed vendor still reads
 * (D-047). Earnings are for the owner and managers; statements and payouts for the owner alone, and
 * a store's days end at midnight in its own timezone (the owner, 2026-12-23). The payout account is
 * set up only by the owner with a 2FA in the last 10 minutes (D-036).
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

type Role = VendorActorInput["role"];
const EARNINGS_READERS: readonly Role[] = ["owner", "manager"];
const PAYOUTS_READERS: readonly Role[] = ["owner"];
const READ_STATUSES = new Set(["approved", "paused", "closed"]);

/** The RLS actor for a vendor's own reads, after the role and status checks. */
function reader(actor: VendorActorInput, roles: readonly Role[]): Actor {
  if (!roles.includes(actor.role) || !READ_STATUSES.has(actor.vendorStatus))
    throw refuse("FORBIDDEN");
  return { kind: "vendor", vendorId: actor.vendorId, role: actor.role, status: actor.vendorStatus };
}

// UTC days: the payout run and finance's ledger filter. What a store reads is cut by `storeDays`.
const dayStart = (date: string) => new Date(`${date}T00:00:00.000Z`);
const dayEnd = (date: string) => new Date(`${date}T23:59:59.999Z`);

/**
 * The period's figures, its days cut at midnight in the store's own timezone. A manager reads this
 * week's alone, for Home, never a month's statement or a span to work the payouts out from (the
 * owner, 2026-12-23): on the store's calendar, from 7 days back at most to tomorrow at most, since
 * Home's week ends on UTC's date.
 */
async function figures(
  deps: Deps,
  actor: VendorActorInput,
  roles: readonly Role[],
  period: Period,
  correlationId: string,
) {
  // Who may read is settled before vendor-service is asked, and it is asked outside the transaction.
  const as = reader(actor, roles);
  const timezone = await deps.vendorTimezone(actor.vendorId, correlationId);
  const days = storeDays(timezone);
  const now = deps.now();
  const thisWeek = period.from >= days.date(now, -7) && period.to <= days.date(now, 1);
  if (actor.role !== "owner" && !thisWeek) throw refuse("FORBIDDEN");
  return deps.store.tx(
    as,
    async (tx) => {
      const [from, to] = [days.start(period.from), days.end(period.to)];
      const sales = await tx.vendorSales(actor.vendorId, from, to);
      const payouts = await tx.payouts(
        actor.vendorId,
        { from: period.from, to: period.to },
        undefined,
        100,
      );
      return {
        timezone,
        salesCents: sales.reduce((a, h) => a + h.itemsSubtotalCents, 0),
        commissionCents: sales.reduce((a, h) => a + h.commissionCents, 0),
        taxCollectedCents: sales.reduce((a, h) => a + h.vendorTaxCents, 0),
        // What refunds made in the period took off its credit in the ledger (§12), never what the
        // customer got back (the owner, 2026-12-23).
        refundsCents: await tx.vendorRefundCents(actor.vendorId, from, to),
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
  correlationId: string,
) {
  const f = await figures(deps, input.actor, EARNINGS_READERS, input.period, correlationId);
  const held = Math.max(0, f.balance);
  return {
    period: input.period,
    timezone: f.timezone,
    salesCents: f.salesCents,
    commissionCents: f.commissionCents,
    refundsCents: f.refundsCents,
    taxCollectedCents: f.taxCollectedCents,
    // The payouts' total: left out for a manager, who never sees payouts (RLS gives them none, so
    // a figure here would be a wrong 0).
    ...(PAYOUTS_READERS.includes(input.actor.role) ? { paidCents: f.paidCents } : {}),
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
  correlationId: string,
) {
  const f = await figures(deps, input.actor, PAYOUTS_READERS, input.period, correlationId);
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
    return {
      format: "json" as const,
      timezone: f.timezone,
      lines: [line],
      totalPaidCents: f.paidCents,
    };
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
    timezone: f.timezone,
    filename: `hey-dovo-statement-${input.period.from}-${input.period.to}.csv`,
    csv: `${header.map(csvCell).join(",")}\r\n${row.map(csvCell).join(",")}\r\n`,
  };
}

/** `period` compares the payouts' own dates (the run's), so it cuts no day in any timezone. */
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
    reader(input.actor, PAYOUTS_READERS),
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
 * The caller gives a write 10 seconds (packages/sdk). No call to another service or to Stripe runs
 * past 8, so 2 are left for this service's own database.
 */
const ONBOARDING_MS = 8_000;
/**
 * What each of its two calls to Stripe may take, never more than what is left of that. Making an
 * account is slow at Stripe, often near 4 seconds: with 4, 2 of 11 sandbox runs (2026-12-25) ended
 * a first press with nothing. When that leaves the link too little, the account's row is kept and
 * the next press has only the link to ask for.
 */
const ONBOARDING_ACCOUNT_MS = 6_000;
const ONBOARDING_LINK_MS = 4_000;

/**
 * The payout account (Accounts v2, a recipient with the Express dashboard; PENDING recommended
 * setup). Owner only, with a 2FA in the last 10 minutes, checked here again (D-036). Answers
 * Stripe's hosted onboarding link: the embedded onboarding needs an account session's client
 * secret, which the contract does not carry yet (docs/overnight/step-12-decisions.md).
 *
 * D-248: first the keyed write, which leaves the store with its one account (made at Stripe, with
 * the owner's email from vendor-service, only when the store has none), then the link, for the
 * account in the store's own row: of two first presses at once one row stays, whatever each was
 * answered. A press Stripe did not answer in time leaves nothing here, and the next one finds the
 * same account at Stripe, by its key (Stripe keeps it 30 days).
 * The link opens the store's payout account, so it is kept nowhere: the stored answer holds none,
 * and what is stored is never answered (one stored before D-248 held a link), so a repeat of the
 * key gets a new link.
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
  // The flag (PAYOUT_SETUP_ENABLED): off, nobody is asked and nothing is made.
  if (!deps.payoutSetup) throw refuse("UNAVAILABLE");
  const { vendorId } = actor;
  const log = deps.logger(correlationId);
  const answerBy = deps.now() + ONBOARDING_MS;
  /** One call to Stripe in the time left. Its failure is logged in Stripe's short code alone. */
  const askStripe = async <T>(
    failed: string,
    atMostMs: number,
    call: (timeoutMs: number) => Promise<T>,
  ) => {
    const timeoutMs = Math.min(atMostMs, answerBy - deps.now());
    if (timeoutMs <= 0) {
      log.warn("connect_onboarding_out_of_time");
      throw refuse("UNAVAILABLE");
    }
    try {
      return await call(timeoutMs);
    } catch (error) {
      const reason = error instanceof StripeError ? (error.stripeCode ?? null) : null;
      // Stripe holds this store's key for other details: an account was made, its answer was lost,
      // then the owner's email changed. No press gets through until Stripe forgets the key.
      if (reason === "idempotency_error") log.error("connect_account_key_taken", { reason });
      else
        log.warn(failed, {
          failure: error instanceof StripeError ? error.failure : "error",
          reason,
        });
      throw refuse("UNAVAILABLE");
    }
  };
  const accountOf = () => deps.store.tx(SYSTEM, (tx) => tx.connectAccount(vendorId));

  await keyedWrite(deps, {
    method: "createConnectOnboardingLink",
    input: { ...input },
    prepare: async () => {
      const known = await accountOf();
      if (known !== undefined) return known;
      const contactEmail = await deps.payoutEmail(vendorId, correlationId);
      const made = await askStripe("connect_account_failed", ONBOARDING_ACCOUNT_MS, (timeoutMs) =>
        deps.stripe.createRecipientAccount({
          vendorId,
          contactEmail,
          idempotencyKey: `wallet:connect:${vendorId}`,
          timeoutMs,
        }),
      );
      return made.id;
    },
    work: async (tx, accountId) => {
      // One press at a time: the first to write the row is the one that tells the owner.
      await tx.lockKey("connect", vendorId);
      if ((await tx.connectAccount(vendorId)) === undefined) {
        await tx.insertConnectAccount(vendorId, accountId);
        // Every payout account change emails the owner (answer 3, 2026-11-30).
        await emit(tx, deps.now, walletPaymentsEvents["payout_account.changed"], {
          data: { vendorId, changedAt: new Date(deps.now()).toISOString() },
          correlationId,
          idempotencyKey: `payout_account.changed:${vendorId}:${accountId}`,
        });
      }
      return { ok: true as const };
    },
  });

  const accountId = await accountOf();
  if (accountId === undefined) throw new Error("a payout account's key without its row");
  const link = await askStripe("connect_link_failed", ONBOARDING_LINK_MS, (timeoutMs) =>
    deps.stripe.createAccountLink({
      accountId,
      refreshUrl: `${deps.urls.vendorPortal}/settings/payouts?refresh=1`,
      returnUrl: `${deps.urls.vendorPortal}/settings/payouts?done=1`,
      timeoutMs,
    }),
  );
  return { url: link.url, expiresAt: new Date(link.expiresAt).toISOString() };
}

/**
 * The caller gives a read 3 seconds a try (packages/sdk): Stripe is never waited for past 2, the
 * time our own row took included.
 */
const PAYOUT_SETUP_MS = 2_000;

/**
 * Where the store's payout set-up stands, read from Stripe now and kept nowhere (D-256). The owner
 * alone, of a store that is not rejected or closed, as for the link above. The account is the one in
 * the store's own row, never one the caller names. It makes nothing, so it answers with
 * PAYOUT_SETUP_ENABLED off too.
 *
 * Stripe is asked once. Whatever keeps it from saying is the answer `unknown`, not a refusal: the
 * caller asks again after UNAVAILABLE, up to twice more, and would call Stripe each time.
 * UNAVAILABLE is our own database alone, and then Stripe has not been asked.
 */
export async function getPayoutSetup(
  deps: Deps,
  { actor }: { actor: VendorActorInput },
  correlationId: string,
): Promise<PayoutSetup> {
  if (actor.role !== "owner") throw refuse("FORBIDDEN");
  if (["rejected", "closed"].includes(actor.vendorStatus)) throw refuse("FORBIDDEN");
  const log = deps.logger(correlationId);
  const answerBy = deps.now() + PAYOUT_SETUP_MS;
  // The system reads the row: no store's own session may (the table's RLS).
  const accountId = await deps.store.tx(SYSTEM, (tx) => tx.connectAccount(actor.vendorId), "read");
  if (accountId === undefined) return { state: "not_started" };
  const timeoutMs = answerBy - deps.now();
  if (timeoutMs <= 0) {
    log.warn("payout_setup_out_of_time");
    throw refuse("UNAVAILABLE");
  }
  try {
    return payoutSetup(await deps.stripe.getRecipientAccount({ accountId, timeoutMs }));
  } catch (error) {
    const failure = error instanceof StripeError ? error.failure : "error";
    const reason = error instanceof StripeError ? (error.stripeCode ?? null) : null;
    // A definite no stays one however often the page asks: a person has to look.
    if (failure === "invalid") log.error("payout_setup_unread", { failure, reason });
    else log.warn("payout_setup_unread", { failure, reason });
    return { state: "unknown" };
  }
}

/**
 * Pays every vendor what is due for a period that is over (§13): the vendor payable from orders
 * completed by the period's end and more than the dispute buffer (7 days) ago, less open
 * chargebacks on its orders.
 * One payout per vendor and period (its id derives from them). A vendor never has two payouts in
 * flight: an earlier payout left `pending` or `failed` is settled first, so a later period never
 * counts money that one may already have sent (src/vendors.ts `payVendor`).
 * Asked again with the key of a run that has ended, it runs nothing and answers the same; while that
 * run is still going, the claims below keep the two apart. To pay what a run could not, start a new
 * run with a new key.
 * shortcut: runs inline, no Workflow binding yet; the answer names the run.
 */
export async function runPayouts(
  deps: Deps,
  input: { period: Period; idempotencyKey: string },
  correlationId: string,
) {
  return keyedWrite(deps, {
    method: "runPayouts",
    input: { ...input },
    prepare: () => payEveryVendor(deps, input, correlationId),
    work: (_tx, out) => Promise.resolve(out),
  });
}

async function payEveryVendor(deps: Deps, input: { period: Period }, correlationId: string) {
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
 * How long a run that took a payout may still be sending it: far past two Stripe calls (10 seconds
 * each, src/stripe-fetch.ts) and the time a transfer whose answer was lost takes to be listed.
 */
const PAYOUT_CLAIM_MS = 10 * 60_000;

/**
 * One vendor's payout. Under a lock on the vendor: an unsettled payout (any period) is the one paid
 * now; otherwise this period's, made if anything is due. Before an unsettled payout is sent again,
 * Stripe is asked whether its transfer exists (Stripe forgets an idempotency key after 24 hours);
 * if not, it is sent for what is due now (never a stale amount), under a key naming that amount.
 * Only a sent payout is posted to the ledger, so `due` counts nothing that has not left.
 *
 * The lock ends before Stripe is asked, so the row says who is paying (D-223): a run claims it with
 * the time and the amount. For 10 minutes another run leaves a claimed payout alone, for another
 * amount is another key at Stripe, a second transfer. After a failure whose outcome is unknown (a
 * timeout) the claim stays, and only the same amount, the same key, is asked again meanwhile. Only
 * Stripe's refusal of the transfer itself frees the payout at once: refused anything else, an
 * earlier run's transfer may still be on its way.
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
      const claimedAt = new Date(deps.now());
      if (prior !== undefined) {
        const claimed =
          prior.claimedAt !== undefined && +claimedAt - +prior.claimedAt < PAYOUT_CLAIM_MS;
        if (claimed && (prior.status === "pending" || prior.amountCents !== due)) return undefined;
        // Nothing due any more: Stripe is still asked whether the earlier transfer left.
        const row: PayoutRow = {
          ...prior,
          claimedAt,
          ...(due > 0 ? { status: "pending" as const, amountCents: due } : {}),
        };
        await tx.savePayout(row);
        return { account, due, row, retry: true };
      }
      if (due <= 0) return undefined;
      const row: PayoutRow = {
        id: await stableId(`payout:${vendorId}:${period.from}:${period.to}`),
        vendorId,
        periodFrom: period.from,
        periodTo: period.to,
        amountCents: due,
        status: "pending",
        createdAt: claimedAt,
        claimedAt,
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
  let asked = false;
  try {
    if (plan.retry) sent = await deps.stripe.transferInGroup(group);
    if (sent === undefined) {
      // Nothing left Stripe for this payout: what is due now, or nothing if nothing is.
      if (plan.due <= 0) return;
      const amountCents = plan.due;
      asked = true;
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
        // Another run may have sent it, or taken it over, meanwhile: never marked failed under it.
        if (now === undefined || now.status === "sent") return;
        if (+(now.claimedAt ?? 0) !== +(plan.row.claimedAt ?? 0)) return;
        // Stripe refused the transfer: nothing left, so it is free at once. Any other failure, or a
        // refusal of the question before it, may leave money on its way: the claim stays.
        const refused = asked && error instanceof StripeError && error.failure !== "unavailable";
        await tx.savePayout({
          ...now,
          status: "failed",
          ...(refused ? { claimedAt: undefined } : {}),
        });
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
      if (!posted) {
        // Another run recorded this payout first. The same transfer is only the same answer; another
        // one is money the ledger does not have: staff take it back at Stripe.
        const kept = await tx.payoutFor(vendorId, plan.row.periodFrom, plan.row.periodTo);
        if (kept?.transferId !== done.id)
          deps.logger(correlationId).error("payout_sent_twice", {
            payoutId,
            amountCents: done.amountCents,
          });
        return;
      }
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
