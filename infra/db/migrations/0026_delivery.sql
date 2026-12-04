-- delivery-service, step 10 (services/delivery-service/CLAUDE.md; docs/ALGORITHMS.md §11, §19,
-- §22; D-003). The schema `delivery`, its runtime role and its outbox exist since 0002 and 0004.
--   provider_config   which couriers are on, where, and their order; seeded with Uber Direct on
--                     everywhere. regions: province codes or 'PROVINCE:city' (lower case).
--   quotes            every quote given, with the pickup and drop-off it was for (the drop-off's
--                     notes included) until it can no longer be booked and no delivery in flight
--                     needs it (§22: then both snapshots are cleared, the fee and times stay).
--   deliveries        one courier per order: `requested` reserves the order before the provider is
--                     asked, `refused` frees it again; the others are the contract's statuses.
--   provider_events   the provider's webhook event ids, for dedupe: the status only, no payload.
--   idempotency       keyed answers of book and cancel (no personal data in them).
--   erasures          closed users to answer `privacy.erasure_completed` for (§22).
-- RLS (docs/RLS_POLICIES.md, `delivery.*`): forced, one policy per command, SELECT system or staff
-- ops/owner, INSERT and UPDATE system; no DELETE on any table (nothing is deleted: snapshots are
-- cleared in place). Only the service itself (actor system) writes.
set local role svc_delivery_owner;

create table delivery.provider_config (
  provider text primary key check (provider in ('uber_direct')),
  enabled boolean not null,
  regions text[],
  priority integer not null check (priority between 1 and 100)
);

create table delivery.quotes (
  id uuid primary key,
  provider text not null check (provider in ('uber_direct')),
  provider_quote_id text not null check (provider_quote_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  pickup jsonb check (pickup is null or jsonb_typeof(pickup) = 'object'),
  dropoff jsonb check (dropoff is null or jsonb_typeof(dropoff) = 'object'),
  order_value_cents integer not null check (order_value_cents >= 0),
  ready_at timestamptz not null,
  fee_cents integer not null check (fee_cents >= 0),
  eta_at timestamptz not null,
  expires_at timestamptz not null,
  created_at timestamptz not null,
  constraint quotes_snapshots_together check ((pickup is null) = (dropoff is null))
);
create index quotes_held on delivery.quotes (created_at) where dropoff is not null;

create table delivery.deliveries (
  id uuid primary key,
  order_id uuid not null,
  provider text not null check (provider in ('uber_direct')),
  quote_id uuid not null references delivery.quotes (id),
  book_key text not null check (char_length(book_key) between 1 and 200),
  status text not null check (status in ('requested', 'refused', 'created', 'assigned',
    'picked_up', 'delivered', 'cancelled', 'failed')),
  provider_delivery_id text check (provider_delivery_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  fee_cents integer check (fee_cents >= 0),
  eta_at timestamptz,
  tracking_url text check (tracking_url ~ '^https://' and char_length(tracking_url) <= 2048),
  courier_first_name text check (char_length(courier_first_name) between 1 and 40),
  -- An order's cancel asked the provider (its outcome may be unknown until the webhook).
  cancel_requested_at timestamptz,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  -- Booked means the provider answered: its id and the fee it booked at.
  constraint deliveries_booked check (status in ('requested', 'refused')
    or (provider_delivery_id is not null and fee_cents is not null))
);
create unique index deliveries_one_per_order on delivery.deliveries (order_id)
  where status <> 'refused';
create unique index deliveries_one_per_quote on delivery.deliveries (quote_id)
  where status <> 'refused';
create unique index deliveries_provider_id on delivery.deliveries (provider, provider_delivery_id);

create table delivery.provider_events (
  provider text not null check (provider in ('uber_direct')),
  provider_event_id text not null check (provider_event_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  delivery_id uuid not null references delivery.deliveries (id),
  type text not null check (char_length(type) between 1 and 100),
  status text not null check (char_length(status) between 1 and 60),
  at timestamptz not null,
  primary key (provider, provider_event_id)
);

create table delivery.idempotency (
  method text not null check (method in ('book', 'cancel')),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (method, idempotency_key)
);

create table delivery.erasures (
  user_id uuid primary key,
  closed_at timestamptz not null,
  answered_at timestamptz
);

insert into delivery.provider_config (provider, enabled, regions, priority)
  values ('uber_direct', true, null, 1);

do $rls$
declare
  t text;
begin
  foreach t in array array['provider_config', 'quotes', 'deliveries', 'provider_events',
    'idempotency', 'erasures']
  loop
    execute format('alter table delivery.%I enable row level security', t);
    execute format('alter table delivery.%I force row level security', t);
    execute format('revoke delete on delivery.%I from svc_delivery_app', t);
    execute format($p$create policy %1$s_select on delivery.%1$I for select to svc_delivery_app
      using ((select ctx.actor_kind()) = 'system'
        or (select ctx.staff_role()) in ('ops', 'owner'))$p$, t);
    execute format($p$create policy %1$s_insert on delivery.%1$I for insert to svc_delivery_app
      with check ((select ctx.actor_kind()) = 'system')$p$, t);
  end loop;
  foreach t in array array['provider_config', 'quotes', 'deliveries', 'erasures']
  loop
    execute format($p$create policy %1$s_update on delivery.%1$I for update to svc_delivery_app
      using ((select ctx.actor_kind()) = 'system')
      with check ((select ctx.actor_kind()) = 'system')$p$, t);
  end loop;
end
$rls$;
revoke update on delivery.provider_events, delivery.idempotency from svc_delivery_app;

reset role;
