-- analytics-service, step 20 (0049): pseudonyms, people, orders, refunds and over_cap.
-- Shape, RLS (system only), who can reach the tables, the constraints the service relies on, and
-- every statement of services/analytics-service/src/db.ts and src/metrics.ts run verbatim as
-- svc_analytics_app (test/db.test.ts keeps each text equal to the one in the source). What the
-- reports answer is tested on the real Worker (services/analytics-service/test/integration). Every
-- row is added by this test (ids and hashes below, dates in 2001) and rolled back with it, so it
-- can run on a database in use.
\ir helpers.psql
select plan(68);

\set person_a 00000000-0000-4000-8000-00000000e001
\set person_b 00000000-0000-4000-8000-00000000e002
\set vendor_a 00000000-0000-4000-8000-00000000e011
\set order_1 00000000-0000-4000-8000-00000000e021
\set order_2 00000000-0000-4000-8000-00000000e022
\set order_3 00000000-0000-4000-8000-00000000e023
\set event_1 00000000-0000-7000-8000-00000000e031
\set hash_a eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee001
\set hash_b eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee002
\set hash_v eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee011
\set hash_1 eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee021
\set hash_r eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee041
\set refund_1 00000000-0000-4000-8000-00000000e041
\set refund_2 00000000-0000-4000-8000-00000000e042

create temp table facts (name text primary key);
insert into facts values ('pseudonyms'), ('people'), ('orders'), ('refunds'), ('over_cap');

-- Runs `p_sql` as svc_analytics_app with the context `p_ctx`, its $n replaced by the n-th of
-- `p_args` as a quoted literal (NULL for null). Returns the rows as a JSON array for a select or a
-- report, otherwise the number of rows changed, or the error's SQLSTATE as a JSON string. Role and
-- context are cleared afterwards either way.
create function pg_temp.a(p_sql text, p_ctx jsonb, p_args text[] default '{}') returns jsonb
language plpgsql as $$
declare
  s text := p_sql;
  i int;
  n bigint;
  out jsonb;
begin
  for i in reverse coalesce(array_length(p_args, 1), 0)..1 loop
    s := regexp_replace(s, '\$' || i || '(?![0-9])', coalesce(quote_literal(p_args[i]), 'NULL'), 'g');
  end loop;
  begin
    execute 'set local role svc_analytics_app';
    perform set_config('app.actor_kind', coalesce(p_ctx ->> 'actor_kind', ''), true);
    perform set_config('app.user_id', coalesce(p_ctx ->> 'user_id', ''), true);
    perform set_config('app.staff_role', coalesce(p_ctx ->> 'staff_role', ''), true);
    if s ~* '^\s*(select|with buckets)\M' then
      execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', s)
        into out;
    else
      execute s;
      get diagnostics n = row_count;
      out := to_jsonb(n);
    end if;
  exception when others then
    out := to_jsonb(sqlstate::text);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  perform set_config('app.user_id', '', true);
  perform set_config('app.staff_role', '', true);
  return out;
end
$$;

\set sys '{"actor_kind": "system"}'
\set staff '{"actor_kind": "staff", "staff_role": "owner"}'
\set nobody '{}'
select format('{"actor_kind": "user", "user_id": "%s"}', :'person_a') as as_a \gset

