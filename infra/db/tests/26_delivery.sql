-- delivery-service, step 10 (0026): provider_config, quotes, deliveries, provider_events,
-- idempotency, erasures. Shape, RLS (SELECT system or staff ops/owner, INSERT and UPDATE system,
-- no DELETE), who can reach the tables, the constraints the service relies on, and every statement
-- of services/delivery-service/src/db.ts run verbatim as svc_delivery_app with the context
-- withSystem sets (test/db.test.ts keeps each text equal to the one in src/db.ts). Parameters are
-- put in as untyped literals, as node-postgres sends them. Every row is added by this test (dated
-- 2001, so a database in use has none like them) and rolled back with it.
\ir helpers.psql
select plan(50);

\set q1 00000000-0000-7000-8000-00000000e001
\set q2 00000000-0000-7000-8000-00000000e002
\set q3 00000000-0000-7000-8000-00000000e003
\set d1 00000000-0000-7000-8000-00000000e101
\set d3 00000000-0000-7000-8000-00000000e105
\set o1 00000000-0000-7000-8000-00000000e201
\set o3 00000000-0000-7000-8000-00000000e204
\set u1 00000000-0000-7000-8000-00000000e301
\set addr '{"line1": "100 Main St", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 1A1", "country": "CA"}'

-- Runs `p_sql` as `p_role` (svc_delivery_app by default) with the context `p_ctx`, its $n replaced
-- by the n-th of `p_args` as a quoted literal (NULL for null). Returns the rows as a JSON array for
-- a statement with RETURNING or a select, otherwise the number of rows changed, or the error's
-- SQLSTATE as a JSON string. Role and context are cleared afterwards either way.
create function pg_temp.m(p_sql text, p_ctx jsonb, p_args text[] default '{}',
  p_role text default 'svc_delivery_app') returns jsonb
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
    execute format('set local role %I', p_role);
    perform set_config('app.actor_kind', coalesce(p_ctx ->> 'actor_kind', ''), true);
    perform set_config('app.staff_role', coalesce(p_ctx ->> 'staff_role', ''), true);
    if s ~* '^\s*select' or s ~* '\mreturning\M' then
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
  perform set_config('app.staff_role', '', true);
  return out;
end
$$;

\set sys '{"actor_kind": "system"}'
\set ops '{"actor_kind": "staff", "staff_role": "ops"}'
\set support '{"actor_kind": "staff", "staff_role": "support"}'
\set user_ctx '{"actor_kind": "user"}'
\set nobody '{}'

