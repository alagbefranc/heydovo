import { postgresOutbox, postgresProcessed } from "@heydovo/sdk";
import type { SqlDb, SqlTx } from "@heydovo/sdk";
import { Client } from "pg";
import { z } from "zod";

import type { Line } from "./ledger";
import { refuse } from "./refuse";
import type {
  Actor,
  CardRow,
  ChargebackRow,
  HoldRow,
  LedgerEntryView,
  LinkRow,
  PayoutRow,
  RefundRow,
  Store,
  Tx,
} from "./store";
import { PARTS } from "./store";

/**
 * The one data module of wallet-payments-service (docs/SECURITY.md, Platform; docs/RLS_POLICIES.md):
 * every query runs inside `withActor`, one short transaction with the actor set transaction-locally,
 * so a pooled Hyperdrive connection never carries it over. Parameterised single statements only
 * (D-059); rows are checked with zod before they are used. infra/db/tests/28_wallet.sql runs every
 * statement below verbatim as svc_wallet_app (test/db.test.ts keeps the texts equal). The ledger's
 * balance is checked by the database at commit (migration 0028's deferred trigger).
 */

export interface Queryable {
  query(text: string, values: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
}

export interface Connection extends Queryable {
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

export const SET_ACTOR_SQL = `select set_config('app.actor_kind', $1, true),
  set_config('app.vendor_id', $2, true), set_config('app.vendor_role', $3, true),
  set_config('app.vendor_status', $4, true)`;

export async function withActor<T>(
  connect: Connect,
  actor: Actor,
  work: (db: Queryable) => Promise<T>,
  access: "read" | "write" = "read",
): Promise<T> {
  const connection = await connect();
  try {
    await connection.query(
      access === "read" ? "begin transaction read only" : "begin transaction read write",
      [],
    );
    try {
      await connection.query(
        SET_ACTOR_SQL,
        actor.kind === "vendor"
          ? ["vendor", actor.vendorId, actor.role, actor.status]
          : ["system", "", "", ""],
      );
      const result = await work(connection);
      await connection.query("commit", []);
      return result;
    } catch (error) {
      await connection.query("rollback", []).catch(() => undefined);
      throw error;
    }
  } finally {
    await connection.end().catch(() => undefined);
  }
}

/** A Hyperdrive connection (one per call; Hyperdrive pools them), bounded in time. */
export function hyperdriveConnect(hyperdrive: Hyperdrive): Connect {
  return async () => {
    const client = new Client({
      connectionString: hyperdrive.connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    });
    // pg-cloudflare's read loop reports the socket closing after `end()` as an `error` event; with
    // no listener that is an unhandled rejection in the Worker (seen in test/integration). A
    // failure during a query still rejects that query, so nothing is hidden here.
    client.on("error", () => undefined);
    await client.connect();
    return {
      query: async (text, values) => client.query(text, [...values]),
      end: () => client.end(),
    };
  };
}

// --- Statements ----------------------------------------------------------------------------------

const HOLD_COLUMNS = `id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before`;

export const HOLD_SQL = `select ${HOLD_COLUMNS} from wallet.holds where id = $1`;
export const HOLD_LOCK_SQL = `select ${HOLD_COLUMNS} from wallet.holds where id = $1 for update`;
export const HOLDS_FOR_SQL = `select ${HOLD_COLUMNS} from wallet.holds
  where ref_type = $1 and ref_id = $2 order by part <> 'order', created_at, id`;
export const HOLDS_FOR_LOCK_SQL = `select ${HOLD_COLUMNS} from wallet.holds
  where ref_type = $1 and ref_id = $2 order by part <> 'order', created_at, id for update`;
export const HOLD_BY_PI_SQL = `select ${HOLD_COLUMNS} from wallet.holds
  where stripe_payment_intent_id = $1`;
export const OPEN_HOLDS_SQL = `select count(*)::int as n from wallet.holds
  where user_id = $1 and status = 'held'`;
/**
 * The lapse alert (D-165; src/lapse.ts): authorisations still held whose lapse would lose money (an
 * order's PIN hold, any link authorisation; never a booking's PIN hold, charged off-session after
 * its lapse, D-089 item 3) and whose lapse (`capture_before`, or `$3` ms after the hold was made)
 * falls in ($1, $2], soonest first, at most `$4`. Only `held` rows are read, the predicate of the
 * partial index `holds_user` (migration 0028), so the scan is bounded by the holds still open,
 * never the whole history; no migration.
 */
export const HOLDS_LAPSING_SQL = `select ${HOLD_COLUMNS} from wallet.holds,
  lateral (select coalesce(capture_before, created_at + $3 * interval '1 millisecond') as lapses_at) l
  where status = 'held' and (kind = 'link_auth' or (kind = 'card' and ref_type = 'order'))
    and lapses_at > $1 and lapses_at <= $2
  order by lapses_at, id limit $4`;
export const HOLD_INSERT_SQL = `insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;
export const HOLD_SAVE_SQL = `update wallet.holds set amount_cents = $2, status = $3, vendor_id = $4,
  captured_cents = $5, refunded_cents = $6, points_returned = $7, points_earned = $8,
  points_clawed_back = $9, items_subtotal_cents = $10, vendor_tax_cents = $11,
  commission_cents = $12, stripe_payment_intent_id = $13, captured_at = $14 where id = $1`;

const LINK_COLUMNS = `id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash`;
export const LINK_FOR_SQL = `select ${LINK_COLUMNS} from wallet.payment_links
  where ref_type = $1 and ref_id = $2 and part = $3 order by created_at desc, id desc limit 1`;
export const LINK_BY_SESSION_SQL = `select ${LINK_COLUMNS} from wallet.payment_links
  where session_id = $1`;
export const LINK_BY_INTENT_SQL = `select ${LINK_COLUMNS} from wallet.payment_links
  where payment_intent_id = $1`;
export const LINK_FAILURE_SQL = `update wallet.payment_links set failed_attempts = failed_attempts + 1
  where id = $1 and status = 'open' returning failed_attempts`;
export const LINKS_LIVE_FOR_USER_SQL = `select ${LINK_COLUMNS} from wallet.payment_links
  where user_id = $1 and payment_intent_id is not null and status <> 'paid' and expires_at > $2
    and created_at <= $3
  order by expires_at, id limit 50`;
export const LINK_CLOSE_SQL = `update wallet.payment_links set status = $2
  where id = $1 and status = 'open' returning id`;
/**
 * The sweep's page (D-152): ids after `$2` first, then from the lowest up to it, so each run starts
 * where its `$2` falls and links it cannot settle never hold back the rest (the partial index
 * `payment_links_open_intents` keeps the set to open links on our page).
 */
export const LINKS_EXPIRED_SQL = `select ${LINK_COLUMNS} from wallet.payment_links
  where status = 'open' and payment_intent_id is not null and expires_at < $1
  order by id <= $2, id limit $3`;
export const LINK_INSERT_SQL = `insert into wallet.payment_links (id, hold_id, user_id, ref_type,
  ref_id, part, amount_cents, session_id, url, status, expires_at, created_at, payment_intent_id,
  hold_kind, summary_hash) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
  $15)`;
export const LINK_STATUS_SQL = "update wallet.payment_links set status = $2 where id = $1";

export const CUSTOMER_SQL = "select stripe_customer_id from wallet.customers where user_id = $1";
export const USER_BY_CUSTOMER_SQL =
  "select user_id from wallet.customers where stripe_customer_id = $1";
export const CUSTOMER_INSERT_SQL = `insert into wallet.customers (user_id, stripe_customer_id)
  values ($1, $2) on conflict (user_id) do nothing`;
const CARD_COLUMNS = `id, user_id, payment_method_id, brand, last4, exp_month, exp_year,
  is_default, created_at`;
export const CARDS_SQL = `select ${CARD_COLUMNS} from wallet.saved_cards
  where user_id = $1 order by created_at, id`;
export const CARD_INSERT_SQL = `insert into wallet.saved_cards (id, user_id, payment_method_id,
  brand, last4, exp_month, exp_year, is_default, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict do nothing`;
export const CARD_DELETE_SQL = "delete from wallet.saved_cards where id = $1";
/**
 * The default moves in two statements, the old one cleared first: the partial unique index
 * `saved_cards_one_default` is checked row by row, so one statement flipping both rows fails
 * (23505) whenever it reaches the new default first (pgTAP 28 moves it back and forth).
 */
export const CARD_DEFAULT_CLEAR_SQL = `update wallet.saved_cards set is_default = false
  where user_id = $1 and is_default and id <> $2`;
export const CARD_DEFAULT_SET_SQL = `update wallet.saved_cards set is_default = true
  where user_id = $1 and id = $2 and not is_default`;
export const VAULT_ERASE_CARDS_SQL = "delete from wallet.saved_cards where user_id = $1";
export const VAULT_ERASE_CUSTOMER_SQL = "delete from wallet.customers where user_id = $1";

const REFUND_COLUMNS = `id, hold_id, user_id, ref_type, ref_id, item_id, part, reason_kind,
  amount_cents, points_returned, created_at`;
export const REFUNDS_FOR_SQL = `select ${REFUND_COLUMNS} from wallet.refunds
  where ref_type = $1 and ref_id = $2 order by created_at, id`;
export const PHOTO_REFUNDS_SQL = `select count(*)::int as count,
  coalesce(sum(amount_cents), 0)::bigint as cents from wallet.refunds
  where user_id = $1 and reason_kind = 'item_issue' and created_at >= $2`;
export const REFUND_INSERT_SQL = `insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;

export const POST_TX_SQL = `insert into wallet.ledger_transactions (id, kind, ref_type, ref_id,
  entry_key, created_at) values ($1, $2, $3, $4, $5, $6)
  on conflict (entry_key) do nothing returning id`;
export const POST_LINES_SQL = `insert into wallet.ledger_entries (transaction_id, account, amount_cents)
  select $1, l.account, l.amount_cents
  from jsonb_to_recordset($2::jsonb) as l(account text, amount_cents bigint)`;
export const LINES_OF_SQL = `select e.account, e.amount_cents from wallet.ledger_entries e
  join wallet.ledger_transactions t on t.id = e.transaction_id
  where t.entry_key = $1 order by e.id`;
export const LEDGER_SQL = `select e.id::text as id, t.id as transaction_id, t.kind, e.account,
  e.amount_cents, t.ref_type, t.ref_id, t.created_at
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where ($1::text is null or e.account = $1)
    and ($2::text is null or t.ref_type = $2)
    and ($3::uuid is null or t.ref_id = $3)
    and ($4::timestamptz is null or t.created_at >= $4)
    and ($5::timestamptz is null or t.created_at <= $5)
    and ($6::uuid is null or (t.ref_type, t.ref_id) in
         (select h.ref_type, h.ref_id from wallet.holds h where h.user_id = $6))
    and ($7::bigint is null or e.id > $7)
  order by e.id limit $8`;
export const BALANCE_SQL = `select coalesce(sum(e.amount_cents), 0)::bigint as balance
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where e.account = $1 and ($2::timestamptz is null or t.created_at <= $2)`;
export const VENDOR_REFUNDS_SQL = `select coalesce(sum(e.amount_cents), 0)::bigint as refunds
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where e.account = $1 and t.kind = 'refund' and t.created_at >= $2 and t.created_at <= $3`;
export const VENDORS_WITH_PAYABLE_SQL = `select distinct substr(account, 16) as vendor_id
  from wallet.ledger_entries where account like 'vendor\\_payable:%' and account > $1
  order by 1 limit $2`;
export const VENDOR_DUE_SQL = `select coalesce(-sum(e.amount_cents), 0)::bigint as due
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where e.account = $1 and (e.amount_cents > 0 or t.created_at <= $2)`;

export const POINTS_INSERT_SQL = `insert into wallet.points_entries (id, user_id, kind, points,
  ref_type, ref_id, entry_key, available_at, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (entry_key) do nothing returning id`;
export const POINTS_BALANCE_SQL = `select
  coalesce(sum(points) filter (where available_at <= $2), 0)::int as available,
  coalesce(sum(points) filter (where available_at > $2), 0)::int as arriving
  from wallet.points_entries where user_id = $1`;
export const POINTS_ARRIVING_SQL = `select sum(points)::int as points, available_at
  from wallet.points_entries where user_id = $1 and available_at > $2
  group by available_at having sum(points) > 0
  order by available_at limit 50`;
export const PROGRESS_SQL = `select user_id, carry_cents, completed_orders, last_completed_at
  from wallet.points_progress where user_id = $1`;
export const PROGRESS_LOCK_SQL = `select user_id, carry_cents, completed_orders, last_completed_at
  from wallet.points_progress where user_id = $1 for update`;
export const PROGRESS_SAVE_SQL = `insert into wallet.points_progress (user_id, carry_cents,
  completed_orders, last_completed_at) values ($1, $2, $3, $4)
  on conflict (user_id) do update set carry_cents = excluded.carry_cents,
  completed_orders = excluded.completed_orders, last_completed_at = excluded.last_completed_at`;
export const INACTIVE_WITH_POINTS_SQL = `select p.user_id from wallet.points_progress p
  where p.last_completed_at < $1
    and (select coalesce(sum(e.points), 0) from wallet.points_entries e where e.user_id = p.user_id) > 0
  order by p.last_completed_at limit $2`;

const CHARGEBACK_COLUMNS = `id, dispute_id, hold_id, user_id, ref_type, ref_id, vendor_id,
  amount_cents, status, evidence_due_at, opened_at, closed_at`;
export const CHARGEBACK_SQL = `select ${CHARGEBACK_COLUMNS} from wallet.chargebacks where id = $1`;
export const CHARGEBACK_BY_DISPUTE_SQL = `select ${CHARGEBACK_COLUMNS} from wallet.chargebacks
  where dispute_id = $1`;
export const CHARGEBACK_INSERT_SQL = `insert into wallet.chargebacks (id, dispute_id, hold_id, user_id,
  ref_type, ref_id, vendor_id, amount_cents, status, evidence_due_at, opened_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;
export const CHARGEBACK_STATUS_SQL =
  "update wallet.chargebacks set status = $2, closed_at = $3 where id = $1";
export const OPEN_CHARGEBACKS_SQL = `select coalesce(sum(amount_cents), 0)::bigint as cents
  from wallet.chargebacks where vendor_id = $1 and status in ('open', 'evidence_submitted')`;

export const CONNECT_SQL =
  "select stripe_account_id from wallet.connect_accounts where vendor_id = $1";
export const CONNECT_VENDOR_SQL =
  "select vendor_id from wallet.connect_accounts where stripe_account_id = $1";
export const CONNECT_INSERT_SQL = `insert into wallet.connect_accounts (vendor_id, stripe_account_id)
  values ($1, $2) on conflict (vendor_id) do nothing`;
const PAYOUT_COLUMNS = `id, vendor_id, period_from::text as period_from, period_to::text as period_to,
  amount_cents, stripe_transfer_id, status, created_at, sent_at, claimed_at`;
export const PAYOUTS_SQL = `select ${PAYOUT_COLUMNS} from wallet.payouts
  where vendor_id = $1 and ($2::text[] is null or status = any($2))
    and ($3::date is null or period_to >= $3) and ($4::date is null or period_from <= $4)
    and ($5::uuid is null or id < $5)
  order by id desc limit $6`;
export const PAYOUT_FOR_SQL = `select ${PAYOUT_COLUMNS} from wallet.payouts
  where vendor_id = $1 and period_from = $2 and period_to = $3`;
export const PAYOUT_INSERT_SQL = `insert into wallet.payouts (id, vendor_id, period_from, period_to,
  amount_cents, status, created_at, claimed_at) values ($1, $2, $3, $4, $5, $6, $7, $8)`;
export const PAYOUT_SAVE_SQL = `update wallet.payouts set status = $2, stripe_transfer_id = $3,
  sent_at = $4, amount_cents = $5, claimed_at = $6 where id = $1`;
export const VENDOR_SALES_SQL = `select ${HOLD_COLUMNS} from wallet.holds
  where vendor_id = $1 and status = 'captured' and captured_at >= $2 and captured_at <= $3
  order by captured_at, id`;

export const KEY_LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended($1, 0))";
export const KEYED_SQL = `select request_hash, response from wallet.idempotency
  where method = $1 and idempotency_key = $2`;
export const KEYED_INSERT_SQL = `insert into wallet.idempotency (method, idempotency_key,
  request_hash, response) values ($1, $2, $3, $4::jsonb)
  on conflict (method, idempotency_key) do nothing returning method`;

export const STRIPE_EVENT_SQL = `insert into wallet.stripe_events (event_id, type) values ($1, $2)
  on conflict (event_id) do nothing returning event_id`;

// --- Rows --------------------------------------------------------------------------------------

const optional = <T extends z.ZodType>(schema: T) =>
  schema.nullable().transform((v) => v ?? undefined);
const Int = z.coerce.number().int();
const RefTypeCol = z.enum(["order", "booking"]);
const PartCol = z.enum(PARTS);

const HoldRecord = z
  .object({
    id: z.string(),
    user_id: z.string(),
    ref_type: RefTypeCol,
    ref_id: z.string(),
    part: PartCol,
    kind: z.enum(["card", "link", "link_auth"]),
    held_cents: Int,
    amount_cents: Int,
    points_used: Int,
    saved_card_id: optional(z.string()),
    stripe_payment_intent_id: optional(z.string()),
    status: z.enum(["held", "captured", "released"]),
    vendor_id: optional(z.string()),
    captured_cents: Int,
    refunded_cents: Int,
    points_returned: Int,
    points_earned: Int,
    points_clawed_back: Int,
    items_subtotal_cents: Int,
    vendor_tax_cents: Int,
    commission_cents: Int,
    created_at: z.date(),
    captured_at: optional(z.date()),
    capture_before: optional(z.date()),
  })
  .transform((r): HoldRow => ({
    id: r.id,
    userId: r.user_id,
    refType: r.ref_type,
    refId: r.ref_id,
    part: r.part,
    kind: r.kind,
    heldCents: r.held_cents,
    amountCents: r.amount_cents,
    pointsUsed: r.points_used,
    savedCardId: r.saved_card_id,
    stripePaymentIntentId: r.stripe_payment_intent_id,
    status: r.status,
    vendorId: r.vendor_id,
    capturedCents: r.captured_cents,
    refundedCents: r.refunded_cents,
    pointsReturned: r.points_returned,
    pointsEarned: r.points_earned,
    pointsClawedBack: r.points_clawed_back,
    itemsSubtotalCents: r.items_subtotal_cents,
    vendorTaxCents: r.vendor_tax_cents,
    commissionCents: r.commission_cents,
    createdAt: r.created_at,
    capturedAt: r.captured_at,
    captureBefore: r.capture_before,
  }));

const LinkRecord = z
  .object({
    id: z.string(),
    hold_id: z.string(),
    user_id: z.string(),
    ref_type: RefTypeCol,
    ref_id: z.string(),
    part: PartCol,
    amount_cents: Int,
    session_id: optional(z.string()),
    url: optional(z.string()),
    status: z.enum(["open", "paid", "expired"]),
    expires_at: z.date(),
    created_at: z.date(),
    payment_intent_id: optional(z.string()),
    hold_kind: z.enum(["link", "link_auth"]),
    failed_attempts: Int,
    summary_hash: optional(z.string()),
  })
  .transform((r): LinkRow => ({
    id: r.id,
    holdId: r.hold_id,
    userId: r.user_id,
    refType: r.ref_type,
    refId: r.ref_id,
    part: r.part,
    amountCents: r.amount_cents,
    sessionId: r.session_id,
    paymentIntentId: r.payment_intent_id,
    holdKind: r.hold_kind,
    failedAttempts: r.failed_attempts,
    summaryHash: r.summary_hash,
    url: r.url,
    status: r.status,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  }));

const CardRecord = z
  .object({
    id: z.string(),
    user_id: z.string(),
    payment_method_id: z.string(),
    brand: z.string(),
    last4: z.string(),
    exp_month: Int,
    exp_year: Int,
    is_default: z.boolean(),
    created_at: z.date(),
  })
  .transform((r): CardRow => ({
    id: r.id,
    userId: r.user_id,
    paymentMethodId: r.payment_method_id,
    brand: r.brand,
    last4: r.last4,
    expMonth: r.exp_month,
    expYear: r.exp_year,
    isDefault: r.is_default,
    createdAt: r.created_at,
  }));

const RefundRecord = z
  .object({
    id: z.string(),
    hold_id: z.string(),
    user_id: z.string(),
    ref_type: RefTypeCol,
    ref_id: z.string(),
    item_id: optional(z.string()),
    part: optional(PartCol),
    reason_kind: z.string(),
    amount_cents: Int,
    points_returned: Int,
    created_at: z.date(),
  })
  .transform((r): RefundRow => ({
    id: r.id,
    holdId: r.hold_id,
    userId: r.user_id,
    refType: r.ref_type,
    refId: r.ref_id,
    itemId: r.item_id,
    part: r.part,
    reasonKind: r.reason_kind,
    amountCents: r.amount_cents,
    pointsReturned: r.points_returned,
    createdAt: r.created_at,
  }));

const LineRecord = z
  .object({ account: z.string(), amount_cents: Int })
  .transform((r): Line => ({ account: r.account, amountCents: r.amount_cents }));

const LedgerRecord = z
  .object({
    id: z.string(),
    transaction_id: z.string(),
    kind: z.string(),
    account: z.string(),
    amount_cents: Int,
    ref_type: optional(RefTypeCol),
    ref_id: optional(z.string()),
    created_at: z.date(),
  })
  .transform((r): LedgerEntryView => ({
    id: r.id,
    transactionId: r.transaction_id,
    kind: r.kind,
    account: r.account,
    amountCents: r.amount_cents,
    refType: r.ref_type,
    refId: r.ref_id,
    createdAt: r.created_at,
  }));

const ProgressRecord = z
  .object({
    user_id: z.string(),
    carry_cents: Int,
    completed_orders: Int,
    last_completed_at: optional(z.date()),
  })
  .transform((r) => ({
    userId: r.user_id,
    carryCents: r.carry_cents,
    completedOrders: r.completed_orders,
    lastCompletedAt: r.last_completed_at,
  }));

const ChargebackRecord = z
  .object({
    id: z.string(),
    dispute_id: z.string(),
    hold_id: z.string(),
    user_id: z.string(),
    ref_type: RefTypeCol,
    ref_id: z.string(),
    vendor_id: optional(z.string()),
    amount_cents: Int,
    status: z.enum(["open", "evidence_submitted", "won", "lost"]),
    evidence_due_at: z.date(),
    opened_at: z.date(),
    closed_at: optional(z.date()),
  })
  .transform((r): ChargebackRow => ({
    id: r.id,
    disputeId: r.dispute_id,
    holdId: r.hold_id,
    userId: r.user_id,
    refType: r.ref_type,
    refId: r.ref_id,
    vendorId: r.vendor_id,
    amountCents: r.amount_cents,
    status: r.status,
    evidenceDueAt: r.evidence_due_at,
    openedAt: r.opened_at,
    closedAt: r.closed_at,
  }));

const PayoutRecord = z
  .object({
    id: z.string(),
    vendor_id: z.string(),
    period_from: z.string(),
    period_to: z.string(),
    amount_cents: Int,
    stripe_transfer_id: optional(z.string()),
    status: z.enum(["pending", "sent", "failed"]),
    created_at: z.date(),
    sent_at: optional(z.date()),
    claimed_at: optional(z.date()),
  })
  .transform((r): PayoutRow => ({
    id: r.id,
    vendorId: r.vendor_id,
    periodFrom: r.period_from,
    periodTo: r.period_to,
    amountCents: r.amount_cents,
    transferId: r.stripe_transfer_id,
    status: r.status,
    createdAt: r.created_at,
    sentAt: r.sent_at,
    claimedAt: r.claimed_at,
  }));

const iso = (d: Date | undefined) => (d === undefined ? null : d.toISOString());
const outbox = postgresOutbox("wallet");
const processed = postgresProcessed("wallet");
/** A ledger page cursor is an entry id; anything else reads as "after everything" (an empty page). */
const LAST_ENTRY = "9223372036854775807";

export function postgresTx(db: Queryable): Tx {
  const rows = async (text: string, values: readonly unknown[]) =>
    (await db.query(text, values)).rows;
  const one = async <T>(schema: z.ZodType<T>, text: string, values: readonly unknown[]) => {
    const [row] = await rows(text, values);
    return row === undefined ? undefined : schema.parse(row);
  };
  const many = async <T>(schema: z.ZodType<T>, text: string, values: readonly unknown[]) =>
    (await rows(text, values)).map((r) => schema.parse(r));
  const field = async <T>(schema: z.ZodType<T>, text: string, values: readonly unknown[]) =>
    schema.parse((await rows(text, values))[0]);
  const sql: SqlTx = {
    query: async (text, params = []) =>
      (await db.query(text, params)).rows as Record<string, unknown>[],
  };

  return {
    hold: (id, lock) => one(HoldRecord, lock === true ? HOLD_LOCK_SQL : HOLD_SQL, [id]),
    holdsFor: (refType, refId, lock) =>
      many(HoldRecord, lock === true ? HOLDS_FOR_LOCK_SQL : HOLDS_FOR_SQL, [refType, refId]),
    holdByPaymentIntent: (pi) => one(HoldRecord, HOLD_BY_PI_SQL, [pi]),
    openHoldCount: async (userId) =>
      (await field(z.object({ n: Int }), OPEN_HOLDS_SQL, [userId])).n,
    lapsingHolds: (after, until, lifeMs, limit) =>
      many(HoldRecord, HOLDS_LAPSING_SQL, [
        after.toISOString(),
        until.toISOString(),
        lifeMs,
        limit,
      ]),
    async insertHold(h) {
      // A unique violation keeps its SQLSTATE: the caller turns a second live hold into LIMIT_EXCEEDED.
      await rows(HOLD_INSERT_SQL, [
        h.id,
        h.userId,
        h.refType,
        h.refId,
        h.part,
        h.kind,
        h.heldCents,
        h.amountCents,
        h.pointsUsed,
        h.savedCardId ?? null,
        h.stripePaymentIntentId ?? null,
        h.status,
        h.createdAt.toISOString(),
        iso(h.captureBefore),
      ]);
    },
    async saveHold(h) {
      await rows(HOLD_SAVE_SQL, [
        h.id,
        h.amountCents,
        h.status,
        h.vendorId ?? null,
        h.capturedCents,
        h.refundedCents,
        h.pointsReturned,
        h.pointsEarned,
        h.pointsClawedBack,
        h.itemsSubtotalCents,
        h.vendorTaxCents,
        h.commissionCents,
        h.stripePaymentIntentId ?? null,
        iso(h.capturedAt),
      ]);
    },

    linkFor: (refType, refId, part) => one(LinkRecord, LINK_FOR_SQL, [refType, refId, part]),
    linkBySession: (sessionId) => one(LinkRecord, LINK_BY_SESSION_SQL, [sessionId]),
    linkByPaymentIntent: (pi) => one(LinkRecord, LINK_BY_INTENT_SQL, [pi]),
    countLinkFailure: async (id) =>
      (await one(z.object({ failed_attempts: Int }), LINK_FAILURE_SQL, [id]))?.failed_attempts,
    liveIntentLinks: (userId, now, madeBy) =>
      many(LinkRecord, LINKS_LIVE_FOR_USER_SQL, [userId, now.toISOString(), madeBy.toISOString()]),
    closeLink: async (id, status) => (await rows(LINK_CLOSE_SQL, [id, status])).length === 1,
    expiredIntentLinks: (before, from, limit) =>
      many(LinkRecord, LINKS_EXPIRED_SQL, [before.toISOString(), from, limit]),
    async insertLink(l) {
      await rows(LINK_INSERT_SQL, [
        l.id,
        l.holdId,
        l.userId,
        l.refType,
        l.refId,
        l.part,
        l.amountCents,
        l.sessionId ?? null,
        l.url ?? null,
        l.status,
        l.expiresAt.toISOString(),
        l.createdAt.toISOString(),
        l.paymentIntentId ?? null,
        l.holdKind,
        l.summaryHash ?? null,
      ]);
    },
    async saveLinkStatus(id, status) {
      await rows(LINK_STATUS_SQL, [id, status]);
    },

    customer: async (userId) =>
      (await one(z.object({ stripe_customer_id: z.string() }), CUSTOMER_SQL, [userId]))
        ?.stripe_customer_id,
    userByCustomer: async (customerId) =>
      (await one(z.object({ user_id: z.string() }), USER_BY_CUSTOMER_SQL, [customerId]))?.user_id,
    async insertCustomer(userId, customerId) {
      await rows(CUSTOMER_INSERT_SQL, [userId, customerId]);
    },
    cards: (userId) => many(CardRecord, CARDS_SQL, [userId]),
    async insertCard(c) {
      await rows(CARD_INSERT_SQL, [
        c.id,
        c.userId,
        c.paymentMethodId,
        c.brand,
        c.last4,
        c.expMonth,
        c.expYear,
        c.isDefault,
        c.createdAt.toISOString(),
      ]);
    },
    async deleteCard(id) {
      await rows(CARD_DELETE_SQL, [id]);
    },
    async setDefaultCard(userId, cardId) {
      await rows(CARD_DEFAULT_CLEAR_SQL, [userId, cardId]);
      await rows(CARD_DEFAULT_SET_SQL, [userId, cardId]);
    },
    async eraseVault(userId) {
      await rows(VAULT_ERASE_CARDS_SQL, [userId]);
      await rows(VAULT_ERASE_CUSTOMER_SQL, [userId]);
    },

    refundsFor: (refType, refId) => many(RefundRecord, REFUNDS_FOR_SQL, [refType, refId]),
    photoRefundsSince: async (userId, since) =>
      field(z.object({ count: Int, cents: Int }), PHOTO_REFUNDS_SQL, [userId, since.toISOString()]),
    async insertRefund(r) {
      await rows(REFUND_INSERT_SQL, [
        r.id,
        r.holdId,
        r.userId,
        r.refType,
        r.refId,
        r.itemId ?? null,
        r.reasonKind,
        r.amountCents,
        r.pointsReturned,
        r.createdAt.toISOString(),
        r.part ?? null,
      ]);
    },

    async post(p) {
      const inserted = await rows(POST_TX_SQL, [
        p.id,
        p.kind,
        p.refType ?? null,
        p.refId ?? null,
        p.entryKey,
        p.createdAt.toISOString(),
      ]);
      if (inserted.length === 0) return false;
      await rows(POST_LINES_SQL, [
        p.id,
        JSON.stringify(p.lines.map((l) => ({ account: l.account, amount_cents: l.amountCents }))),
      ]);
      return true;
    },
    linesOf: (entryKey) => many(LineRecord, LINES_OF_SQL, [entryKey]),
    ledger: (filter, after, limit) =>
      many(LedgerRecord, LEDGER_SQL, [
        filter.account ?? null,
        filter.refType ?? null,
        filter.refId ?? null,
        iso(filter.from),
        iso(filter.to),
        filter.userId ?? null,
        after === undefined ? null : /^[0-9]{1,18}$/.test(after) ? after : LAST_ENTRY,
        limit,
      ]),
    balance: async (account, at) =>
      (await field(z.object({ balance: Int }), BALANCE_SQL, [account, iso(at)])).balance,
    vendorRefundCents: async (vendorId, from, to) =>
      (
        await field(z.object({ refunds: Int }), VENDOR_REFUNDS_SQL, [
          `vendor_payable:${vendorId}`,
          from.toISOString(),
          to.toISOString(),
        ])
      ).refunds,
    vendorsWithPayable: async (after, limit) =>
      (
        await many(z.object({ vendor_id: z.string() }), VENDORS_WITH_PAYABLE_SQL, [
          `vendor_payable:${after}`,
          limit,
        ])
      ).map((r) => r.vendor_id),
    vendorPayableDue: async (vendorId, cutoff) =>
      (
        await field(z.object({ due: Int }), VENDOR_DUE_SQL, [
          `vendor_payable:${vendorId}`,
          cutoff.toISOString(),
        ])
      ).due,

    async insertPoints(e) {
      const inserted = await rows(POINTS_INSERT_SQL, [
        e.id,
        e.userId,
        e.kind,
        e.points,
        e.refType ?? null,
        e.refId ?? null,
        e.entryKey,
        e.availableAt.toISOString(),
        e.createdAt.toISOString(),
      ]);
      return inserted.length === 1;
    },
    pointsBalance: (userId, now) =>
      field(z.object({ available: Int, arriving: Int }), POINTS_BALANCE_SQL, [
        userId,
        now.toISOString(),
      ]),
    pointsArriving: async (userId, now) =>
      (
        await many(z.object({ points: Int, available_at: z.date() }), POINTS_ARRIVING_SQL, [
          userId,
          now.toISOString(),
        ])
      ).map((r) => ({ points: r.points, arrivesAt: r.available_at })),
    progress: (userId, lock) =>
      one(ProgressRecord, lock === true ? PROGRESS_LOCK_SQL : PROGRESS_SQL, [userId]),
    async saveProgress(p) {
      await rows(PROGRESS_SAVE_SQL, [
        p.userId,
        p.carryCents,
        p.completedOrders,
        iso(p.lastCompletedAt),
      ]);
    },
    inactiveWithPoints: async (before, limit) =>
      (
        await many(z.object({ user_id: z.string() }), INACTIVE_WITH_POINTS_SQL, [
          before.toISOString(),
          limit,
        ])
      ).map((r) => r.user_id),

    chargeback: (id) => one(ChargebackRecord, CHARGEBACK_SQL, [id]),
    chargebackByDispute: (id) => one(ChargebackRecord, CHARGEBACK_BY_DISPUTE_SQL, [id]),
    async insertChargeback(c) {
      await rows(CHARGEBACK_INSERT_SQL, [
        c.id,
        c.disputeId,
        c.holdId,
        c.userId,
        c.refType,
        c.refId,
        c.vendorId ?? null,
        c.amountCents,
        c.status,
        c.evidenceDueAt.toISOString(),
        c.openedAt.toISOString(),
      ]);
    },
    async saveChargebackStatus(id, status, closedAt) {
      await rows(CHARGEBACK_STATUS_SQL, [id, status, iso(closedAt)]);
    },
    openChargebackCents: async (vendorId) =>
      (await field(z.object({ cents: Int }), OPEN_CHARGEBACKS_SQL, [vendorId])).cents,

    connectAccount: async (vendorId) =>
      (await one(z.object({ stripe_account_id: z.string() }), CONNECT_SQL, [vendorId]))
        ?.stripe_account_id,
    vendorByConnectAccount: async (accountId) =>
      (await one(z.object({ vendor_id: z.string() }), CONNECT_VENDOR_SQL, [accountId]))?.vendor_id,
    async insertConnectAccount(vendorId, accountId) {
      await rows(CONNECT_INSERT_SQL, [vendorId, accountId]);
    },
    payouts: (vendorId, filter, after, limit) =>
      many(PayoutRecord, PAYOUTS_SQL, [
        vendorId,
        filter.statuses ?? null,
        filter.from ?? null,
        filter.to ?? null,
        after ?? null,
        limit,
      ]),
    payoutFor: (vendorId, from, to) => one(PayoutRecord, PAYOUT_FOR_SQL, [vendorId, from, to]),
    async insertPayout(p) {
      await rows(PAYOUT_INSERT_SQL, [
        p.id,
        p.vendorId,
        p.periodFrom,
        p.periodTo,
        p.amountCents,
        p.status,
        p.createdAt.toISOString(),
        iso(p.claimedAt),
      ]);
    },
    async savePayout(p) {
      await rows(PAYOUT_SAVE_SQL, [
        p.id,
        p.status,
        p.transferId ?? null,
        iso(p.sentAt),
        p.amountCents,
        iso(p.claimedAt),
      ]);
    },
    vendorSales: (vendorId, from, to) =>
      many(HoldRecord, VENDOR_SALES_SQL, [vendorId, from.toISOString(), to.toISOString()]),

    async lockKey(method, key) {
      await rows(KEY_LOCK_SQL, [`wallet:${method}:${key}`]);
    },
    keyed: (method, key) =>
      one(
        z
          .object({ request_hash: z.string(), response: z.unknown() })
          .transform((r) => ({ requestHash: r.request_hash, response: r.response })),
        KEYED_SQL,
        [method, key],
      ),
    async putKeyed(method, key, row) {
      const inserted = await rows(KEYED_INSERT_SQL, [
        method,
        key,
        row.requestHash,
        JSON.stringify(row.response),
      ]);
      if (inserted.length !== 1) throw refuse("IDEMPOTENCY_KEY_REUSED");
    },

    writeEvent: (envelope) => outbox.insert(sql, envelope),
    recordStripeEvent: async (eventId, type) =>
      (await rows(STRIPE_EVENT_SQL, [eventId, type])).length === 1,
    recordEvent: (eventId) => processed.recordOnce(sql, eventId),
  };
}

export function postgresStore(connect: Connect): Store {
  return {
    tx: (actor, work, access = "read") =>
      withActor(connect, actor, (db) => work(postgresTx(db)), access),
  };
}

/** The sdk's database interface (the outbox publisher), as system, one transaction per call. */
export function postgresDb(connect: Connect): SqlDb {
  return {
    transaction: (fn) =>
      withActor(
        connect,
        { kind: "system" },
        (db) =>
          fn({
            query: async (text, params = []) =>
              (await db.query(text, params)).rows as Record<string, unknown>[],
          }),
        "write",
      ),
  };
}