-- The statements of src/db.ts and src/metrics.ts, verbatim (test/db.test.ts keeps them equal).
create temp table stmt (name text primary key, sql text not null);
insert into stmt values
  ('ALONE_SQL', $sql$select pg_advisory_xact_lock(hashtextextended('analytics facts', 0))$sql$),
  ('CONFIRMATIONS_SQL', $sql$select count(*) as summaries, count(o.confirmed_at) as confirmed,
  round(percentile_cont(0.5) within group (
  order by extract(epoch from o.confirmed_at - o.drafted_at))) as median_seconds,
  round(percentile_cont(0.9) within group (
  order by extract(epoch from o.confirmed_at - o.drafted_at))) as p90_seconds
  from analytics.orders o where o.drafted_at >= ($1::date)::timestamp at time zone $3
  and o.drafted_at < ($2::date + 1)::timestamp at time zone $3$sql$),
  ('CUSTOMERS_SQL', $sql$select count(*) filter (where c.person_id is not null) as customers,
  count(*) filter (where c.person_id is not null and c.orders > 1) as repeat_customers,
  coalesce(sum(c.orders) filter (where c.person_id is null), 0) as orders_without_person
  from (select o.person_id, count(*) as orders from analytics.orders o
  where o.completed_at >= ($1::date)::timestamp at time zone $3
  and o.completed_at < ($2::date + 1)::timestamp at time zone $3 group by o.person_id) c$sql$),
  ('ERASE_LINKS_SQL', $sql$update analytics.pseudonyms p set subject_id = null, erased_at = $2
  where p.subject_id in (
  select $1::uuid
  union all select o.order_id from analytics.orders o where o.person_id = $1::uuid
  union all select r.refund_id from analytics.refunds r where r.person_id = $1::uuid
  union all select r.refund_id from analytics.refunds r
  join analytics.orders o using (order_id) where o.person_id = $1::uuid)$sql$),
  ('ERASE_ORDER_SQL', $sql$update analytics.pseudonyms p set subject_id = null, erased_at = $2
  where p.subject_id in (select $1::uuid
  union all select r.refund_id from analytics.refunds r where r.order_id = $1::uuid)$sql$),
  ('ERASE_PERSON_SQL', $sql$delete from analytics.people where person_id = $1$sql$),
  ('LINKS_ADD_SQL', $sql$insert into analytics.pseudonyms
  (key_version, hash, kind, subject_id, erased_at)
  select n.key_version, n.hash, $3, $4::uuid, $5::timestamptz
  from unnest($1::smallint[], $2::text[]) as n (key_version, hash)$sql$),
  ('LINKS_SQL', $sql$select key_version, subject_id, erased_at from analytics.pseudonyms
  where (key_version, hash) in (select * from unnest($1::smallint[], $2::text[]))
  order by key_version desc$sql$),
  ('LOCK_SQL', $sql$select pg_advisory_xact_lock(hashtextextended(hash, 0))
  from unnest($1::text[]) as hash$sql$),
  ('ONBOARDING_SQL', $sql$select count(*) as registered,
  count(p.named_at) as named,
  count(p.address_at) as address_saved,
  count(p.verified_at) as verified,
  count(f.drafted_at) as summary_shown,
  count(f.confirmed_at) as order_confirmed,
  count(f.completed_at) as order_completed,
  count(*) filter (where p.named_at is null) as named_dropped,
  count(p.named_at) filter (where p.address_at is null) as address_saved_dropped,
  count(p.address_at) filter (where p.verified_at is null) as verified_dropped,
  count(p.verified_at) filter (where f.drafted_at is null) as summary_shown_dropped,
  count(f.drafted_at) filter (where f.confirmed_at is null) as order_confirmed_dropped,
  count(f.confirmed_at) filter (where f.completed_at is null) as order_completed_dropped,
  round(percentile_cont(0.5) within group (
  order by extract(epoch from f.confirmed_at - p.registered_at))) as median_seconds,
  round(percentile_cont(0.9) within group (
  order by extract(epoch from f.confirmed_at - p.registered_at))) as p90_seconds
  from analytics.people p left join lateral (select min(o.drafted_at) as drafted_at,
  min(o.confirmed_at) as confirmed_at, min(o.completed_at) as completed_at
  from analytics.orders o where o.person_id = p.person_id) f on true
  where p.registered_at >= ($1::date)::timestamp at time zone $3
  and p.registered_at < ($2::date + 1)::timestamp at time zone $3$sql$),
  ('ORDERS_SQL', $sql$with buckets as (
  select generate_series(date_trunc($4::text, ($1::date)::timestamp), ($2::date)::timestamp,
  ('1 ' || $4::text)::interval) as start),
  confirmed as (select date_trunc($4::text, o.confirmed_at at time zone $3) as start,
  count(*) as confirmed from analytics.orders o where o.confirmed_at >= ($1::date)::timestamp at time zone $3
  and o.confirmed_at < ($2::date + 1)::timestamp at time zone $3 group by 1),
  completed as (select date_trunc($4::text, o.completed_at at time zone $3) as start,
  count(*) as completed, count(*) filter (where o.items_cents is null) as without_amounts,
  sum(o.items_cents) as gmv_cents, sum(o.service_fee_cents) as service_fee_cents
  from analytics.orders o where o.completed_at >= ($1::date)::timestamp at time zone $3
  and o.completed_at < ($2::date + 1)::timestamp at time zone $3 group by 1)
  select to_char(b.start, 'YYYY-MM-DD') as start, coalesce(n.confirmed, 0) as confirmed,
  coalesce(c.completed, 0) as completed, coalesce(c.without_amounts, 0) as without_amounts,
  coalesce(c.gmv_cents, 0) as gmv_cents, coalesce(c.service_fee_cents, 0) as service_fee_cents
  from buckets b left join confirmed n using (start) left join completed c using (start)
  order by b.start$sql$),
  ('ORDER_SAVE_SQL', $sql$insert into analytics.orders as o
  (order_id, last_at, person_id, vendor_id, drafted_at, confirmed_at, accepted_at, declined_at,
  cancelled_at, cancelled_by, completed_at, items_cents, service_fee_cents)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
  on conflict (order_id) do update set
  last_at = greatest(o.last_at, excluded.last_at),
  person_id = coalesce(o.person_id, excluded.person_id),
  vendor_id = coalesce(o.vendor_id, excluded.vendor_id),
  drafted_at = least(o.drafted_at, excluded.drafted_at),
  confirmed_at = least(o.confirmed_at, excluded.confirmed_at),
  accepted_at = least(o.accepted_at, excluded.accepted_at),
  declined_at = least(o.declined_at, excluded.declined_at),
  cancelled_at = least(o.cancelled_at, excluded.cancelled_at),
  cancelled_by = case when o.cancelled_at is null
  or (excluded.cancelled_at, excluded.cancelled_by) < (o.cancelled_at, o.cancelled_by)
  then excluded.cancelled_by else o.cancelled_by end,
  completed_at = least(o.completed_at, excluded.completed_at),
  items_cents = case when o.confirmed_at is null
  or (excluded.confirmed_at, excluded.items_cents, excluded.service_fee_cents)
  < (o.confirmed_at, o.items_cents, o.service_fee_cents)
  then excluded.items_cents else o.items_cents end,
  service_fee_cents = case when o.confirmed_at is null
  or (excluded.confirmed_at, excluded.items_cents, excluded.service_fee_cents)
  < (o.confirmed_at, o.items_cents, o.service_fee_cents)
  then excluded.service_fee_cents else o.service_fee_cents end$sql$),
  ('OVER_CAP_ADD_SQL', $sql$insert into analytics.over_cap as c
  (order_id, outcome, cause, rise_cents, occurred_at) values ($1, $2, $3, $4, $5)
  on conflict (order_id, outcome) do update set
  cause = excluded.cause, rise_cents = excluded.rise_cents, occurred_at = excluded.occurred_at
  where (excluded.occurred_at, excluded.cause, excluded.rise_cents)
  < (c.occurred_at, c.cause, c.rise_cents)$sql$),
  ('OVER_CAP_SQL', $sql$select c.outcome, c.cause, count(*) as orders,
  sum(c.rise_cents) as rise_cents from analytics.over_cap c where c.occurred_at >= ($1::date)::timestamp at time zone $3
  and c.occurred_at < ($2::date + 1)::timestamp at time zone $3
  group by c.outcome, c.cause order by c.outcome, c.cause$sql$),
  ('PERSON_SAVE_SQL', $sql$insert into analytics.people as p
  (person_id, last_at, registered_at, named_at, address_at, verified_at)
  values ($1, $2, $3, $4, $5, $6)
  on conflict (person_id) do update set
  last_at = greatest(p.last_at, excluded.last_at),
  registered_at = least(p.registered_at, excluded.registered_at),
  named_at = least(p.named_at, excluded.named_at),
  address_at = least(p.address_at, excluded.address_at),
  verified_at = least(p.verified_at, excluded.verified_at)$sql$),
  ('PROCESSED_PRUNE', $sql$delete from analytics.processed_events where processed_at < now() - ($1 * interval '1 millisecond') returning event_id$sql$),
  ('PURGE_ERASED_SQL', $sql$with old as (
  select key_version, hash from analytics.pseudonyms where erased_at < $1
  order by erased_at limit $2)
  delete from analytics.pseudonyms p using old
  where p.key_version = old.key_version and p.hash = old.hash returning 1$sql$),
  ('PURGE_ORDERS_SQL', $sql$with old as (
  select order_id from analytics.orders where last_at < $1 order by last_at limit $2),
  links as (delete from analytics.pseudonyms p where p.subject_id in (
  select order_id from old
  union all select r.refund_id from analytics.refunds r join old using (order_id)))
  delete from analytics.orders o using old where o.order_id = old.order_id returning 1$sql$),
  ('PURGE_PEOPLE_SQL', $sql$with old as (
  select p.person_id from analytics.people p where p.last_at < $1
  and not exists (select 1 from analytics.orders o where o.person_id = p.person_id)
  and not exists (select 1 from analytics.refunds r where r.person_id = p.person_id)
  order by p.last_at limit $2),
  links as (delete from analytics.pseudonyms p using old where p.subject_id = old.person_id)
  delete from analytics.people p using old where p.person_id = old.person_id returning 1$sql$),
  ('PURGE_REFUNDS_SQL', $sql$with old as (
  select refund_id from analytics.refunds where order_id is null and issued_at < $1
  order by issued_at limit $2),
  links as (delete from analytics.pseudonyms p using old where p.subject_id = old.refund_id)
  delete from analytics.refunds r using old where r.refund_id = old.refund_id returning 1$sql$),
  ('PURGE_VENDORS_SQL', $sql$with idle as (
  select distinct p.subject_id from analytics.pseudonyms p where p.kind = 'vendor'
  and not exists (select 1 from analytics.orders o where o.vendor_id = p.subject_id) limit $1)
  delete from analytics.pseudonyms p using idle where p.subject_id = idle.subject_id returning 1$sql$),
  ('REFUNDED_ORDERS_SQL', $sql$select count(*) as completed, count(*) filter (where exists (
  select 1 from analytics.refunds r where r.order_id = o.order_id)) as refunded
  from analytics.orders o where o.completed_at >= ($1::date)::timestamp at time zone $3
  and o.completed_at < ($2::date + 1)::timestamp at time zone $3$sql$),
  ('REFUNDS_SQL', $sql$select r.ref_type, r.reason_kind, count(*) as refunds,
  sum(r.amount_cents) as amount_cents from analytics.refunds r where r.issued_at >= ($1::date)::timestamp at time zone $3
  and r.issued_at < ($2::date + 1)::timestamp at time zone $3
  group by r.ref_type, r.reason_kind order by r.ref_type, r.reason_kind$sql$),
  ('REFUND_ADD_SQL', $sql$insert into analytics.refunds
  (refund_id, ref_type, order_id, person_id, reason_kind, amount_cents, issued_at)
  values ($1, $2, $3, $4, $5, $6, $7) on conflict (refund_id) do nothing$sql$),
  ('SET_ACTOR_SQL', $sql$select set_config('app.actor_kind', 'system', true),
  set_config('statement_timeout', '4000', true)$sql$),
  ('SHARE_SQL', $sql$select pg_advisory_xact_lock_shared(hashtextextended('analytics facts', 0))$sql$),
  ('VENDOR_ANSWERS_SQL', $sql$select count(*) as asked,
  count(*) filter (where a.answer = 'accepted') as accepted,
  count(*) filter (where a.answer = 'declined') as declined,
  count(*) filter (where a.answer = 'lapsed') as lapsed,
  count(*) filter (where a.answer = 'withdrawn') as withdrawn,
  count(*) filter (where a.answer = 'waiting') as waiting,
  round(percentile_cont(0.5) within group (order by a.seconds)) as median_accept_seconds
  from (select extract(epoch from o.accepted_at - o.confirmed_at) as seconds,
  case when o.accepted_at is not null then 'accepted'
  when o.declined_at is not null or o.cancelled_by = 'vendor' then 'declined'
  when o.cancelled_by = 'system' then 'lapsed'
  when o.cancelled_by is not null then 'withdrawn'
  else 'waiting' end as answer
  from analytics.orders o where o.confirmed_at >= ($1::date)::timestamp at time zone $3
  and o.confirmed_at < ($2::date + 1)::timestamp at time zone $3
  and ($4::uuid is null or o.vendor_id = $4::uuid)) a$sql$);