-- The statements of src/db.ts, verbatim (test/db.test.ts keeps them equal).
create temp table stmt (name text primary key, sql text not null);
insert into stmt values
  ('SET_ACTOR_SQL', $sql$select set_config('app.actor_kind', 'system', true)$sql$),
  ('CONFIGS_SQL', $sql$select provider, enabled, regions, priority from delivery.provider_config
  order by priority, provider$sql$),
  ('QUOTE_INSERT_SQL', $sql$insert into delivery.quotes (id, provider, provider_quote_id, pickup, dropoff, order_value_cents,
  ready_at, fee_cents, eta_at, expires_at, created_at)
  values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11)$sql$),
  ('QUOTE_SQL', $sql$select id, provider, provider_quote_id, pickup, dropoff, order_value_cents,
  ready_at, fee_cents, eta_at, expires_at, created_at from delivery.quotes where id = $1$sql$),
  ('DELIVERY_SQL', $sql$select id, order_id, provider, quote_id, book_key, status, provider_delivery_id,
  fee_cents, eta_at, tracking_url, courier_first_name, cancel_requested_at, created_at, updated_at from delivery.deliveries where id = $1$sql$),
  ('DELIVERY_LOCK_SQL', $sql$select id, order_id, provider, quote_id, book_key, status, provider_delivery_id,
  fee_cents, eta_at, tracking_url, courier_first_name, cancel_requested_at, created_at, updated_at from delivery.deliveries where id = $1
  for update$sql$),
  ('DELIVERY_FOR_ORDER_SQL', $sql$select id, order_id, provider, quote_id, book_key, status, provider_delivery_id,
  fee_cents, eta_at, tracking_url, courier_first_name, cancel_requested_at, created_at, updated_at from delivery.deliveries
  where order_id = $1 and status <> 'refused'$sql$),
  ('DELIVERY_REFUSED_FOR_ORDER_SQL', $sql$select id, order_id, provider, quote_id, book_key, status, provider_delivery_id,
  fee_cents, eta_at, tracking_url, courier_first_name, cancel_requested_at, created_at, updated_at from delivery.deliveries
  where order_id = $1 and status = 'refused' order by created_at desc limit 1$sql$),
  ('DELIVERY_FOR_QUOTE_SQL', $sql$select id, order_id, provider, quote_id, book_key, status, provider_delivery_id,
  fee_cents, eta_at, tracking_url, courier_first_name, cancel_requested_at, created_at, updated_at from delivery.deliveries
  where quote_id = $1 and status <> 'refused'$sql$),
  ('DELIVERY_BY_PROVIDER_SQL', $sql$select id, order_id, provider, quote_id, book_key, status, provider_delivery_id,
  fee_cents, eta_at, tracking_url, courier_first_name, cancel_requested_at, created_at, updated_at from delivery.deliveries
  where provider = $1 and provider_delivery_id = $2 for update$sql$),
  ('DELIVERIES_TO_POLL_SQL', $sql$select id, order_id, provider, quote_id, book_key, status, provider_delivery_id,
  fee_cents, eta_at, tracking_url, courier_first_name, cancel_requested_at, created_at, updated_at from delivery.deliveries
  where status in ('created', 'assigned', 'picked_up') and provider_delivery_id is not null
    and created_at >= $1
  order by updated_at limit $2$sql$),
  ('DELIVERY_INSERT_SQL', $sql$insert into delivery.deliveries (id, order_id, provider, quote_id, book_key, status, provider_delivery_id,
  fee_cents, eta_at, tracking_url, courier_first_name, cancel_requested_at, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$),
  ('DELIVERY_SAVE_SQL', $sql$update delivery.deliveries set status = $2,
  provider_delivery_id = $3, fee_cents = $4, eta_at = $5, tracking_url = $6,
  courier_first_name = $7, updated_at = $8, cancel_requested_at = $9
  where id = $1$sql$),
  ('PROVIDER_EVENT_SQL', $sql$insert into delivery.provider_events (provider,
  provider_event_id, delivery_id, type, status, at) values ($1, $2, $3, $4, $5, $6)
  on conflict (provider, provider_event_id) do nothing returning provider_event_id$sql$),
  ('KEY_LOCK_SQL', $sql$select pg_advisory_xact_lock(hashtextextended($1, 0))$sql$),
  ('KEYED_SQL', $sql$select request_hash, response from delivery.idempotency
  where method = $1 and idempotency_key = $2$sql$),
  ('KEYED_INSERT_SQL', $sql$insert into delivery.idempotency (method, idempotency_key,
  request_hash, response) values ($1, $2, $3, $4::jsonb)$sql$),
  ('SCRUB_SQL', $sql$update delivery.quotes q set pickup = null, dropoff = null
  where (q.pickup is not null or q.dropoff is not null) and q.expires_at <= $1
    and not exists (select 1 from delivery.deliveries d where d.quote_id = q.id
      and d.status = 'requested')
  returning q.id$sql$),
  ('ERASURE_INSERT_SQL', $sql$insert into delivery.erasures (user_id, closed_at)
  values ($1, $2) on conflict (user_id) do nothing$sql$),
  ('ERASURES_DUE_SQL', $sql$select e.user_id from delivery.erasures e
  where e.answered_at is null and not exists (select 1 from delivery.quotes q
    where q.created_at <= e.closed_at and (q.pickup is not null or q.dropoff is not null))
  order by e.closed_at limit 100$sql$),
  ('ERASURE_DONE_SQL', $sql$update delivery.erasures set answered_at = $2
  where user_id = $1 and answered_at is null$sql$);
create function pg_temp.s(p_name text) returns text language sql as
  $$ select sql from stmt where name = p_name $$;

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_class c
   where c.relnamespace = 'delivery'::regnamespace
     and c.relname in ('provider_config', 'quotes', 'deliveries', 'provider_events', 'idempotency',
       'erasures')
     and c.relkind = 'r'
     and pg_get_userbyid(c.relowner) = 'svc_delivery_owner'
     and c.relrowsecurity and c.relforcerowsecurity),
  6, 'six tables, owned by svc_delivery_owner, RLS enabled and forced');

