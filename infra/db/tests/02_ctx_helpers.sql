-- The ctx helpers (docs/RLS_POLICIES.md, "Context helpers"): nothing set reads as NULL, so
-- policies fail closed; only the services' runtime roles may call them.
\ir helpers.psql
select plan(8);

-- First, before any helper call: a new session in which nothing was ever set.
select ok(
  ctx.actor_kind() is null and ctx.user_id() is null and ctx.vendor_id() is null
    and ctx.vendor_role() is null and ctx.vendor_status() is null and ctx.staff_role() is null,
  'settings never set in this session read NULL');

select is(
  pg_temp.as_actor('svc_orders_app', '{}',
    $$ select 1 where ctx.actor_kind() is null and ctx.user_id() is null and ctx.vendor_id() is null
         and ctx.vendor_role() is null and ctx.vendor_status() is null and ctx.staff_role() is null $$),
  'ok:1', 'settings set to empty strings read NULL');

select is(
  pg_temp.as_actor('svc_orders_app',
    '{"actor_kind": "vendor", "user_id": "00000000-0000-4000-8000-000000000001",
      "vendor_id": "00000000-0000-4000-8000-000000000002", "vendor_role": "manager",
      "vendor_status": "approved", "staff_role": "ops"}',
    $$ select 1 where ctx.actor_kind() = 'vendor'
         and ctx.user_id() = '00000000-0000-4000-8000-000000000001'::uuid
         and ctx.vendor_id() = '00000000-0000-4000-8000-000000000002'::uuid
         and ctx.vendor_role() = 'manager' and ctx.vendor_status() = 'approved'
         and ctx.staff_role() = 'ops' $$),
  'ok:1', 'each helper reads back what withActor set');

select is(
  pg_temp.as_actor('svc_orders_app', '{"user_id": "not-a-uuid"}', 'select ctx.user_id()'),
  '22P02', 'a malformed id is an error, never a match');

select is(
  (select count(*)::int from pg_proc where pronamespace = 'ctx'::regnamespace)
  + (select count(*)::int from pg_class where relnamespace = 'ctx'::regnamespace),
  6, 'ctx holds the six helper functions and no data');

select is(
  (select count(*)::int from svc cross join pg_proc p
   where p.pronamespace = 'ctx'::regnamespace and has_function_privilege(svc.app_role, p.oid, 'execute')),
  78, 'every runtime role can call every helper');

select is(
  (select count(*)::int
   from (values ('public'), ('anon'), ('authenticated'), ('service_role')) r(name)
   cross join pg_proc p
   where p.pronamespace = 'ctx'::regnamespace and has_function_privilege(r.name, p.oid, 'execute')),
  0, 'PUBLIC and Supabase''s API roles cannot call the helpers');

select is(
  (select count(*)::int from pg_proc
   where pronamespace = 'ctx'::regnamespace and not prosecdef and provolatile = 's'
     and proconfig is null and prolang = (select oid from pg_language where lanname = 'sql')),
  6, 'the helpers are plain SQL functions: STABLE, not SECURITY DEFINER, no settings of their own');

select * from finish();
rollback;