create function pg_temp.s(p_name text) returns text language sql as
  $$ select sql from stmt where name = p_name $$;

-- Shape -------------------------------------------------------------------------------------------
select tables_are('analytics', array['outbox', 'processed_events', 'pseudonyms', 'people', 'orders',
  'refunds', 'over_cap'], 'analytics holds the baseline tables and step 20''s five');
select is((select bool_and(c.relrowsecurity and c.relforcerowsecurity) from pg_class c
  where c.relnamespace = 'analytics'::regnamespace and c.relname in (select name from facts)),
  true, 'RLS enabled and forced on every new table');
select is((select count(*)::int from pg_policies where schemaname = 'analytics'
  and tablename in (select name from facts)), 20, 'one policy per command on each new table');
select is((select count(*)::int from pg_policies where schemaname = 'analytics'
  and tablename in (select name from facts) and roles <> array['svc_analytics_app']::name[]), 0,
  'every policy is for svc_analytics_app only');
select is((select count(*)::int from pg_class c where c.relnamespace = 'analytics'::regnamespace
  and c.relname in (select name from facts)
  and pg_get_userbyid(c.relowner) <> 'svc_analytics_owner'), 0,
  'svc_analytics_owner owns the tables');
select is((select count(*)::int from information_schema.role_table_grants
  where table_schema = 'analytics' and table_name in (select name from facts)
  and grantee in (select app_role from svc where schema_name <> 'analytics')), 0,
  'no other service''s role reaches the tables');
