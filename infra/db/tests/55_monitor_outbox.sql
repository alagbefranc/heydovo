-- What waits in the services' outboxes, for the monitor (0055, D-240): one function that says, for
-- each service, how many events wait and since when, and nothing else. Who may call it, that its
-- owner can read one column of each outbox and nothing more, and that it sees the rows although RLS
-- is forced. Every row here is one this test adds; what is there already is counted around, and one
-- snapshot for the whole test keeps out what services write meanwhile on a database in use. Opened
-- here, for this transaction only (staging is reached through a pooler, so nothing may stay set on
-- the session); the `begin` in helpers.psql then only warns that one is open.
begin isolation level repeatable read;
\ir helpers.psql
select plan(23);

-- Each schema's service, as its folder in services/ is called, with a number of its own, so a
-- service answered with another's rows cannot pass.
create temp table names (schema_name text primary key, service text, n int);
insert into names values
  ('users', 'user-service', 1), ('authsec', 'auth-security-service', 2),
  ('vendors', 'vendor-service', 3), ('catalogue', 'catalogue-quotes-service', 4),
  ('orders', 'order-booking-service', 5), ('wallet', 'wallet-payments-service', 6),
  ('delivery', 'delivery-service', 7), ('notify', 'notification-service', 8),
  ('reviews', 'reviews-disputes-service', 9), ('admin', 'admin-service', 10),
  ('messaging', 'messaging-gateway', 11), ('agent', 'agent-orchestrator', 12),
  ('analytics', 'analytics-service', 13);

-- The function --------------------------------------------------------------------------------------
select results_eq(
  $$ select p.oid::regprocedure::text collate "default", pg_get_function_result(p.oid) collate "default",
       pg_get_userbyid(p.proowner)::text collate "default", p.prosecdef, p.provolatile::text collate "default",
       l.lanname::text collate "default", array_to_string(p.proconfig, ';') collate "default"
     from pg_proc p join pg_language l on l.oid = p.prolang
     where p.pronamespace = 'monitor'::regnamespace $$,
  $$ values ('monitor.outbox_waiting()',
       'TABLE(service text, waiting integer, oldest timestamp with time zone)',
       'svc_monitor_owner', true, 's', 'sql', 'search_path=""') $$,
  'monitor holds one function: no argument, a name, a count and a time back; its owner''s rights, an empty search_path');

select is(
  (select count(*)::int from pg_class where relnamespace = 'monitor'::regnamespace),
  0, 'and no table, view or sequence');

select results_eq(
  $$ select r.rolname::text collate "default" from pg_roles r
     where not r.rolsuper and has_function_privilege(r.oid, 'monitor.outbox_waiting()', 'execute')
     order by 1 $$,
  $$ values ('svc_monitor_app'), ('svc_monitor_owner') $$,
  'only the monitor''s login may call it (and its owner, which cannot log in)');

select ok(
  not has_function_privilege('public', 'monitor.outbox_waiting()', 'execute')
  and not has_function_privilege('svc_monitor_app', 'monitor.outbox_waiting()', 'execute with grant option'),
  'PUBLIC may not, and the monitor''s login cannot pass it on');

-- (By its grants: Postgres' own pg_read_all_data, which Supabase's platform roles hold, may use every
-- schema; it may not call the function, as the test above shows.)
select results_eq(
  $$ select a.grantee::regrole::text collate "default", a.privilege_type collate "default"
     from pg_namespace n cross join aclexplode(n.nspacl) a where n.nspname = 'monitor' order by 1, 2 $$,
  $$ values ('svc_monitor_app', 'USAGE'), ('svc_monitor_owner', 'CREATE'), ('svc_monitor_owner', 'USAGE') $$,
  'the schema is given to no other role, and none but its owner can add to it');

-- Its owner -----------------------------------------------------------------------------------------
select ok(
  (select not rolcanlogin and not rolsuper and not rolbypassrls and not rolcreaterole
     and not rolcreatedb and not rolreplication and not rolinherit and rolconfig is null
   from pg_roles where rolname = 'svc_monitor_owner'),
  'the owner cannot log in, bypasses no RLS and creates no role or database');

select is(
  (select count(*)::int from pg_auth_members m join pg_roles r on r.oid = m.member
   where r.rolname = 'svc_monitor_owner'),
  0, 'it is a member of no role');

select is(
  (select count(*)::int from pg_roles r
   where not r.rolsuper and r.rolname not in ('postgres', 'svc_monitor_owner')
     and pg_has_role(r.oid, 'svc_monitor_owner', 'set')),
  0, 'only postgres (the migration runner) can switch into it: not the monitor''s login');

select results_eq(
  $$ select n.nspname::text collate "default", c.relname::text collate "default", a.attname::text collate "default"
     from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p', 'v', 'm', 'f') and a.attnum > 0 and not a.attisdropped
       and n.nspname not in ('pg_catalog', 'information_schema', 'extensions')
       and n.nspname !~ '^pg_(toast_)?temp_'
       and has_column_privilege('svc_monitor_owner', c.oid, a.attnum, 'select')
       and not has_column_privilege('public', c.oid, a.attnum, 'select')
     order by 1 $$,
  $$ select schema_name, 'outbox'::text, 'created_at'::text from svc order by 1 $$,
  'of all tables it can read one column: when an outbox row was written');

select is(
  (select count(*)::int from pg_class c
   where c.relkind in ('r', 'p', 'v', 'm', 'f') and c.relnamespace in (select schema_name::regnamespace from svc)
     and (has_table_privilege('svc_monitor_owner', c.oid, 'select, insert, update, delete, truncate, references, trigger')
       or has_any_column_privilege('svc_monitor_owner', c.oid, 'insert, update, references'))),
  0, 'it can change no table of a service');

