-- The outbox and processed_events tables in every service schema (docs/RLS_POLICIES.md, "Outbox
-- and consumer dedupe"): shape as packages/sdk queries it, RLS forced, and the policies in action.
-- Also docs/BUILD_PLAN.md step 3: a runtime role gets zero rows without context, and cannot reach
-- another service's tables. Every statement touches only rows this test adds (type
-- 'heydovo.test', or the event id below), so it can run on a database in use.
\ir helpers.psql
select plan(33);

\set probe_event 00000000-0000-4000-8000-00000000e1e1

-- Shape -----------------------------------------------------------------------------------------
select is(
  (select count(*)::int from svc cross join (values ('outbox'), ('processed_events')) t(name)
   join pg_class c on c.oid = to_regclass(format('%I.%I', svc.schema_name, t.name))
   where pg_get_userbyid(c.relowner) = svc.owner_role and c.relrowsecurity and c.relforcerowsecurity),
  26, 'every schema has outbox and processed_events, owned by its owner role, RLS enabled and forced');

select is(
  (select count(*)::int from svc
   cross join (values ('id', 'uuid', true), ('type', 'text', true), ('envelope', 'jsonb', true),
                      ('created_at', 'timestamp with time zone', true),
                      ('available_at', 'timestamp with time zone', true),
                      ('claimed_until', 'timestamp with time zone', false),
                      ('attempts', 'integer', true), ('last_error', 'text', false)) e(col, typ, nn)
   join pg_attribute a on a.attrelid = to_regclass(format('%I.outbox', svc.schema_name))
     and a.attname = e.col and format_type(a.atttypid, a.atttypmod) = e.typ and a.attnotnull = e.nn),
  104, 'outbox columns match packages/sdk (outboxMigrationSql)');

select is(
  (select count(*)::int from svc
   cross join (values ('event_id', 'uuid', true),
                      ('processed_at', 'timestamp with time zone', true)) e(col, typ, nn)
   join pg_attribute a on a.attrelid = to_regclass(format('%I.processed_events', svc.schema_name))
     and a.attname = e.col and format_type(a.atttypid, a.atttypmod) = e.typ and a.attnotnull = e.nn),
  26, 'processed_events columns match packages/sdk');

select is(
  (select count(*)::int from svc join pg_attribute a
     on a.attrelid in (to_regclass(format('%I.outbox', svc.schema_name)),
                       to_regclass(format('%I.processed_events', svc.schema_name)))
   where a.attnum > 0 and not a.attisdropped),
  130, 'no columns beyond the ones packages/sdk knows (8 + 2 per schema)');

select is(
  (select count(*)::int from svc
   cross join (values ('outbox', 'outbox_due', 'available_at'),
                      ('processed_events', 'processed_events_age', 'processed_at')) e(tbl, idx, col)
   join pg_indexes i on i.schemaname = svc.schema_name and i.tablename = e.tbl
     and i.indexname = e.idx and i.indexdef like '%(' || e.col || ')%'),
  26, 'the due-time and retention indexes are in place');

select is(
  (select count(*)::int from pg_policies p join svc on p.schemaname = svc.schema_name
   join (values ('outbox', 'outbox_insert', 'INSERT'), ('outbox', 'outbox_select', 'SELECT'),
                ('outbox', 'outbox_update', 'UPDATE'), ('outbox', 'outbox_delete', 'DELETE'),
                ('processed_events', 'processed_select', 'SELECT'),
                ('processed_events', 'processed_insert', 'INSERT'),
                ('processed_events', 'processed_delete', 'DELETE')) e(tbl, pol, cmd)
     on p.tablename = e.tbl and p.policyname = e.pol and p.cmd = e.cmd
   where p.permissive = 'PERMISSIVE' and p.roles = array[svc.app_role]::name[]),
  91, 'seven policies per schema, one per command, each for that schema''s runtime role only');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname in (select schema_name from svc) and p.tablename in ('outbox', 'processed_events')
     and not (p.tablename = 'outbox' and p.roles = array['svc_monitor_owner']::name[])),
  91, 'no other policies on outbox and processed_events, but the monitor''s own (0055; 55_monitor_outbox.sql checks it)');

select is(
  (select count(*)::int from svc
   where (select bool_and(has_table_privilege(app_role, format('%I.outbox', schema_name), p))
          from unnest(array['select', 'insert', 'update', 'delete']) p)
     and not (select bool_or(has_table_privilege(app_role, format('%I.outbox', schema_name), p))
              from unnest(array['truncate', 'references', 'trigger']) p)
     and (select bool_and(has_table_privilege(app_role, format('%I.processed_events', schema_name), p))
          from unnest(array['select', 'insert', 'delete']) p)
     and not (select bool_or(has_table_privilege(app_role, format('%I.processed_events', schema_name), p))
              from unnest(array['update', 'truncate', 'references', 'trigger']) p)),
  13, 'runtime roles: outbox DML; processed_events select, insert and delete; never truncate, nor update processed events');