-- The whole list, so a column that could name someone is a decision made here, never an accident.
select is((select jsonb_object_agg(table_name, cols) from (
    select table_name, jsonb_agg(column_name order by ordinal_position) as cols
    from information_schema.columns
    where table_schema = 'analytics' and table_name in (select name from facts)
    group by table_name) t),
  '{"pseudonyms": ["key_version", "hash", "kind", "subject_id", "erased_at"],
    "people": ["person_id", "last_at", "registered_at", "named_at", "address_at", "verified_at"],
    "orders": ["order_id", "last_at", "person_id", "vendor_id", "drafted_at", "confirmed_at",
      "accepted_at", "declined_at", "cancelled_at", "cancelled_by", "completed_at", "items_cents",
      "service_fee_cents"],
    "refunds": ["refund_id", "ref_type", "order_id", "person_id", "reason_kind", "amount_cents",
      "issued_at"],
    "over_cap": ["order_id", "outcome", "cause", "rise_cents", "occurred_at"]}'::jsonb,
  'the facts hold random ids, times, amounts and fixed words, nothing else');

-- The system's context, set as the Worker sets it ----------------------------------------------------
select is(pg_temp.a('select set_config from (' || pg_temp.s('SET_ACTOR_SQL') || ') as t (set_config, ms)',
  :'nobody') -> 0 ->> 'set_config', 'system', 'SET_ACTOR_SQL: the actor is the system');

-- RLS: system only ----------------------------------------------------------------------------------
select is(pg_temp.a(pg_temp.s('LINKS_ADD_SQL'), ctx, array['{9}', format('{%s}', :'hash_a'), 'user', :'person_a', null]),
  '"42501"'::jsonb, who || ' cannot add a link')
  from (values ('a customer', :'as_a'::jsonb), ('a staff owner', :'staff'), ('no actor', :'nobody'))
    as v (who, ctx);
select is(pg_temp.a(pg_temp.s('PERSON_SAVE_SQL'), :'staff',
  array[:'person_a', '2001-01-01T00:00:00Z', null, null, null, null]), '"42501"'::jsonb,
  'staff cannot add a person');
select is(pg_temp.a(pg_temp.s('ORDER_SAVE_SQL'), :'staff', array[:'order_1', '2001-01-01T00:00:00Z',
  null, null, null, null, null, null, null, null, null, null, null]), '"42501"'::jsonb,
  'staff cannot add an order');