-- Policies and privileges -------------------------------------------------------------------------
select results_eq(
  $$ select tablename::text collate "default", cmd::text collate "default" from pg_policies
     where schemaname = 'delivery' and tablename not in ('outbox', 'processed_events')
       and roles = array['svc_delivery_app']::name[] and permissive = 'PERMISSIVE'
     order by 1, 2 $$,
  $$ values ('deliveries', 'INSERT'), ('deliveries', 'SELECT'), ('deliveries', 'UPDATE'),
            ('erasures', 'INSERT'), ('erasures', 'SELECT'), ('erasures', 'UPDATE'),
            ('idempotency', 'INSERT'), ('idempotency', 'SELECT'),
            ('provider_config', 'INSERT'), ('provider_config', 'SELECT'), ('provider_config', 'UPDATE'),
            ('provider_events', 'INSERT'), ('provider_events', 'SELECT'),
            ('quotes', 'INSERT'), ('quotes', 'SELECT'), ('quotes', 'UPDATE') $$,
  'svc_delivery_app: exactly these policies, one per command, no DELETE');

select is(
  (select count(*)::int from pg_policies
   where schemaname = 'delivery' and tablename not in ('outbox', 'processed_events')
     and roles <> array['svc_delivery_app']::name[]),
  0, 'no other role has a policy on them');

select ok(
  (select bool_and(not has_table_privilege('svc_delivery_app', 'delivery.' || t, 'delete'))
   from unnest(array['provider_config', 'quotes', 'deliveries', 'provider_events', 'idempotency',
     'erasures']) t)
  and not has_table_privilege('svc_delivery_app', 'delivery.provider_events', 'update')
  and not has_table_privilege('svc_delivery_app', 'delivery.idempotency', 'update'),
  'no delete on any table; no update on provider_events or idempotency');

select ok(
  not has_table_privilege('svc_user_app', 'delivery.quotes', 'select')
  and not has_table_privilege('svc_orders_app', 'delivery.deliveries', 'select')
  and not has_table_privilege('anon', 'delivery.quotes', 'select')
  and not has_table_privilege('authenticated', 'delivery.deliveries', 'select'),
  'no other service role, anon or authenticated can read them');

-- The service's statements, verbatim ----------------------------------------------------------------
select is(jsonb_typeof(pg_temp.m(pg_temp.s('SET_ACTOR_SQL'), :'nobody')), 'array',
  'SET_ACTOR_SQL runs as svc_delivery_app');

select ok(
  pg_temp.m(pg_temp.s('CONFIGS_SQL'), :'sys')
    @> '[{"provider": "uber_direct", "enabled": true, "regions": null, "priority": 1}]'::jsonb,
  'Uber Direct is seeded, on everywhere');

select is(
  pg_temp.m(pg_temp.s('QUOTE_INSERT_SQL'), :'sys', array[:'q1', 'uber_direct', 'dqt_test1', :'addr',
    :'addr', '4250', '2001-01-01T12:10:00Z', '799', '2001-01-01T12:45:00Z', '2001-01-01T12:15:00Z',
    '2001-01-01T12:00:00Z']),
  '1'::jsonb, 'a quote is stored with both snapshots');

