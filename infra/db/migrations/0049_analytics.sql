-- analytics-service, step 20 (docs/BUILD_PLAN.md; services/analytics-service/CLAUDE.md;
-- docs/ALGORITHMS.md §19, §22). The schema `analytics` and its runtime role exist since 0002, its
-- outbox and processed_events since 0004.
--   pseudonyms  the only way from an id to a fact: the keyed hash of a user, vendor, order or
--               refund id (PSEUDONYM_KEY, one row per key version held) and the random subject id
--               the facts carry instead. Erasing a person empties their link and those of their
--               orders and refunds; the rows left (no subject, when it was erased) keep an event
--               delivered late from starting them again. A refund's row also makes it count once.
--   people      when a person first reached each onboarding step, by random id. No name, phone,
--               address or language.
--   orders      when an order first reached each step, who cancelled it, and the two amounts the
--               reports add up, as confirmed. No order id, ref, address or item.
--   refunds     each refund's amount, kind and time; its order, or a booking's person (only so
--               that an erasure finds it).
--   over_cap    an order whose courier cost more than the absorb cap (§19): what happened, why and
--               for how much.
-- Times are the events' own (`occurredAt`), kept as the earliest seen, so late, repeated and
-- out-of-order events end in the same rows; `last_at` is the latest event about the row, and
-- retention counts from it. Amounts are integer cents.
-- RLS (docs/RLS_POLICIES.md): forced everywhere, system only, one policy per command. Created as
-- svc_analytics_owner, so svc_analytics_app gets only the default privileges (0002).
set local role svc_analytics_owner;

create table analytics.pseudonyms (
  key_version smallint not null check (key_version between 1 and 9),
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  kind text not null check (kind in ('user', 'vendor', 'order', 'refund')),
  subject_id uuid,
  erased_at timestamptz,
  primary key (key_version, hash),
  constraint pseudonyms_erased check ((subject_id is null) = (erased_at is not null)
    and (erased_at is null or kind <> 'vendor'))
);
create index pseudonyms_subject on analytics.pseudonyms (subject_id);
create index pseudonyms_erased_age on analytics.pseudonyms (erased_at)
  where erased_at is not null;
alter table analytics.pseudonyms enable row level security;
alter table analytics.pseudonyms force row level security;

create table analytics.people (
  person_id uuid primary key,
  last_at timestamptz not null,
  registered_at timestamptz,
  named_at timestamptz,
  address_at timestamptz,
  verified_at timestamptz
);
create index people_registered on analytics.people (registered_at);
create index people_age on analytics.people (last_at);
alter table analytics.people enable row level security;
alter table analytics.people force row level security;

create table analytics.orders (
  order_id uuid primary key,
  last_at timestamptz not null,
  -- Null for an erased person's order: the order still counts, for nobody.
  person_id uuid references analytics.people (person_id) on delete set null,
  vendor_id uuid,
  drafted_at timestamptz,
  confirmed_at timestamptz,
  accepted_at timestamptz,
  declined_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by text check (cancelled_by in ('user', 'vendor', 'staff', 'system')),
  completed_at timestamptz,
  items_cents integer check (items_cents >= 0),
  service_fee_cents integer check (service_fee_cents >= 0),
  constraint orders_cancelled check ((cancelled_at is null) = (cancelled_by is null)),
  constraint orders_amounts check ((items_cents is null) = (service_fee_cents is null))
);
create index orders_drafted on analytics.orders (drafted_at);
create index orders_confirmed on analytics.orders (confirmed_at);
create index orders_completed on analytics.orders (completed_at);
create index orders_person on analytics.orders (person_id);
create index orders_vendor on analytics.orders (vendor_id);
create index orders_age on analytics.orders (last_at);
alter table analytics.orders enable row level security;
alter table analytics.orders force row level security;

create table analytics.refunds (
  refund_id uuid primary key,
  ref_type text not null check (ref_type in ('order', 'booking')),
  order_id uuid references analytics.orders (order_id) on delete cascade,
  -- A booking's refund only: an order's refund is its order's person's.
  person_id uuid references analytics.people (person_id) on delete set null,
  reason_kind text not null check (reason_kind ~ '^[a-z][a-z_]{1,39}$'),
  amount_cents integer not null check (amount_cents > 0),
  issued_at timestamptz not null,
  constraint refunds_order check ((ref_type = 'order') = (order_id is not null)),
  constraint refunds_person check (person_id is null or ref_type = 'booking')
);
create index refunds_issued on analytics.refunds (issued_at);
create index refunds_order_id on analytics.refunds (order_id);
create index refunds_person_id on analytics.refunds (person_id);
alter table analytics.refunds enable row level security;
alter table analytics.refunds force row level security;

create table analytics.over_cap (
  order_id uuid not null references analytics.orders (order_id) on delete cascade,
  outcome text not null check (outcome in ('absorbed', 'cancelled')),
  cause text not null check (cause ~ '^[a-z][a-z_]{1,39}$'),
  -- Absorbed: the whole rise the platform took on. Cancelled: the rise it did not.
  rise_cents integer not null check (rise_cents > 0),
  occurred_at timestamptz not null,
  primary key (order_id, outcome)
);
create index over_cap_occurred on analytics.over_cap (occurred_at);
alter table analytics.over_cap enable row level security;
alter table analytics.over_cap force row level security;

-- System only: every row is written by the event consumer and the daily job. Nobody reads a report
-- through this role yet; the policies for the staff roles that may come with the read contract.
do $policies$
declare
  t text;
begin
  foreach t in array array['pseudonyms', 'people', 'orders', 'refunds', 'over_cap'] loop
    execute format('create policy %1$s_select on analytics.%1$I for select to svc_analytics_app
      using ((select ctx.actor_kind()) = ''system'')', t);
    execute format('create policy %1$s_insert on analytics.%1$I for insert to svc_analytics_app
      with check ((select ctx.actor_kind()) = ''system'')', t);
    execute format('create policy %1$s_update on analytics.%1$I for update to svc_analytics_app
      using ((select ctx.actor_kind()) = ''system'')
      with check ((select ctx.actor_kind()) = ''system'')', t);
    execute format('create policy %1$s_delete on analytics.%1$I for delete to svc_analytics_app
      using ((select ctx.actor_kind()) = ''system'')', t);
  end loop;
end
$policies$;

reset role;
