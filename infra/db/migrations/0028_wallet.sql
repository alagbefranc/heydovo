-- wallet-payments-service, step 12 (docs/BUILD_PLAN.md; services/wallet-payments-service/CLAUDE.md;
-- docs/ALGORITHMS.md §3, §6, §12, §13, §20, §21, §22; D-022, D-026, D-038, D-089, D-091). The schema
-- `wallet` and its roles exist since 0002; the outbox and processed_events since 0004.
--   ledger_transactions  one row per posting, unique by entry_key (per ref, kind and part, §6),
--                        so a retry can never post twice.
--   ledger_entries       its lines: + debit, - credit, integer cents. Every transaction sums to 0
--                        with at least two lines (a deferred constraint trigger, checked at commit);
--                        append-only (a trigger refuses UPDATE and DELETE, and the rights are gone).
--   holds                a PIN-approved card hold (D-089) or a payment by link, per ref and part
--                        (D-022), and what the charge, refunds and points did to it. One live hold
--                        per ref and part.
--   payment_links        Stripe Checkout Sessions (pay by link, D-076), each naming the hold it
--                        becomes.
--   customers            the Stripe Customer of a customer (the Vault, D-089).
--   saved_cards          Stripe's payment method references, brand, last 4, expiry, default; never
--                        a card number (D-091 item 7). One default per customer.
--   refunds              every refund, unique per ref, reason and item (§20).
--   points_entries       the Dovo Points ledger (§6), signed, append-only; the balance is its sum.
--   points_progress      per customer: the cents carried toward the next point, completed orders,
--                        the last completed order (expiry after 12 months).
--   chargebacks          a dispute's case and its state (§21).
--   connect_accounts     a vendor's Stripe recipient account (Accounts v2).
--   payouts              one per vendor and period (§13).
--   stripe_events        Stripe event ids handled, so a redelivery does nothing twice.
--   idempotency          the answer to each keyed write, so a retry answers the same (rule 9).
-- RLS (docs/RLS_POLICIES.md, "wallet tables"): forced everywhere, one policy per command, for
-- svc_wallet_app. The service works as `system`; a vendor (owner or manager of an approved, paused
-- or closed vendor, D-047) reads only its own figures. No customer, staff or other service reads
-- here (staff go through admin-service's RPC). Created as svc_wallet_owner, so svc_wallet_app gets
-- only the default privileges (0002), narrowed below.
set local role svc_wallet_owner;

create table wallet.ledger_transactions (
  id uuid primary key,
  kind text not null check (kind ~ '^[a-z_]{1,40}$'),
  ref_type text check (ref_type in ('order', 'booking')),
  ref_id uuid,
  entry_key text not null unique check (char_length(entry_key) between 1 and 200),
  created_at timestamptz not null default now(),
  constraint ledger_transactions_ref check ((ref_type is null) = (ref_id is null))
);
create index ledger_transactions_ref on wallet.ledger_transactions (ref_type, ref_id);
alter table wallet.ledger_transactions enable row level security;
alter table wallet.ledger_transactions force row level security;

create table wallet.ledger_entries (
  id bigint generated always as identity primary key,
  transaction_id uuid not null references wallet.ledger_transactions (id),
  -- Account codes (src/ledger.ts accountPattern): a fixed account, or one keyed by its owner.
  account text not null check (account ~ '^(stripe_clearing|platform_fee_revenue|platform_commission_revenue|tax_payable|delivery_subsidy_expense|refund_expense|chargeback_reserve|chargeback_loss|points_discount_expense|vendor_payable:[0-9a-f-]{36}|user_hold:[0-9a-f-]{36}|delivery_payable:[a-z0-9_]{1,40})$'),
  amount_cents bigint not null check (amount_cents <> 0)
);
create index ledger_entries_transaction on wallet.ledger_entries (transaction_id);
create index ledger_entries_account on wallet.ledger_entries (account, id);
alter table wallet.ledger_entries enable row level security;
alter table wallet.ledger_entries force row level security;

-- Every transaction balances (§3): checked once per transaction at commit, after all its lines.
create function wallet.check_balanced() returns trigger language plpgsql
set search_path = pg_catalog, pg_temp as $$
declare
  lines bigint;
  total numeric;
begin
  select count(*), coalesce(sum(amount_cents), 0) into lines, total
    from wallet.ledger_entries where transaction_id = new.transaction_id;
  if lines < 2 or total <> 0 then
    raise exception 'ledger transaction % does not balance', new.transaction_id
      using errcode = '23514';
  end if;
  return null;
end
$$;
create constraint trigger ledger_entries_balanced after insert on wallet.ledger_entries
  deferrable initially deferred for each row execute function wallet.check_balanced();

-- Ledger rows and points entries are never changed or removed (CLAUDE.md "Must never").
create function wallet.append_only() returns trigger language plpgsql
set search_path = pg_catalog, pg_temp as $$
begin
  raise exception '%.% is append-only', tg_table_schema, tg_table_name using errcode = '42501';
end
$$;
create trigger ledger_transactions_append_only before update or delete on wallet.ledger_transactions
  for each row execute function wallet.append_only();
create trigger ledger_entries_append_only before update or delete on wallet.ledger_entries
  for each row execute function wallet.append_only();

create table wallet.holds (
  id uuid primary key,
  user_id uuid not null,
  ref_type text not null check (ref_type in ('order', 'booking')),
  ref_id uuid not null,
  part text not null check (part in ('order', 'delivery_extra')),
  kind text not null check (kind in ('card', 'link')),
  held_cents integer not null check (held_cents > 0),
  amount_cents integer not null check (amount_cents between 0 and held_cents),
  points_used integer not null default 0 check (points_used between 0 and 3),
  saved_card_id uuid,
  stripe_payment_intent_id text check (stripe_payment_intent_id ~ '^pi_[A-Za-z0-9_]{6,250}$'),
  status text not null check (status in ('held', 'captured', 'released')),
  vendor_id uuid,
  captured_cents integer not null default 0 check (captured_cents between 0 and held_cents),
  refunded_cents integer not null default 0 check (refunded_cents between 0 and captured_cents),
  points_returned integer not null default 0 check (points_returned between 0 and points_used),
  points_earned integer not null default 0 check (points_earned >= 0),
  points_clawed_back integer not null default 0 check (points_clawed_back between 0 and points_earned),
  items_subtotal_cents integer not null default 0 check (items_subtotal_cents >= 0),
  vendor_tax_cents integer not null default 0 check (vendor_tax_cents >= 0),
  commission_cents integer not null default 0 check (commission_cents >= 0),
  created_at timestamptz not null default now(),
  captured_at timestamptz,
  -- A card hold has its PaymentIntent and card; the charge names the vendor and its time.
  constraint holds_card check (kind = 'link' or (saved_card_id is not null and stripe_payment_intent_id is not null)),
  constraint holds_link_no_points check (kind = 'card' or points_used = 0),
  constraint holds_captured check ((status = 'captured') = (captured_at is not null)
    and (status <> 'captured' or vendor_id is not null))
);
-- One live hold per ref and part (D-022: the extra courier cost is its own part).
create unique index holds_one_live on wallet.holds (ref_type, ref_id, part) where status <> 'released';
create unique index holds_payment_intent on wallet.holds (stripe_payment_intent_id);
create index holds_user on wallet.holds (user_id) where status = 'held';
create index holds_vendor on wallet.holds (vendor_id, captured_at) where status = 'captured';
alter table wallet.holds enable row level security;
alter table wallet.holds force row level security;

create table wallet.payment_links (
  id uuid primary key,
  hold_id uuid not null unique,
  user_id uuid not null,
  ref_type text not null check (ref_type in ('order', 'booking')),
  ref_id uuid not null,
  part text not null check (part in ('order', 'delivery_extra')),
  amount_cents integer not null check (amount_cents > 0),
  session_id text not null unique check (session_id ~ '^cs_[A-Za-z0-9_]{6,250}$'),
  url text not null check (url ~ '^https://checkout\.stripe\.com/' and char_length(url) <= 2000),
  status text not null check (status in ('open', 'paid', 'expired')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index payment_links_ref on wallet.payment_links (ref_type, ref_id, part, created_at);
alter table wallet.payment_links enable row level security;
alter table wallet.payment_links force row level security;

create table wallet.customers (
  user_id uuid primary key,
  stripe_customer_id text not null unique check (stripe_customer_id ~ '^cus_[A-Za-z0-9_]{6,250}$'),
  created_at timestamptz not null default now()
);
alter table wallet.customers enable row level security;
alter table wallet.customers force row level security;

create table wallet.saved_cards (
  id uuid primary key,
  user_id uuid not null references wallet.customers (user_id) on delete cascade,
  payment_method_id text not null unique check (payment_method_id ~ '^pm_[A-Za-z0-9_]{6,250}$'),
  brand text not null check (brand ~ '^[a-z_]{1,30}$'),
  last4 text not null check (last4 ~ '^[0-9]{4}$'),
  exp_month integer not null check (exp_month between 1 and 12),
  exp_year integer not null check (exp_year between 2000 and 2100),
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index saved_cards_one_default on wallet.saved_cards (user_id) where is_default;
alter table wallet.saved_cards enable row level security;
alter table wallet.saved_cards force row level security;

create table wallet.refunds (
  id uuid primary key,
  hold_id uuid not null references wallet.holds (id),
  user_id uuid not null,
  ref_type text not null check (ref_type in ('order', 'booking')),
  ref_id uuid not null,
  item_id uuid,
  reason_kind text not null check (reason_kind in ('customer_cancelled', 'vendor_declined',
    'auto_cancelled', 'delivery_failed', 'substitution_refused', 'item_issue', 'over_cap_cancel',
    'over_cap_pickup', 'dispute_outcome', 'goodwill', 'other')),
  amount_cents integer not null check (amount_cents > 0),
  points_returned integer not null default 0 check (points_returned >= 0),
  created_at timestamptz not null default now()
);
-- Idempotent per ref, reason and item (§20). A person's goodwill (or other) refund can be given
-- more than once on the same ref: only its own idempotency key repeats it.
create unique index refunds_once on wallet.refunds
  (ref_type, ref_id, reason_kind, coalesce(item_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where reason_kind not in ('goodwill', 'other');
create index refunds_photo on wallet.refunds (user_id, created_at) where reason_kind = 'item_issue';
alter table wallet.refunds enable row level security;
alter table wallet.refunds force row level security;

create table wallet.points_entries (
  id uuid primary key,
  user_id uuid not null,
  kind text not null check (kind in ('earn', 'welcome', 'spend', 'return', 'clawback', 'expire', 'cancel')),
  points integer not null check (points <> 0 and points between -1000 and 1000),
  ref_type text check (ref_type in ('order', 'booking')),
  ref_id uuid,
  entry_key text not null unique check (char_length(entry_key) between 1 and 200),
  available_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint points_sign check ((kind in ('earn', 'welcome', 'return')) = (points > 0))
);
create index points_entries_user on wallet.points_entries (user_id, available_at);
alter table wallet.points_entries enable row level security;
alter table wallet.points_entries force row level security;
create trigger points_entries_append_only before update or delete on wallet.points_entries
  for each row execute function wallet.append_only();

create table wallet.points_progress (
  user_id uuid primary key,
  carry_cents integer not null default 0 check (carry_cents between 0 and 9999),
  completed_orders integer not null default 0 check (completed_orders >= 0),
  last_completed_at timestamptz
);
create index points_progress_last on wallet.points_progress (last_completed_at);
alter table wallet.points_progress enable row level security;
alter table wallet.points_progress force row level security;

create table wallet.chargebacks (
  id uuid primary key,
  dispute_id text not null unique check (dispute_id ~ '^d[pu]_[A-Za-z0-9_]{6,250}$'),
  hold_id uuid not null references wallet.holds (id),
  user_id uuid not null,
  ref_type text not null check (ref_type in ('order', 'booking')),
  ref_id uuid not null,
  vendor_id uuid,
  amount_cents integer not null check (amount_cents > 0),
  status text not null check (status in ('open', 'evidence_submitted', 'won', 'lost')),
  evidence_due_at timestamptz not null,
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  constraint chargebacks_closed check ((status in ('won', 'lost')) = (closed_at is not null))
);
create index chargebacks_vendor on wallet.chargebacks (vendor_id) where status in ('open', 'evidence_submitted');
alter table wallet.chargebacks enable row level security;
alter table wallet.chargebacks force row level security;

create table wallet.connect_accounts (
  vendor_id uuid primary key,
  stripe_account_id text not null unique check (stripe_account_id ~ '^acct_[A-Za-z0-9_]{6,250}$'),
  created_at timestamptz not null default now()
);
alter table wallet.connect_accounts enable row level security;
alter table wallet.connect_accounts force row level security;

create table wallet.payouts (
  id uuid primary key,
  vendor_id uuid not null,
  period_from date not null,
  period_to date not null check (period_to >= period_from),
  amount_cents integer not null check (amount_cents > 0),
  stripe_transfer_id text check (stripe_transfer_id ~ '^tr_[A-Za-z0-9_]{6,250}$'),
  status text not null check (status in ('pending', 'sent', 'failed')),
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  unique (vendor_id, period_from, period_to),
  constraint payouts_sent check ((status = 'sent') = (sent_at is not null and stripe_transfer_id is not null))
);
alter table wallet.payouts enable row level security;
alter table wallet.payouts force row level security;

create table wallet.stripe_events (
  event_id text primary key check (event_id ~ '^evt_[A-Za-z0-9_]{6,250}$'),
  type text not null check (char_length(type) between 1 and 100),
  processed_at timestamptz not null default now()
);
alter table wallet.stripe_events enable row level security;
alter table wallet.stripe_events force row level security;

create table wallet.idempotency (
  method text not null check (method ~ '^[a-zA-Z_:]{1,60}$'),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (method, idempotency_key)
);
alter table wallet.idempotency enable row level security;
alter table wallet.idempotency force row level security;

-- Rights beyond 0002's defaults (docs/RLS_POLICIES.md rule 6): the ledgers, refunds, Stripe events
-- and answers are append-only; money records are never deleted; only the Vault's rows are.
revoke update, delete on wallet.ledger_transactions, wallet.ledger_entries, wallet.points_entries,
  wallet.refunds, wallet.stripe_events, wallet.idempotency from svc_wallet_app;
revoke delete on wallet.holds, wallet.payment_links, wallet.points_progress, wallet.chargebacks,
  wallet.connect_accounts, wallet.payouts from svc_wallet_app;
revoke update on wallet.customers, wallet.connect_accounts from svc_wallet_app;

-- System: every command the table keeps. A vendor reads only the postings with a line on its own
-- payable (the dates behind its statement and earnings, D-028), never the others.
create policy ledger_transactions_select on wallet.ledger_transactions for select to svc_wallet_app using (
  (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'vendor'
      and (select ctx.vendor_role()) in ('owner', 'manager')
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed')
      and exists (select 1 from wallet.ledger_entries e
                  where e.transaction_id = ledger_transactions.id
                    and e.account = 'vendor_payable:' || (select ctx.vendor_id())::text)));
create policy ledger_transactions_insert on wallet.ledger_transactions for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');

-- A vendor reads its own payable (statements, earnings, D-028), nothing else of the ledger.
create policy ledger_entries_select on wallet.ledger_entries for select to svc_wallet_app using (
  (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'vendor'
      and (select ctx.vendor_role()) in ('owner', 'manager')
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed')
      and account = 'vendor_payable:' || (select ctx.vendor_id())::text));
create policy ledger_entries_insert on wallet.ledger_entries for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');

create policy holds_select on wallet.holds for select to svc_wallet_app using (
  (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'vendor'
      and (select ctx.vendor_role()) in ('owner', 'manager')
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed')
      and vendor_id = (select ctx.vendor_id())));
create policy holds_insert on wallet.holds for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');
create policy holds_update on wallet.holds for update to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

create policy payment_links_select on wallet.payment_links for select to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system');
create policy payment_links_insert on wallet.payment_links for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');
create policy payment_links_update on wallet.payment_links for update to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

create policy customers_select on wallet.customers for select to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system');
create policy customers_insert on wallet.customers for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');
create policy customers_delete on wallet.customers for delete to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system');

create policy saved_cards_select on wallet.saved_cards for select to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system');
create policy saved_cards_insert on wallet.saved_cards for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');
create policy saved_cards_update on wallet.saved_cards for update to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');
create policy saved_cards_delete on wallet.saved_cards for delete to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system');

-- A vendor sees the refunds on its own sales (the statement's refunds line).
create policy refunds_select on wallet.refunds for select to svc_wallet_app using (
  (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'vendor'
      and (select ctx.vendor_role()) in ('owner', 'manager')
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed')
      and exists (select 1 from wallet.holds h
                  where h.ref_type = refunds.ref_type and h.ref_id = refunds.ref_id
                    and h.vendor_id = (select ctx.vendor_id()))));
create policy refunds_insert on wallet.refunds for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');

create policy points_entries_select on wallet.points_entries for select to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system');
create policy points_entries_insert on wallet.points_entries for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');

create policy points_progress_select on wallet.points_progress for select to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system');
create policy points_progress_insert on wallet.points_progress for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');
create policy points_progress_update on wallet.points_progress for update to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

create policy chargebacks_select on wallet.chargebacks for select to svc_wallet_app using (
  (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'vendor'
      and (select ctx.vendor_role()) in ('owner', 'manager')
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed')
      and vendor_id = (select ctx.vendor_id())));
create policy chargebacks_insert on wallet.chargebacks for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');
create policy chargebacks_update on wallet.chargebacks for update to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

create policy connect_accounts_select on wallet.connect_accounts for select to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system');
create policy connect_accounts_insert on wallet.connect_accounts for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');

create policy payouts_select on wallet.payouts for select to svc_wallet_app using (
  (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'vendor'
      and (select ctx.vendor_role()) in ('owner', 'manager')
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed')
      and vendor_id = (select ctx.vendor_id())));
create policy payouts_insert on wallet.payouts for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');
create policy payouts_update on wallet.payouts for update to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

create policy stripe_events_select on wallet.stripe_events for select to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system');
create policy stripe_events_insert on wallet.stripe_events for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');

create policy idempotency_select on wallet.idempotency for select to svc_wallet_app
  using ((select ctx.actor_kind()) = 'system');
create policy idempotency_insert on wallet.idempotency for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');

-- The trigger functions run as the table owner's triggers; nobody calls them directly.
revoke all on function wallet.check_balanced(), wallet.append_only() from public;

reset role;