-- No context: nothing ------------------------------------------------------------------------------
select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{"actor_kind": "system"}',
     format($$ insert into %I.outbox (id, type, envelope) values (gen_random_uuid(), 'heydovo.test', '{}') $$, schema_name)) = 'ok:1'),
  13, 'the publisher (system) can write the outbox');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{}', format($$ select 1 from %I.outbox where type = 'heydovo.test' $$, schema_name)) = 'ok:0'),
  13, 'no context: zero outbox rows, though rows exist');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{}',
     format($$ insert into %I.outbox (id, type, envelope) values (gen_random_uuid(), 'heydovo.test', '{}') $$, schema_name)) = '42501'),
  13, 'no context: outbox insert rejected');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{}', format($$ update %I.outbox set attempts = attempts + 1 where type = 'heydovo.test' $$, schema_name)) = 'ok:0'
     and pg_temp.as_actor(app_role, '{}', format($$ delete from %I.outbox where type = 'heydovo.test' $$, schema_name)) = 'ok:0'),
  13, 'no context: outbox update and delete touch nothing');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{"actor_kind": "anyone"}',
     format($$ insert into %I.outbox (id, type, envelope) values (gen_random_uuid(), 'heydovo.test', '{}') $$, schema_name)) = '42501'),
  13, 'an unknown actor kind cannot write the outbox');

-- Request actors write, never read -----------------------------------------------------------------
select is(
  (select count(*)::int from svc cross join (values ('user'), ('vendor'), ('staff')) k(kind)
   where pg_temp.as_actor(app_role, jsonb_build_object('actor_kind', k.kind),
     format($$ insert into %I.outbox (id, type, envelope) values (gen_random_uuid(), 'heydovo.test', '{}') $$, schema_name)) = 'ok:1'),
  39, 'user, vendor and staff actors can add an event in their own transaction');

select is(
  (select count(*)::int from svc cross join (values ('user'), ('vendor'), ('staff')) k(kind)
   where pg_temp.as_actor(app_role, jsonb_build_object('actor_kind', k.kind),
     format($$ select 1 from %I.outbox where type = 'heydovo.test' $$, schema_name)) = 'ok:0'),
  39, 'user, vendor and staff actors cannot read the outbox (rows may carry a pickup code)');

select is(
  (select count(*)::int from svc cross join (values ('user'), ('vendor'), ('staff')) k(kind)
   where pg_temp.as_actor(app_role, jsonb_build_object('actor_kind', k.kind),
     format($$ insert into %I.outbox (id, type, envelope) values (gen_random_uuid(), 'heydovo.test', '{}') returning envelope $$, schema_name)) = '42501'),
  39, 'nor read it back through RETURNING');

select is(
  (select count(*)::int from svc cross join (values ('user'), ('vendor'), ('staff')) k(kind)
   where pg_temp.as_actor(app_role, jsonb_build_object('actor_kind', k.kind),
           format($$ update %I.outbox set attempts = 9 where type = 'heydovo.test' $$, schema_name)) = 'ok:0'
     and pg_temp.as_actor(app_role, jsonb_build_object('actor_kind', k.kind),
           format($$ delete from %I.outbox where type = 'heydovo.test' $$, schema_name)) = 'ok:0'),
  39, 'user, vendor and staff actors cannot change or delete outbox rows');

-- The publisher (system), with packages/sdk's own statements ----------------------------------------
select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{"actor_kind": "system"}',
     format($$ select 1 from %I.outbox where type = 'heydovo.test' $$, schema_name)) = 'ok:4'),
  13, 'system reads every outbox row (one from system, three from request actors)');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{"actor_kind": "system"}', format(
     $$ update %1$I.outbox set claimed_until = now() + (30000 * interval '1 millisecond'), attempts = attempts + 1
        where id in (
          select id from %1$I.outbox
          where available_at <= now() and (claimed_until is null or claimed_until < now())
            and type = 'heydovo.test'
          order by attempts, id limit 10
          for update skip locked)
        returning id, envelope, attempts $$, schema_name)) = 'ok:4'),
  13, 'system claims due rows the way flushOutbox does (skip locked, a lease)');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{"actor_kind": "system"}', format(
     $$ update %1$I.outbox set claimed_until = null, attempts = attempts - 1
        where id = any(array(select id from %1$I.outbox where type = 'heydovo.test' and attempts = 1)) $$, schema_name)) = 'ok:4'
     and pg_temp.as_actor(app_role, '{"actor_kind": "system"}', format(
     $$ update %1$I.outbox set claimed_until = null, last_error = 'TEST', available_at = now() + (1000 * interval '1 millisecond')
        where id = any(array(select id from %1$I.outbox where type = 'heydovo.test')) $$, schema_name)) = 'ok:4'
     and pg_temp.as_actor(app_role, '{"actor_kind": "system"}', format(
     $$ delete from %1$I.outbox where id = any(array(select id from %1$I.outbox where type = 'heydovo.test')) $$, schema_name)) = 'ok:4'),
  13, 'system hands claimed rows back, puts failed ones back and deletes sent ones');