select is(
  pg_temp.m(pg_temp.s('QUOTE_INSERT_SQL'), :'sys', array[:'q2', 'uber_direct', 'dqt_test2', :'addr',
    :'addr', '4250', '2001-01-01T12:10:00Z', '860', '2001-01-01T12:50:00Z', '2001-01-01T12:15:00Z',
    '2001-01-01T12:00:00Z']),
  '1'::jsonb, 'a second quote');

select is(
  pg_temp.m(pg_temp.s('QUOTE_SQL'), :'sys', array[:'q1']) -> 0 -> 'dropoff' ->> 'line1',
  '100 Main St', 'QUOTE_SQL reads it back, the snapshot as JSON');

select is(
  pg_temp.m(pg_temp.s('QUOTE_INSERT_SQL'), :'sys', array['00000000-0000-7000-8000-00000000e009',
    'uber_direct', 'dqt_test9', null, :'addr', '1', '2001-01-01T12:10:00Z', '1',
    '2001-01-01T12:50:00Z', '2001-01-01T12:15:00Z', '2001-01-01T12:00:00Z']),
  '"23514"'::jsonb, 'snapshots are kept or cleared together');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_INSERT_SQL'), :'sys', array[:'d1', :'o1', 'uber_direct', :'q2',
    'book-key-1', 'requested', null, null, null, null, null, null, '2001-01-01T12:20:00Z',
    '2001-01-01T12:20:00Z']),
  '1'::jsonb, 'an order is reserved (requested)');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_INSERT_SQL'), :'sys', array['00000000-0000-7000-8000-00000000e102',
    :'o1', 'uber_direct', :'q1', 'book-key-2', 'requested', null, null, null, null, null, null,
    '2001-01-01T12:20:00Z', '2001-01-01T12:20:00Z']),
  '"23505"'::jsonb, 'one courier per order');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_INSERT_SQL'), :'sys', array['00000000-0000-7000-8000-00000000e103',
    '00000000-0000-7000-8000-00000000e202', 'uber_direct', :'q2', 'book-key-3', 'refused', null,
    null, null, null, null, null, '2001-01-01T12:20:00Z', '2001-01-01T12:20:00Z']),
  '1'::jsonb, 'a refused booking takes neither the order nor the quote');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_INSERT_SQL'), :'sys', array['00000000-0000-7000-8000-00000000e104',
    '00000000-0000-7000-8000-00000000e203', 'uber_direct', :'q1', 'book-key-4', 'created', null,
    null, null, null, null, null, '2001-01-01T12:20:00Z', '2001-01-01T12:20:00Z']),
  '"23514"'::jsonb, 'a booked delivery needs the provider id and the fee');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_FOR_ORDER_SQL'), :'sys', array[:'o1']) -> 0 ->> 'id',
  :'d1', 'DELIVERY_FOR_ORDER_SQL finds the order''s delivery');

select is(
  jsonb_build_array(
    pg_temp.m(pg_temp.s('DELIVERY_REFUSED_FOR_ORDER_SQL'), :'sys',
      array['00000000-0000-7000-8000-00000000e202']) -> 0 ->> 'id',
    pg_temp.m(pg_temp.s('DELIVERY_REFUSED_FOR_ORDER_SQL'), :'sys', array[:'o1'])),
  '["00000000-0000-7000-8000-00000000e103", []]'::jsonb,
  'DELIVERY_REFUSED_FOR_ORDER_SQL finds an order''s refused booking, and only that');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_FOR_QUOTE_SQL'), :'sys', array[:'q2']) -> 0 ->> 'id',
  :'d1', 'DELIVERY_FOR_QUOTE_SQL finds the quote''s, never the refused one');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_SAVE_SQL'), :'sys', array[:'d1', 'created', 'del_test1', '812',
    '2001-01-01T12:50:00Z', 'https://example.com/track', null, '2001-01-01T12:21:00Z',
    '2001-01-01T12:21:30Z']),
  '1'::jsonb, 'DELIVERY_SAVE_SQL records the booking and when a cancel was asked');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_SAVE_SQL'), :'sys', array[:'d1', 'created', 'del_test1', '812',
    null, 'http://example.com/track', null, '2001-01-01T12:21:00Z', null]),
  '"23514"'::jsonb, 'a tracking link must be https');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_SQL'), :'sys', array[:'d1']) -> 0 ->> 'fee_cents',
  '812', 'DELIVERY_SQL reads the booked fee');