-- Pseudonyms ------------------------------------------------------------------------------------------
select is(jsonb_array_length(pg_temp.a(pg_temp.s('SHARE_SQL'), :'sys')
  || pg_temp.a(pg_temp.s('LOCK_SQL'), :'sys', array[format('{%s,%s}', :'hash_1', :'hash_a')])), 3,
  'SHARE_SQL, LOCK_SQL: an event shares the warehouse and holds each id it names');
select is(jsonb_array_length(pg_temp.a(pg_temp.s('ALONE_SQL'), :'sys')), 1,
  'ALONE_SQL: an erasure and the retention hold the warehouse alone');
select is(pg_temp.a(pg_temp.s('LINKS_ADD_SQL'), :'sys', array['{9}', format('{%s}', :'hash_a'), 'user', :'person_a', null]),
  '1'::jsonb, 'LINKS_ADD_SQL: the system links a pseudonym to a random id');
select is(pg_temp.a(pg_temp.s('LINKS_ADD_SQL'), :'sys', array['{9}', format('{%s}', :'hash_a'), 'user', :'person_b', null]),
  '"23505"'::jsonb, 'LINKS_ADD_SQL: one id per pseudonym');
select is(pg_temp.a(pg_temp.s('LINKS_ADD_SQL'), :'sys', array['{9}', format('{%s}', :'person_b'), 'user', :'person_b', null]),
  '"23514"'::jsonb, 'a pseudonym is a keyed hash, never a raw id');
select is(pg_temp.a(pg_temp.s('LINKS_ADD_SQL'), :'sys', array['{9}', format('{%s}', :'hash_b'), 'user', null, null]),
  '"23514"'::jsonb, 'a link leads somewhere or says when it was erased');
select is(pg_temp.a(pg_temp.s('LINKS_ADD_SQL'), :'sys',
  array['{9}', format('{%s}', :'hash_v'), 'vendor', null, '2001-01-01T00:00:00Z']),
  '"23514"'::jsonb, 'a vendor is never erased');
select is(
  array[pg_temp.a(pg_temp.s('LINKS_ADD_SQL'), :'sys',
          array['{9}', format('{%s}', :'hash_v'), 'vendor', :'vendor_a', null]),
        pg_temp.a(pg_temp.s('LINKS_ADD_SQL'), :'sys',
          array['{9,8}', format('{%s,%s}', :'hash_1', :'hash_1'), 'order', :'order_1', null]),
        pg_temp.a(pg_temp.s('LINKS_ADD_SQL'), :'sys',
          array['{9}', format('{%s}', :'hash_r'), 'refund', :'refund_1', null])],
  array['1', '2', '1']::jsonb[],
  'LINKS_ADD_SQL: a vendor, an order under each of two keys, and a refund');
select is(pg_temp.a(pg_temp.s('LINKS_SQL'), :'sys',
  array['{9,8}', format('{%s,%s}', :'hash_a', :'hash_b')]) -> 0 ->> 'subject_id', :'person_a',
  'LINKS_SQL: finds the id by version and hash together');
select is(pg_temp.a(pg_temp.s('LINKS_SQL'), :'sys', array['{8}', format('{%s}', :'hash_a')]),
  '[]'::jsonb, 'LINKS_SQL: another version is another pseudonym');
select is(pg_temp.a(pg_temp.s('LINKS_SQL'), :'staff', array['{9}', format('{%s}', :'hash_v')]),
  '[]'::jsonb, 'LINKS_SQL: staff read no link');

-- People and orders: the earliest time of each step, whatever comes first -------------------------------
select is(
  array[pg_temp.a(pg_temp.s('PERSON_SAVE_SQL'), :'sys',
          array[:'person_a', '2001-01-02T00:00:00Z', null, '2001-01-02T00:00:00Z', null, null]),
        pg_temp.a(pg_temp.s('PERSON_SAVE_SQL'), :'sys',
          array[:'person_a', '2001-01-01T17:00:00Z', '2001-01-01T17:00:00Z', '2001-01-03T00:00:00Z',
            null, '2001-01-01T18:00:00Z'])],
  array['1', '1']::jsonb[], 'PERSON_SAVE_SQL: starts a person, then adds to them');
