-- order-booking-service, trades bookings (D-138 item 2; docs/ALGORITHMS.md §3–5, §12, §22;
-- services/order-booking-service/CLAUDE.md). One row per trade booking, from draft to completion.
-- The summary's amounts in integer cents that must add up (§3): the call-out fee is the booking's
-- "items" (held at booking, §6), with its tax, the service fee and the fees' tax; the payment plan
-- is a saved card or a link, never both (D-089 item 4). The service and vendor names are snapshots
-- for the summary; `address` (the drop-in address snapshot), `notes` and `photo_keys` are the
-- customer's and are erased after the dispute and chargeback windows (§22) once `erase_after` has
-- passed. A booking's history goes to `status_events` with ref_type 'booking' (0029).
-- RLS as `orders.orders` (docs/RLS_POLICIES.md, "orders tables"): the two-party template, forced,
-- one policy per command, no DELETE (cancelled, never deleted).
set local role svc_orders_owner;

create table orders.bookings (
  id uuid primary key,
  ref text not null unique check (ref ~ '^B[0-9]{4,6}$'),
  user_id uuid not null,
  vendor_id uuid not null,
  vendor_name text not null check (char_length(vendor_name) between 1 and 120),
  service_id uuid not null,
  service_name text not null check (char_length(service_name) between 1 and 120),
  quote_id uuid,
  slot_start timestamptz not null,
  slot_end timestamptz not null,
  emergency boolean not null,
  address_id uuid not null,
  address jsonb check (address is null or jsonb_typeof(address) = 'object'),
  notes text check (char_length(notes) between 1 and 500),
  -- Each key's length is the contract's (text(300)), checked by the service, as catalogue's.
  photo_keys text[] not null default '{}' check (cardinality(photo_keys) <= 10),
  status text not null check (status in ('DRAFT', 'SUMMARY_SHOWN', 'AWAITING_PAYMENT', 'BOOKED',
    'ON_THE_WAY', 'STARTED', 'FINAL_QUOTE_PENDING', 'FINAL_APPROVED', 'DONE', 'COMPLETED',
    'EXPIRED', 'FAILED', 'CANCELLED', 'CANCELLED_LATE', 'VENDOR_CANCELLED', 'NO_SHOW')),
  -- The call-out fee charged: the emergency one for an emergency booking when the trade set one.
  callout_fee_cents integer not null check (callout_fee_cents >= 0),
  items_tax_cents integer not null check (items_tax_cents >= 0),
  fees_tax_cents integer not null check (fees_tax_cents >= 0),
  tax_cents integer not null check (tax_cents >= 0),
  service_fee_cents integer not null check (service_fee_cents >= 0),
  total_cents integer not null check (total_cents >= 0),
  commission_bps integer not null check (commission_bps between 0 and 10000),
  province text not null check (province in ('AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU',
    'ON', 'PE', 'QC', 'SK', 'YT')),
  summary_hash text not null check (summary_hash ~ '^[0-9a-f]{64}$'),
  summary_shown_at timestamptz not null,
  payment_plan jsonb not null check (jsonb_typeof(payment_plan) = 'object'
    and jsonb_typeof(payment_plan -> 'walletCents') = 'number'
    and jsonb_typeof(payment_plan -> 'linkCents') = 'number'
    and (payment_plan ->> 'walletCents')::bigint >= 0
    and (payment_plan ->> 'linkCents')::bigint >= 0
    and ((payment_plan ->> 'walletCents')::bigint = 0 or (payment_plan ->> 'linkCents')::bigint = 0)),
  payment_expires_at timestamptz,
  hold_id uuid,
  -- The final quote (§3: a new summary + YES, + PIN if more than approved).
  final_amount_cents integer check (final_amount_cents >= 0),
  final_summary_hash text check (final_summary_hash ~ '^[0-9a-f]{64}$'),
  settlements jsonb not null default '[]' check (jsonb_typeof(settlements) = 'array'),
  -- A wallet step not taken yet (as orders, 0029): the sweep's index covers these rows.
  settlements_pending boolean generated always as
    (jsonb_path_exists(settlements, '$[*] ? (!exists(@.done ? (@ == true)))')) stored,
  erase_after timestamptz,
  idempotency_key text not null unique check (char_length(idempotency_key) between 1 and 200),
  correlation_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint bookings_slot check (slot_end > slot_start),
  constraint bookings_tax check (tax_cents = items_tax_cents + fees_tax_cents),
  constraint bookings_total check (total_cents = callout_fee_cents + tax_cents + service_fee_cents),
  constraint bookings_final check ((final_amount_cents is null) = (final_summary_hash is null))
);
create index bookings_user on orders.bookings (user_id, created_at desc);
create index bookings_vendor on orders.bookings (vendor_id, status, id desc);
-- The minute sweep: open bookings and bookings with a wallet step still to take.
create index bookings_sweep on orders.bookings (id) where status in ('DRAFT', 'SUMMARY_SHOWN',
  'AWAITING_PAYMENT', 'BOOKED', 'ON_THE_WAY', 'STARTED', 'FINAL_QUOTE_PENDING', 'FINAL_APPROVED',
  'DONE') or settlements_pending;
create index bookings_erase on orders.bookings (erase_after)
  where erase_after is not null and (address is not null or notes is not null
    or cardinality(photo_keys) > 0);
alter table orders.bookings enable row level security;
alter table orders.bookings force row level security;

revoke delete on orders.bookings from svc_orders_app;

create policy bookings_select on orders.bookings for select to svc_orders_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed'))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('support', 'ops', 'finance', 'owner'));
create policy bookings_insert on orders.bookings for insert to svc_orders_app with check (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
create policy bookings_update on orders.bookings for update to svc_orders_app
  using (
    ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
    or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
        and (select ctx.vendor_status()) = 'approved')
    or (select ctx.actor_kind()) = 'system'
    or (select ctx.staff_role()) in ('support', 'ops', 'owner'))
  with check (
    ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
    or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
        and (select ctx.vendor_status()) = 'approved')
    or (select ctx.actor_kind()) = 'system'
    or (select ctx.staff_role()) in ('support', 'ops', 'owner'));

-- A booking's history follows the booking's visibility, as an order's follows the order's (0029).
alter policy status_events_select on orders.status_events using (
  (ref_type = 'order' and exists (select 1 from orders.orders o where o.id = ref_id))
  or (ref_type = 'booking' and exists (select 1 from orders.bookings b where b.id = ref_id)));
alter policy status_events_insert on orders.status_events
  with check ((select ctx.actor_kind()) = 'system'
    or (ref_type = 'order' and exists (select 1 from orders.orders o where o.id = ref_id
      and (((select ctx.actor_kind()) = 'user' and actor_kind = 'user'
            and o.user_id = (select ctx.user_id()))
        or ((select ctx.actor_kind()) = 'vendor' and actor_kind = 'vendor'
            and o.vendor_id = (select ctx.vendor_id())
            and (select ctx.vendor_status()) = 'approved'))))
    or (ref_type = 'booking' and exists (select 1 from orders.bookings b where b.id = ref_id
      and (((select ctx.actor_kind()) = 'user' and actor_kind = 'user'
            and b.user_id = (select ctx.user_id()))
        or ((select ctx.actor_kind()) = 'vendor' and actor_kind = 'vendor'
            and b.vendor_id = (select ctx.vendor_id())
            and (select ctx.vendor_status()) = 'approved')))));

reset role;
