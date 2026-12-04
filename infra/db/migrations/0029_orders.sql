-- order-booking-service, step 13 (docs/BUILD_PLAN.md; services/order-booking-service/CLAUDE.md;
-- docs/ALGORITHMS.md §3–5, §12, §16, §17, §19). The schema `orders` and its runtime role exist
-- since 0002; outbox and processed_events since 0004.
--   orders        one row per product order, from draft to completion. Amounts in integer cents
--                 that must add up (§3); the payment plan is never split (D-089 item 4); the pickup
--                 code only as its SHA-256 (§16), and only while the order waits at the counter.
--                 `settlements` are the wallet steps decided in the change's own transaction and
--                 taken after it (each with its idempotency key); `over_cap` the open over-cap
--                 question (D-022, D-037). `dropoff` and `pickup_address` are the snapshots the
--                 courier needs, erased after the dispute and chargeback windows (§22) once
--                 `erase_after` (set by user.closed) has passed.
--   order_items   the lines as priced (name and price snapshots), each with its own rounded tax;
--                 a line a draft drops is marked `removed`, never deleted.
--   status_events append-only history: from, to, who (kind, staff id) and through which door
--                 (§17: `via`), so a late or second actor is told who got there first.
--   idempotency   the answer to each keyed write, so a retry answers the same (rule 9); deleted
--                 after 30 days by the retention sweep (§22: it can hold a PIN or pay link).
-- Trades bookings come with the booking slice (CLAUDE.md, "Built (step 13)", open items).
-- RLS (docs/RLS_POLICIES.md, "Two-party table" and the orders rows): forced everywhere, one policy
-- per command, no DELETE on orders (cancelled, never deleted). Created as svc_orders_owner, so
-- svc_orders_app gets only the default privileges (0002), narrowed below.
set local role svc_orders_owner;