select is(
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where (n.nspname in (select schema_name from svc) or n.nspname = 'ctx')
     and has_function_privilege('svc_monitor_owner', p.oid, 'execute')),
  0, 'nor call a service''s functions');

select results_eq(
  $$ select n.nspname::text collate "default" from pg_namespace n
     where has_schema_privilege('svc_monitor_owner', n.oid, 'usage') and n.nspname !~ '^pg_(toast_)?temp_'
       and not has_schema_privilege('public', n.oid, 'usage') order by 1 $$,
  $$ select x from (select schema_name as x from svc union all select 'monitor') s order by 1 $$,
  'it can look inside the service schemas and its own, nothing else');

select is(
  (select count(*)::int from svc where has_schema_privilege('svc_monitor_owner', schema_name, 'create')),
  0, 'and create in none of them');

select results_eq(
  $$ select schemaname::text collate "default", tablename::text collate "default", cmd::text collate "default",
       permissive::text collate "default", roles::text collate "default"
     from pg_policies where 'svc_monitor_owner' = any(roles) order by 1 $$,
  $$ select schema_name, 'outbox'::text, 'SELECT'::text, 'PERMISSIVE'::text, '{svc_monitor_owner}'::text
     from svc order by 1 $$,
  'one policy on each outbox lets it see the rows, for reading only');

-- What comes back -----------------------------------------------------------------------------------
-- As the monitor's login, exactly as ops-monitor asks (infra/workers/ops-monitor/src/index.ts).
create function pg_temp.waiting() returns table (service text, waiting int, oldest timestamptz)
language plpgsql as $$
begin
  set local role svc_monitor_app;
  return query select w.service, w.waiting, w.oldest from monitor.outbox_waiting() w;
  reset role;
end
$$;
create temp table before as select * from pg_temp.waiting();

select results_eq(
  $$ select service collate "default" from before order by 1 $$,
  $$ select service from names order by 1 $$,
  'every service with an outbox is there once, by its own name');

select ok(
  (select bool_and((waiting = 0) = (oldest is null)) from before),
  'an outbox with nothing waiting says 0 and no time');

-- Written by each service itself: as many as its number, the oldest on a day of its own in 2001.
do $write$
declare
  s record;
begin
  for s in select svc.schema_name, svc.app_role, names.n from svc join names using (schema_name) loop
    if pg_temp.as_actor(s.app_role, '{"actor_kind": "system"}', format(
      $$ insert into %I.outbox (id, type, envelope, created_at)
         select gen_random_uuid(), 'heydovo.test', '{"data": {"pickupCode": "0000"}}',
           make_timestamptz(2001, 1, %s, 0, 0, 0, 'UTC') + (i * interval '1 year')
         from generate_series(0, %s) i $$, s.schema_name, s.n, s.n - 1)) <> 'ok:' || s.n then
      raise exception 'could not write the outbox of %', s.schema_name;
    end if;
  end loop;
end
$write$;

select results_eq(
  $$ select w.service collate "default", w.waiting - b.waiting, w.oldest
     from pg_temp.waiting() w join before b using (service) order by 1 $$,
  $$ select service, n, make_timestamptz(2001, 1, n, 0, 0, 0, 'UTC') from names order by 1 $$,
  'each service''s own rows are counted, although RLS is forced, and the oldest is when it was written');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{"actor_kind": "system"}', format(
     $$ update %I.outbox set available_at = now() + interval '5 minutes', claimed_until = now(),
          attempts = attempts + 1, last_error = 'NO_ROUTE' where type = 'heydovo.test' $$, schema_name)) like 'ok:%'),
  13, 'a failed try puts every row back (packages/sdk)');
select results_eq(
  $$ select service collate "default", oldest from pg_temp.waiting() order by 1 $$,
  $$ select service, make_timestamptz(2001, 1, n, 0, 0, 0, 'UTC') from names order by 1 $$,
  'and does not make it younger');

-- Who is refused ------------------------------------------------------------------------------------
select is(
  (select string_agg(distinct pg_temp.as_actor(r, '{"actor_kind": "system"}', 'select * from monitor.outbox_waiting()'), ',')
   from (select app_role as r from svc union all select owner_role from svc
         union all select unnest(array['anon', 'authenticated', 'service_role', 'authenticator'])) x),
  '42501', 'no service, no owner role and none of Supabase''s API roles can call it');

select is(
  (select count(*)::int from svc cross join unnest(array['*', 'id', 'type', 'envelope', 'created_at', 'count(*)']) c
   where pg_temp.as_actor('svc_monitor_app', '{"actor_kind": "system"}',
     format('select %s from %I.outbox', c, schema_name)) = '42501'),
  78, 'the monitor''s login still cannot read an outbox itself, not even the one column');

select is(
  (select count(*)::int from svc cross join unnest(array['*', 'id', 'type', 'envelope', 'last_error']) c
   where pg_temp.as_actor('svc_monitor_owner', '{"actor_kind": "system"}',
     format('select %s from %I.outbox', c, schema_name)) = '42501'),
  65, 'nor can the function''s owner read an id, a type or what an event says');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor('svc_monitor_owner', '{"actor_kind": "system"}',
           format('delete from %I.outbox', schema_name)) = '42501'
     and pg_temp.as_actor('svc_monitor_owner', '{"actor_kind": "system"}',
           format('update %I.outbox set created_at = now()', schema_name)) = '42501'
     and pg_temp.as_actor('svc_monitor_owner', '{"actor_kind": "system"}',
           format('select 1 from %I.processed_events', schema_name)) = '42501'),
  13, 'or change one, or read another table');

select * from finish();
rollback;