select results_eq(format('select last_at, registered_at, named_at, address_at, verified_at
  from analytics.people where person_id = %L', :'person_a'),
  $$values ('2001-01-02T00:00:00Z'::timestamptz, '2001-01-01T17:00:00Z'::timestamptz,
    '2001-01-02T00:00:00Z'::timestamptz, null::timestamptz, '2001-01-01T18:00:00Z'::timestamptz)$$,
  'PERSON_SAVE_SQL: keeps the earliest of each step, and the latest event of all');
select is(
  array[pg_temp.a(pg_temp.s('ORDER_SAVE_SQL'), :'sys', array[:'order_1', '2001-01-01T19:30:00Z', null,
          null, null, null, null, null, null, null, '2001-01-01T19:30:00Z', null, null]),
        pg_temp.a(pg_temp.s('ORDER_SAVE_SQL'), :'sys', array[:'order_1', '2001-01-01T19:02:00Z',
          :'person_a', :'vendor_a', null, '2001-01-01T19:02:00Z', null, null, null, null, null, '2000',
          '250']),
        pg_temp.a(pg_temp.s('ORDER_SAVE_SQL'), :'sys', array[:'order_1', '2001-01-01T19:00:00Z',
          :'person_a', :'vendor_a', '2001-01-01T19:00:00Z', null, '2001-01-01T19:05:00Z', null, null,
          null, null, null, null])],
  array['1', '1', '1']::jsonb[], 'ORDER_SAVE_SQL: completed, then confirmed, then drafted');
select results_eq(format('select last_at, person_id, vendor_id, drafted_at, confirmed_at, accepted_at,
  completed_at, items_cents, service_fee_cents from analytics.orders where order_id = %L', :'order_1'),
  format($$values ('2001-01-01T19:30:00Z'::timestamptz, %L::uuid, %L::uuid,
    '2001-01-01T19:00:00Z'::timestamptz, '2001-01-01T19:02:00Z'::timestamptz,
    '2001-01-01T19:05:00Z'::timestamptz, '2001-01-01T19:30:00Z'::timestamptz, 2000, 250)$$,
    :'person_a', :'vendor_a'), 'ORDER_SAVE_SQL: one whole order, however it came');
select is(
  array[pg_temp.a(pg_temp.s('ORDER_SAVE_SQL'), :'sys', array[:'order_1', '2001-01-01T19:20:00Z', null,
          null, null, '2001-01-01T19:20:00Z', null, null, null, null, null, '9900', '0']),
        (select to_jsonb(o) - 'order_id' from (select order_id, items_cents, service_fee_cents
          from analytics.orders where order_id = :'order_1') o)],
  array['1', '{"items_cents": 2000, "service_fee_cents": 250}']::jsonb[],
  'ORDER_SAVE_SQL: the amounts stay those of the confirmation whose time is kept');
select is(pg_temp.a(pg_temp.s('ORDER_SAVE_SQL'), :'sys', array[:'order_2', '2001-01-01T19:00:00Z',
  :'person_b', null, null, null, null, null, null, null, null, null, null]), '"23503"'::jsonb,
  'an order''s person is one kept here');
select is(pg_temp.a(pg_temp.s('ORDER_SAVE_SQL'), :'sys', array[:'order_2', '2001-01-01T19:00:00Z',
  null, null, null, null, null, null, '2001-01-01T19:00:00Z', 'somebody', null, null, null]),
  '"23514"'::jsonb, 'an order is cancelled by one of four');
select is(pg_temp.a(pg_temp.s('ORDER_SAVE_SQL'), :'sys', array[:'order_2', '2001-01-01T19:00:00Z',
  null, null, null, null, null, null, null, null, null, '-1', '0']), '"23514"'::jsonb,
  'an amount is never negative');
select is(pg_temp.a(pg_temp.s('ORDER_SAVE_SQL'), :'sys', array[:'order_2', '2001-01-01T20:00:00Z',
  :'person_a', :'vendor_a', '2001-01-01T20:00:00Z', '2001-01-01T20:04:00Z', null, null,
  '2001-01-01T20:14:00Z', 'system', null, '900', '250']), '1'::jsonb, 'a second order, never answered');

-- Refunds and orders over the cap -----------------------------------------------------------------------
select is(
  array[pg_temp.a(pg_temp.s('REFUND_ADD_SQL'), :'sys', array[:'refund_1', 'order', :'order_1', null,
          'item_issue', '400', '2001-01-01T21:00:00Z']),
        pg_temp.a(pg_temp.s('REFUND_ADD_SQL'), :'sys', array[:'refund_1', 'order', :'order_1', null,
          'item_issue', '400', '2001-01-01T22:00:00Z']),
        pg_temp.a(pg_temp.s('REFUND_ADD_SQL'), :'sys', array[:'refund_2', 'booking', null, :'person_a',
          'goodwill', '100', '2001-01-01T21:00:00Z'])],
  array['1', '0', '1']::jsonb[], 'REFUND_ADD_SQL: an order''s once, and a booking''s with its person');
select is(pg_temp.a(pg_temp.s('REFUND_ADD_SQL'), :'sys', array[:'person_b', 'order', null, null,
  'item_issue', '400', '2001-01-01T21:00:00Z']), '"23514"'::jsonb,
  'an order''s refund names its order');
select is(pg_temp.a(pg_temp.s('REFUND_ADD_SQL'), :'sys', array[:'person_b', 'order', :'order_1',
  :'person_a', 'item_issue', '400', '2001-01-01T21:00:00Z']), '"23514"'::jsonb,
  'an order''s refund has no person of its own');
select is(pg_temp.a(pg_temp.s('REFUND_ADD_SQL'), :'sys', array[:'person_b', 'order', :'order_1', null,
  'She said it was cold', '400', '2001-01-01T21:00:00Z']), '"23514"'::jsonb,
  'a reason is a fixed word, never free text');
select is(
  array[pg_temp.a(pg_temp.s('OVER_CAP_ADD_SQL'), :'sys',
          array[:'order_1', 'absorbed', 'no_reply', '990', '2001-01-01T19:25:00Z']),
        pg_temp.a(pg_temp.s('OVER_CAP_ADD_SQL'), :'sys',
          array[:'order_1', 'absorbed', 'no_reply', '700', '2001-01-01T19:20:00Z']),
        pg_temp.a(pg_temp.s('OVER_CAP_ADD_SQL'), :'sys',
          array[:'order_1', 'absorbed', 'no_reply', '990', '2001-01-01T19:25:00Z'])],
  array['1', '1', '0']::jsonb[], 'OVER_CAP_ADD_SQL: once per order and outcome, the earliest');
select is(pg_temp.a(pg_temp.s('OVER_CAP_ADD_SQL'), :'staff',
  array[:'order_2', 'cancelled', 'no_reply', '1900', '2001-01-01T19:20:00Z']), '"42501"'::jsonb,
  'staff cannot add one');

-- The reports ---------------------------------------------------------------------------------------------
create function pg_temp.day() returns text[] language sql as
  $$ select array['2001-01-01', '2001-01-01', 'America/Toronto'] $$;
select is(pg_temp.a(pg_temp.s('ORDERS_SQL'), :'sys', pg_temp.day() || array['day']),
  '[{"start": "2001-01-01", "confirmed": 2, "completed": 1, "without_amounts": 0,
     "gmv_cents": 2000, "service_fee_cents": 250}]'::jsonb, 'ORDERS_SQL: the day''s orders and money');
select is(pg_temp.a(pg_temp.s('CUSTOMERS_SQL'), :'sys', pg_temp.day()),
  '[{"customers": 1, "repeat_customers": 0, "orders_without_person": 0}]'::jsonb,
  'CUSTOMERS_SQL: one customer, one order');
select is(pg_temp.a(pg_temp.s('ONBOARDING_SQL'), :'sys', pg_temp.day()) -> 0
  @> '{"registered": 1, "named": 1, "address_saved": 0, "address_saved_dropped": 1, "verified": 1,
       "summary_shown": 1, "order_confirmed": 1, "order_completed": 1, "median_seconds": 7320}'::jsonb,
  true, 'ONBOARDING_SQL: the steps reached, and 2 h 2 min to the first order');