-- processed_events: system only -----------------------------------------------------------------------
select is(
  (select count(*)::int from svc cross join (values ('user'), ('vendor'), ('staff'), ('')) k(kind)
   where pg_temp.as_actor(app_role, jsonb_build_object('actor_kind', k.kind),
     format('insert into %I.processed_events (event_id) values (%L)', schema_name, :'probe_event')) = '42501'),
  52, 'only system records a processed event (user, vendor, staff and no context are rejected)');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{"actor_kind": "system"}',
     format('insert into %I.processed_events (event_id) values (%L) on conflict (event_id) do nothing returning event_id', schema_name, :'probe_event')) = 'ok:1'),
  13, 'a consumer (system) records a processed event the way packages/sdk does');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{"actor_kind": "system"}',
     format('insert into %I.processed_events (event_id) values (%L) on conflict (event_id) do nothing returning event_id', schema_name, :'probe_event')) = 'ok:0'),
  13, 'the same event a second time is recognised (nothing inserted)');

select is(
  (select count(*)::int from svc cross join (values ('user'), ('vendor'), ('staff'), ('')) k(kind)
   where pg_temp.as_actor(app_role, jsonb_build_object('actor_kind', k.kind),
           format('select 1 from %I.processed_events where event_id = %L', schema_name, :'probe_event')) = 'ok:0'
     and pg_temp.as_actor(app_role, jsonb_build_object('actor_kind', k.kind),
           format('delete from %I.processed_events where event_id = %L', schema_name, :'probe_event')) = 'ok:0'),
  52, 'only system reads or deletes processed events');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{"actor_kind": "system"}',
     format('update %I.processed_events set processed_at = now() where event_id = %L', schema_name, :'probe_event')) = '42501'),
  13, 'processed events are never updated, even by system');

select is(
  (select count(*)::int from svc
   where pg_temp.as_actor(app_role, '{"actor_kind": "system"}',
           format('select 1 from %I.processed_events where event_id = %L', schema_name, :'probe_event')) = 'ok:1'
     and pg_temp.as_actor(app_role, '{"actor_kind": "system"}',
           format($$ delete from %I.processed_events where processed_at < now() + interval '1 minute' and event_id = %L returning event_id $$, schema_name, :'probe_event')) = 'ok:1'),
  13, 'system reads processed events and deletes old ones (retention)');

-- Boundaries ----------------------------------------------------------------------------------------
select is(
  (select count(*)::int from svc a cross join svc s
   where a.schema_name <> s.schema_name
     and pg_temp.as_actor(a.app_role, '{"actor_kind": "system"}', format('select 1 from %I.outbox', s.schema_name)) = '42501'
     and pg_temp.try_as(a.app_role, '{"actor_kind": "system"}',
       format($$ insert into %I.outbox (id, type, envelope) values (gen_random_uuid(), 'heydovo.test', '{}') $$, s.schema_name)) = '42501'),
  156, 'no runtime role can read or write another service''s tables, even as system');

select is(
  (select count(*)::int from svc cross join (values ('service_role'), ('anon'), ('authenticated')) r(name)
   where pg_temp.as_actor(r.name, '{"actor_kind": "system"}', format('select 1 from %I.outbox', schema_name)) = '42501'),
  39, 'Supabase''s API roles cannot read service tables (service_role bypasses RLS, so this is the only wall)');

select is(
  (select count(*)::int from svc
   where pg_temp.try_as(app_role, '{"actor_kind": "system"}', format('alter table %I.outbox disable row level security', schema_name)) = '42501'
     and pg_temp.try_as(app_role, '{"actor_kind": "system"}', format('alter table %I.outbox no force row level security', schema_name)) = '42501'
     and pg_temp.try_as(app_role, '{"actor_kind": "system"}', format('drop policy outbox_select on %I.outbox', schema_name)) = '42501'),
  13, 'a runtime role cannot switch RLS off or drop a policy');

select is(
  (select count(*)::int from svc
   where pg_temp.try_as(app_role, '{"actor_kind": "system"}', format('truncate %I.outbox', schema_name)) = '42501'),
  13, 'a runtime role cannot truncate');

select is(
  (select count(*)::int from svc
   where pg_temp.try_as(app_role, '{"actor_kind": "system"}',
     format($$ create policy heydovo_probe on %I.outbox for select using (true) $$, schema_name)) = '42501'),
  13, 'a runtime role cannot add a policy');

-- Context is per transaction: a value set with set_config(..., true) and rolled back leaves
-- nothing. (Across a commit: checked by scripts/db-test.sh.)
savepoint before_context;
select is(set_config('app.actor_kind', 'system', true), 'system', 'a context can be set inside a savepoint');
rollback to savepoint before_context;
select ok(ctx.actor_kind() is null, 'a rolled-back context leaves nothing behind');

select * from finish();
rollback;