create table orders.orders (
  id uuid primary key,
  ref text not null unique check (ref ~ '^[DP][0-9]{4,6}$'),
  user_id uuid not null,
  vendor_id uuid not null,
  vendor_name text not null check (char_length(vendor_name) between 1 and 120),
  location_id uuid not null,
  fulfilment text not null check (fulfilment in ('delivery', 'pickup')),
  status text not null check (status in ('DRAFT', 'SUMMARY_SHOWN', 'AWAITING_PAYMENT',
    'CONFIRMED', 'ACCEPTED', 'PREPARING', 'READY', 'COURIER_ASSIGNED', 'PICKED_UP', 'DELIVERED',
    'READY_FOR_PICKUP', 'COLLECTED', 'COMPLETED', 'EXPIRED', 'FAILED', 'DECLINED',
    'AUTO_CANCELLED', 'CANCELLED', 'DELIVERY_FAILED', 'UNCLAIMED')),
  items_subtotal_cents integer not null check (items_subtotal_cents >= 0),
  items_tax_cents integer not null check (items_tax_cents >= 0),
  fees_tax_cents integer not null check (fees_tax_cents >= 0),
  tax_cents integer not null check (tax_cents >= 0),
  delivery_fee_cents integer not null check (delivery_fee_cents >= 0),
  delivery_fee_tax_cents integer not null check (delivery_fee_tax_cents between 0 and fees_tax_cents),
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
    -- D-089 item 4: a saved card or a payment link, never both.
    and ((payment_plan ->> 'walletCents')::bigint = 0 or (payment_plan ->> 'linkCents')::bigint = 0)),
  address_id uuid,
  dropoff jsonb check (dropoff is null or jsonb_typeof(dropoff) = 'object'),
  pickup_address jsonb check (pickup_address is null or jsonb_typeof(pickup_address) = 'object'),
  quote_id uuid,
  quote_fee_cents integer check (quote_fee_cents >= 0),
  quote_expires_at timestamptz,
  eta_at timestamptz,
  payment_expires_at timestamptz,
  hold_id uuid,
  paid_by_link boolean not null default false,
  accept_deadline timestamptz,
  ready_at timestamptz,
  delivery_id uuid unique,
  delivery_booked_fee_cents integer check (delivery_booked_fee_cents >= 0),
  delivery_provider text check (delivery_provider ~ '^[a-z_]{1,40}$'),
  tracking_url text check (tracking_url ~ '^https://' and char_length(tracking_url) <= 2048),
  courier_pending boolean not null default false,
  -- The quote a booking was asked for: a retry books it again under the same key (rule 9).
  booking_quote_id uuid,
  over_cap jsonb check (over_cap is null or jsonb_typeof(over_cap) = 'object'),
  pickup_code_hash text check (pickup_code_hash ~ '^[0-9a-f]{64}$'),
  pickup_code_tries integer not null default 0 check (pickup_code_tries between 0 and 100),
  settlements jsonb not null default '[]' check (jsonb_typeof(settlements) = 'array'),
  -- A wallet step not taken yet (one without `done: true`): the sweep's index covers these rows.
  settlements_pending boolean generated always as
    (jsonb_path_exists(settlements, '$[*] ? (!exists(@.done ? (@ == true)))')) stored,
  -- Set by user.closed: the snapshots are erased once it has passed and the order is closed (§22).
  erase_after timestamptz,
  idempotency_key text not null unique check (char_length(idempotency_key) between 1 and 200),
  correlation_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint orders_tax check (tax_cents = items_tax_cents + fees_tax_cents),
  constraint orders_total check (total_cents = items_subtotal_cents + tax_cents
    + delivery_fee_cents + service_fee_cents),
  -- Pickup has no delivery fee; the over-cap pickup choice refunds it (§19).
  constraint orders_pickup_fee check (fulfilment = 'delivery' or delivery_fee_cents = 0),
  -- The code's hash exists only while the order waits at the counter (single use, §16).
  constraint orders_pickup_code check (pickup_code_hash is null or status = 'READY_FOR_PICKUP')
  -- hold_id is the card hold, or a link payment's hold in user_hold (hold.created, §6): both are
  -- captured at fulfilment, so a link-paid order has one too.
);
create index orders_user on orders.orders (user_id, created_at desc);
create index orders_vendor on orders.orders (vendor_id, location_id, status, id desc);
-- The minute sweep (OPEN_ORDERS_SQL): open orders and orders with a wallet step still to take.
create index orders_sweep on orders.orders (id) where status in ('DRAFT', 'SUMMARY_SHOWN',
  'AWAITING_PAYMENT', 'CONFIRMED', 'ACCEPTED', 'PREPARING', 'READY', 'COURIER_ASSIGNED',
  'PICKED_UP', 'READY_FOR_PICKUP') or settlements_pending;
create index orders_erase on orders.orders (erase_after)
  where erase_after is not null and dropoff is not null;
alter table orders.orders enable row level security;
alter table orders.orders force row level security;

create table orders.order_items (
  -- Deferred: a save may move a kept line to another position within one statement.
  id uuid primary key deferrable initially deferred,
  order_id uuid not null references orders.orders (id),
  product_id uuid not null,
  name_snapshot text not null check (char_length(name_snapshot) between 1 and 120),
  qty integer not null check (qty between 1 and 99),
  unit_price_cents integer not null check (unit_price_cents >= 0),
  tax_category text not null check (tax_category ~ '^[a-z][a-z0-9_]{1,39}$'),
  tax_cents integer not null check (tax_cents >= 0),
  -- `removed`: a line taken out of a draft by updateDraft (lines are never deleted; the store
  -- reuses positions and marks the ones past the new list removed, unseen by every read).
  status text not null default 'ok' check (status in ('ok', 'substituted', 'refunded', 'removed')),
  proposed_substitute_id uuid,
  position smallint not null check (position between 0 and 49),
  unique (order_id, position)
);
alter table orders.order_items enable row level security;
alter table orders.order_items force row level security;

create table orders.status_events (
  id bigint generated always as identity primary key,
  ref_type text not null check (ref_type in ('order', 'booking')),
  ref_id uuid not null,
  from_status text,
  to_status text not null,
  actor_kind text not null check (actor_kind in ('user', 'vendor', 'staff', 'system')),
  staff_id uuid,
  via text check (via in ('portal', 'admin_portal', 'sms', 'rcs', 'whatsapp', 'voice', 'mcp',
    'system', 'link')),
  reason text check (char_length(reason) between 1 and 300),
  at timestamptz not null default now(),
  -- §17: a vendor action names the staff member and the door.
  constraint status_events_vendor check (actor_kind <> 'vendor' or (staff_id is not null and via is not null))
);
create index status_events_ref on orders.status_events (ref_type, ref_id, id);
alter table orders.status_events enable row level security;
alter table orders.status_events force row level security;