select is(pg_temp.a(pg_temp.s('CONFIRMATIONS_SQL'), :'sys', pg_temp.day()),
  '[{"summaries": 2, "confirmed": 2, "median_seconds": 180, "p90_seconds": 228}]'::jsonb,
  'CONFIRMATIONS_SQL: 2 and 4 minutes');
select is(pg_temp.a(pg_temp.s('VENDOR_ANSWERS_SQL'), :'sys', pg_temp.day() || array[:'vendor_a']),
  '[{"asked": 2, "accepted": 1, "declined": 0, "lapsed": 1, "withdrawn": 0, "waiting": 0,
     "median_accept_seconds": 180}]'::jsonb, 'VENDOR_ANSWERS_SQL: one vendor''s answers');
select is(pg_temp.a(pg_temp.s('REFUNDS_SQL'), :'sys', pg_temp.day()),
  '[{"ref_type": "booking", "reason_kind": "goodwill", "refunds": 1, "amount_cents": 100},
    {"ref_type": "order", "reason_kind": "item_issue", "refunds": 1, "amount_cents": 400}]'::jsonb,
  'REFUNDS_SQL: by reason');
select is(pg_temp.a(pg_temp.s('REFUNDED_ORDERS_SQL'), :'sys', pg_temp.day()),
  '[{"completed": 1, "refunded": 1}]'::jsonb, 'REFUNDED_ORDERS_SQL: the completed order had one');
select is(pg_temp.a(pg_temp.s('OVER_CAP_SQL'), :'sys', pg_temp.day()),
  '[{"outcome": "absorbed", "cause": "no_reply", "orders": 1, "rise_cents": 700}]'::jsonb,
  'OVER_CAP_SQL: by outcome and cause');
select is(
  array[pg_temp.a(pg_temp.s('REFUNDS_SQL'), :'staff', pg_temp.day()), pg_temp.a(pg_temp.s('OVER_CAP_SQL'), :'staff', pg_temp.day()),
        pg_temp.a(pg_temp.s('CUSTOMERS_SQL'), :'staff', pg_temp.day()) -> 0 -> 'customers'],
  array['[]', '[]', '0']::jsonb[], 'staff read no fact through this role until the read contract');

-- Erasure ---------------------------------------------------------------------------------------------------
select is(
  array[pg_temp.a(pg_temp.s('ERASE_LINKS_SQL'), :'as_a', array[:'person_a', '2001-01-05T00:00:00Z']),
        pg_temp.a(pg_temp.s('ERASE_ORDER_SQL'), :'as_a', array[:'order_1', '2001-01-05T00:00:00Z']),
        pg_temp.a(pg_temp.s('ERASE_PERSON_SQL'), :'as_a', array[:'person_a'])],
  array['0', '0', '0']::jsonb[], 'a customer actor erases nothing');
select is(
  array[pg_temp.a(pg_temp.s('ERASE_LINKS_SQL'), :'sys', array[:'person_a', '2001-01-05T00:00:00Z']),
        pg_temp.a(pg_temp.s('ERASE_PERSON_SQL'), :'sys', array[:'person_a'])],
  array['4', '1']::jsonb[],
  'ERASE_LINKS_SQL: empties their link, their order''s under both keys and its refund''s');