select is(
  (pg_temp.m(pg_temp.s('DELIVERY_SQL'), :'sys', array[:'d1']) -> 0 ->> 'cancel_requested_at')::timestamptz,
  '2001-01-01T12:21:30Z'::timestamptz, 'DELIVERY_SQL reads when a cancel was asked');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_LOCK_SQL'), :'sys', array[:'d1']) -> 0 ->> 'status',
  'created', 'DELIVERY_LOCK_SQL reads it under a lock');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_BY_PROVIDER_SQL'), :'sys', array['uber_direct', 'del_test1'])
    -> 0 ->> 'id',
  :'d1', 'DELIVERY_BY_PROVIDER_SQL finds it by the provider''s id');

select is(
  pg_temp.m(pg_temp.s('DELIVERIES_TO_POLL_SQL'), :'sys', array['2001-01-01T12:00:00Z', '20'])
    -> 0 ->> 'id',
  :'d1', 'DELIVERIES_TO_POLL_SQL lists an unfinished booked delivery since a time (D-151)');

select is(
  pg_temp.m(pg_temp.s('DELIVERIES_TO_POLL_SQL'), :'sys', array['2001-01-01T12:30:00Z', '20']),
  '[]'::jsonb, 'DELIVERIES_TO_POLL_SQL leaves out one booked before the window');

select is(
  pg_temp.m(pg_temp.s('PROVIDER_EVENT_SQL'), :'sys', array['uber_direct', 'evt_test1', :'d1',
    'event.delivery_status', 'pickup', '2001-01-01T12:22:00Z']),
  '[{"provider_event_id": "evt_test1"}]'::jsonb, 'a provider event is recorded');

select is(
  pg_temp.m(pg_temp.s('PROVIDER_EVENT_SQL'), :'sys', array['uber_direct', 'evt_test1', :'d1',
    'event.delivery_status', 'pickup', '2001-01-01T12:22:01Z']),
  '[]'::jsonb, 'a redelivered event is recorded once');

select is(jsonb_typeof(pg_temp.m(pg_temp.s('KEY_LOCK_SQL'), :'sys', array['book:k-test'])),
  'array', 'KEY_LOCK_SQL takes the advisory lock');

select is(
  pg_temp.m(pg_temp.s('KEYED_INSERT_SQL'), :'sys', array['book', 'k-test-0001', repeat('a', 64),
    '{"deliveryId": "x"}']),
  '1'::jsonb, 'a keyed answer is kept');

select is(
  pg_temp.m(pg_temp.s('KEYED_SQL'), :'sys', array['book', 'k-test-0001']),
  format('[{"request_hash": "%s", "response": {"deliveryId": "x"}}]', repeat('a', 64))::jsonb,
  'KEYED_SQL reads it back');

select is(
  pg_temp.m(pg_temp.s('ERASURE_INSERT_SQL'), :'sys', array[:'u1', '2001-06-01T00:00:00Z']),
  '1'::jsonb, 'a closed user is recorded');

select is(
  pg_temp.m(pg_temp.s('ERASURE_INSERT_SQL'), :'sys', array[:'u1', '2001-07-01T00:00:00Z']),
  '0'::jsonb, 'once');

