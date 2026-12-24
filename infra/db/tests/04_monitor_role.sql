-- The monitoring role (D-061): it can log in and read the catalogs the daily check needs, and
-- nothing else but call one function that counts what waits (0055, D-240; 55_monitor_outbox.sql).
\ir helpers.psql
select plan(9);

select ok(
  (select rolcanlogin and not rolsuper and not rolbypassrls and not rolcreaterole and not rolcreatedb
     and not rolreplication and not rolinherit and rolconfig is null
   from pg_roles where rolname = 'svc_monitor_app'),
  'svc_monitor_app logs in, bypasses no RLS, creates no role or database and carries no settings');

select is(
  (select count(*)::int from pg_auth_members m join pg_roles r on r.oid = m.member
   where r.rolname = 'svc_monitor_app'),
  0, 'it is a member of no role');

select is(
  (select count(*)::int from pg_roles r
   where not r.rolsuper and r.rolname not in ('postgres', 'svc_monitor_app')
     and pg_has_role(r.oid, 'svc_monitor_app', 'set')),
  0, 'only postgres (the migration runner) can switch into it');

select is(
  (select count(*)::int from svc
   where has_schema_privilege('svc_monitor_app', svc.schema_name, 'usage')
      or has_schema_privilege('svc_monitor_app', svc.schema_name, 'create')),
  0, 'it cannot use or create in any service schema');

select ok(
  not has_schema_privilege('svc_monitor_app', 'ctx', 'usage'),
  'it cannot call the ctx helpers');

select is(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname in (select schema_name from svc) and c.relowner = 'svc_monitor_app'::regrole),
  0, 'it owns nothing');

select is(
  pg_temp.as_actor('svc_monitor_app', '{}', 'create table public.probe (id int)'),
  '42501', 'it cannot create anything in public');

select is(
  pg_temp.as_actor('svc_monitor_app', '{}', 'select * from users.outbox'),
  '42501', 'it cannot read a service table');

select alike(
  pg_temp.as_actor('svc_monitor_app', '{}',
    $$select extname from pg_extension union all
      select relname from pg_class where relnamespace = 'public'::regnamespace union all
      select proname from pg_proc where pronamespace = 'public'::regnamespace$$),
  'ok:%', 'it can read what the daily check reads: extensions and the public schema');

select * from finish();
rollback;