create table orders.idempotency (
  method text not null check (method ~ '^[a-zA-Z]{1,60}$'),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (method, idempotency_key)
);
alter table orders.idempotency enable row level security;
alter table orders.idempotency force row level security;

-- Rights beyond 0002's defaults: append-only history (rule 6), orders and their lines never
-- deleted, keyed answers never changed.
revoke update, delete on orders.status_events from svc_orders_app;
revoke delete on orders.orders, orders.order_items from svc_orders_app;
revoke update on orders.idempotency from svc_orders_app;

-- orders, order_items: the two-party template. Reads: own user, own vendor (approved; paused or
-- closed read only, D-047), system, support/ops/finance/owner. Inserts: own user (drafts),
-- system. Updates: own user, own approved vendor, system, support/ops/owner.
create policy orders_select on orders.orders for select to svc_orders_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed'))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('support', 'ops', 'finance', 'owner'));
create policy orders_insert on orders.orders for insert to svc_orders_app with check (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
create policy orders_update on orders.orders for update to svc_orders_app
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

-- The lines follow their order's visibility (the order's own policy applies inside the sub-select).
create policy order_items_select on orders.order_items for select to svc_orders_app using (
  exists (select 1 from orders.orders o where o.id = order_id));
create policy order_items_insert on orders.order_items for insert to svc_orders_app with check (
  exists (select 1 from orders.orders o where o.id = order_id
    and (((select ctx.actor_kind()) = 'user' and o.user_id = (select ctx.user_id()))
      or (select ctx.actor_kind()) = 'system')));
create policy order_items_update on orders.order_items for update to svc_orders_app
  using (exists (select 1 from orders.orders o where o.id = order_id
    and (((select ctx.actor_kind()) = 'user' and o.user_id = (select ctx.user_id()))
      or ((select ctx.actor_kind()) = 'vendor' and o.vendor_id = (select ctx.vendor_id())
          and (select ctx.vendor_status()) = 'approved')
      or (select ctx.actor_kind()) = 'system'
      or (select ctx.staff_role()) in ('support', 'ops', 'owner'))))
  with check (exists (select 1 from orders.orders o where o.id = order_id
    and (((select ctx.actor_kind()) = 'user' and o.user_id = (select ctx.user_id()))
      or ((select ctx.actor_kind()) = 'vendor' and o.vendor_id = (select ctx.vendor_id())
          and (select ctx.vendor_status()) = 'approved')
      or (select ctx.actor_kind()) = 'system'
      or (select ctx.staff_role()) in ('support', 'ops', 'owner'))));

-- status_events (table summary: SELECT as orders; INSERT system or the actor of the change).
create policy status_events_select on orders.status_events for select to svc_orders_app using (
  ref_type = 'order' and exists (select 1 from orders.orders o where o.id = ref_id));
create policy status_events_insert on orders.status_events for insert to svc_orders_app
  with check ((select ctx.actor_kind()) = 'system'
    or (ref_type = 'order' and exists (select 1 from orders.orders o where o.id = ref_id
      and (((select ctx.actor_kind()) = 'user' and actor_kind = 'user'
            and o.user_id = (select ctx.user_id()))
        or ((select ctx.actor_kind()) = 'vendor' and actor_kind = 'vendor'
            and o.vendor_id = (select ctx.vendor_id())
            and (select ctx.vendor_status()) = 'approved')))));

-- idempotency: the service's own bookkeeping, system only.
create policy idempotency_select on orders.idempotency for select to svc_orders_app
  using ((select ctx.actor_kind()) = 'system');
create policy idempotency_insert on orders.idempotency for insert to svc_orders_app
  with check ((select ctx.actor_kind()) = 'system');
create policy idempotency_delete on orders.idempotency for delete to svc_orders_app
  using ((select ctx.actor_kind()) = 'system');

reset role;