select is((select array_agg(person_id) from analytics.orders where order_id in (:'order_1', :'order_2')),
  array[null, null]::uuid[], 'their orders stay, for nobody');
select is((select count(*)::int from analytics.refunds where refund_id in (:'refund_1', :'refund_2')
  and person_id is null), 2, 'their refunds stay, for nobody');
select is((select count(*)::int from analytics.pseudonyms
  where subject_id in (:'person_a', :'order_1', :'refund_1')), 0,
  'nothing leads to any of their random ids any more');
select is((select count(*)::int from analytics.pseudonyms where subject_id = :'vendor_a'), 1,
  'the vendor''s link stays');
select is(
  array[pg_temp.a(pg_temp.s('PERSON_SAVE_SQL'), :'sys',
          array[:'person_b', '2001-01-01T00:00:00Z', '2001-01-01T00:00:00Z', null, null, null]),
        pg_temp.a(pg_temp.s('LINKS_ADD_SQL'), :'sys',
          array['{9}', format('{%s}', :'hash_b'), 'user', :'person_b', null]),
        pg_temp.a(pg_temp.s('ORDER_SAVE_SQL'), :'sys', array[:'order_3', '2001-01-03T00:00:00Z',
          :'person_b', null, null, null, null, null, null, null, null, null, null]),
        pg_temp.a(pg_temp.s('LINKS_ADD_SQL'), :'sys',
          array['{7}', format('{%s}', :'hash_1'), 'order', :'order_3', null])],
  array['1', '1', '1', '1']::jsonb[], 'someone else, with an order of the 3rd');

-- Retention --------------------------------------------------------------------------------------------------
select is(
  array[pg_temp.a(pg_temp.s('PURGE_ERASED_SQL'), :'sys', array['2001-01-06T00:00:00Z', '3']),
        pg_temp.a(pg_temp.s('PURGE_ERASED_SQL'), :'sys', array['2001-01-06T00:00:00Z', '3'])],
  array['3', '1']::jsonb[], 'PURGE_ERASED_SQL: empty links past their time go, a batch at a time');
select is(pg_temp.a(pg_temp.s('PURGE_PEOPLE_SQL'), :'sys', array['2001-01-02T00:00:00Z', '500']),
  '0'::jsonb, 'PURGE_PEOPLE_SQL: a person with an order kept stays');
select is(
  array[pg_temp.a(pg_temp.s('PURGE_ORDERS_SQL'), :'sys', array['2001-01-02T00:00:00Z', '1']),
        pg_temp.a(pg_temp.s('PURGE_ORDERS_SQL'), :'sys', array['2001-01-02T00:00:00Z', '500'])],
  array['1', '1']::jsonb[], 'PURGE_ORDERS_SQL: orders past their time go, a batch at a time');
select is((select array_agg(order_id) from analytics.orders
  where order_id in (:'order_1', :'order_2', :'order_3')), array[:'order_3']::uuid[],
  'PURGE_ORDERS_SQL: the later order stays');
select is((select count(*)::int from analytics.refunds where order_id = :'order_1')
  + (select count(*)::int from analytics.over_cap where order_id = :'order_1'), 0,
  'their refunds and over-cap facts went with them');
select is(pg_temp.a(pg_temp.s('PURGE_REFUNDS_SQL'), :'sys', array['2001-01-02T00:00:00Z', '500']),
  '1'::jsonb, 'PURGE_REFUNDS_SQL: a booking''s refund past its time goes');
select is(jsonb_typeof(pg_temp.a(pg_temp.s('PURGE_VENDORS_SQL'), :'sys', array['1000000'])), 'number',
  'PURGE_VENDORS_SQL: runs');
select is((select count(*)::int from analytics.pseudonyms where subject_id = :'vendor_a'), 0,
  'PURGE_VENDORS_SQL: a vendor no order names is unlinked');
select is(
  array[pg_temp.a(pg_temp.s('PURGE_ORDERS_SQL'), :'sys', array['2001-01-04T00:00:00Z', '500']),
        pg_temp.a(pg_temp.s('PURGE_PEOPLE_SQL'), :'sys', array['2001-01-04T00:00:00Z', '500'])],
  array['1', '1']::jsonb[], 'PURGE_PEOPLE_SQL: with their last order gone, the person goes');
select is((select count(*)::int from analytics.pseudonyms
  where subject_id in (:'order_3', :'person_b')), 0, 'and so do the links to both');
-- The sdk's prune (postgresProcessed('analytics').prune; test/db.test.ts keeps the text equal).
select is(pg_temp.a('insert into analytics.processed_events (event_id, processed_at) values ($1, $2)', :'sys',
  array[:'event_1', '2001-01-01T00:00:00Z']), '1'::jsonb, 'an event handled long ago');
select is(pg_temp.a('with gone as (' || pg_temp.s('PROCESSED_PRUNE') || ')
  select * from gone where false', :'sys', array['7776000000']), '0'::jsonb,
  'processed_events prune: runs as the system');
select is((select count(*)::int from analytics.processed_events where event_id = :'event_1'), 0,
  'processed_events prune: event ids past 90 days go');

select * from finish();
rollback;