select is(
  pg_temp.m(pg_temp.s('QUOTE_INSERT_SQL'), :'sys', array[:'q3', 'uber_direct', 'dqt_test3', :'addr',
    :'addr', '4250', '2001-01-01T12:10:00Z', '870', '2001-01-01T12:50:00Z', '2001-01-01T12:15:00Z',
    '2001-01-01T12:00:00Z']),
  '1'::jsonb, 'a third quote');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_INSERT_SQL'), :'sys', array[:'d3', :'o3', 'uber_direct', :'q3',
    'book-key-5', 'requested', null, null, null, null, null, null, '2001-01-01T12:20:00Z',
    '2001-01-01T12:20:00Z']),
  '1'::jsonb, 'its booking''s outcome is unknown (requested)');

select is(
  (select jsonb_agg(x ->> 'id' order by x ->> 'id')
   from jsonb_array_elements(pg_temp.m(pg_temp.s('SCRUB_SQL'), :'sys',
     array['2001-01-02T00:00:00Z'])) x),
  jsonb_build_array(:'q1', :'q2'),
  'expired quotes lose their snapshots, the unbooked and the booked; the unresolved one keeps them');

select ok(
  not (pg_temp.m(pg_temp.s('ERASURES_DUE_SQL'), :'sys') @> format('[{"user_id": "%s"}]', :'u1')::jsonb),
  'an erasure waits while a snapshot from before the closing is held');

select is(
  pg_temp.m(pg_temp.s('DELIVERY_SAVE_SQL'), :'sys', array[:'d3', 'refused', null, null,
    null, null, null, '2001-01-01T13:00:00Z', null]),
  '1'::jsonb, 'the unresolved booking is settled (refused)');

select is(
  pg_temp.m(pg_temp.s('SCRUB_SQL'), :'sys', array['2001-01-02T00:00:00Z']),
  format('[{"id": "%s"}]', :'q3')::jsonb, 'then its quote loses its snapshots too');

select ok(
  pg_temp.m(pg_temp.s('ERASURES_DUE_SQL'), :'sys') @> format('[{"user_id": "%s"}]', :'u1')::jsonb,
  'the erasure is then due');

select is(
  pg_temp.m(pg_temp.s('ERASURE_DONE_SQL'), :'sys', array[:'u1', '2001-06-01T00:01:00Z']),
  '1'::jsonb, 'and answered');

select is(
  pg_temp.m(pg_temp.s('ERASURE_DONE_SQL'), :'sys', array[:'u1', '2001-06-01T00:02:00Z']),
  '0'::jsonb, 'once');

select is(
  pg_temp.m(pg_temp.s('QUOTE_SQL'), :'sys', array[:'q2']) -> 0 ->> 'fee_cents',
  '860', 'the fee stays after the snapshots go');

-- Other actors -----------------------------------------------------------------------------------
select is(
  pg_temp.m('select id from delivery.quotes where id in ($1, $2)', :'ops', array[:'q1', :'q2'])
    -> 0 ->> 'id',
  :'q1', 'ops staff read');

select is(
  pg_temp.m('select id from delivery.quotes where id in ($1, $2)', :'support', array[:'q1', :'q2']),
  '[]'::jsonb, 'support staff read nothing');

select is(
  pg_temp.m('select id from delivery.deliveries where id = $1', :'user_ctx', array[:'d1']),
  '[]'::jsonb, 'a user actor reads nothing');

select is(
  pg_temp.m('select id from delivery.deliveries where id = $1', :'nobody', array[:'d1']),
  '[]'::jsonb, 'no context reads nothing');

select is(
  pg_temp.m(pg_temp.s('ERASURE_INSERT_SQL'), :'ops', array['00000000-0000-7000-8000-00000000e302',
    '2001-06-01T00:00:00Z']),
  '"42501"'::jsonb, 'staff cannot write');

select is(
  pg_temp.m('delete from delivery.deliveries where id = $1', :'sys', array[:'d1']),
  '"42501"'::jsonb, 'nothing is deleted, even as system');

select is(
  pg_temp.m('select id from delivery.deliveries where id = $1', :'sys', array[:'d1'],
    'svc_user_app'),
  '"42501"'::jsonb, 'another service''s role is refused');

select * from finish();
