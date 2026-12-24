-- Service schemas, owner and runtime roles, and who can reach what (docs/RLS_POLICIES.md,
-- "Global rules"; docs/BUILD_PLAN.md step 3: each runtime role can only see its own schema and
-- cannot bypass RLS).
\ir helpers.psql
select plan(23);

select results_eq(
  $$ select n.nspname::text collate "default", pg_get_userbyid(n.nspowner)::text collate "default"
     from pg_namespace n join svc on n.nspname = svc.schema_name::name order by 1 $$,
  $$ select schema_name, owner_role from svc order by 1 $$,
  'every service schema exists and is owned by its owner role');

select is(
  (select count(*)::int from pg_roles r join svc on r.rolname = svc.owner_role
   where not r.rolcanlogin and not r.rolsuper and not r.rolbypassrls and not r.rolcreaterole
     and not r.rolcreatedb and not r.rolreplication and not r.rolinherit),
  13, 'owner roles cannot log in, are not superusers, cannot bypass RLS or create roles');

select is(
  (select count(*)::int from pg_roles r join svc on r.rolname = svc.app_role
   where r.rolcanlogin and not r.rolsuper and not r.rolbypassrls and not r.rolcreaterole
     and not r.rolcreatedb and not r.rolreplication and not r.rolinherit),
  13, 'runtime roles log in, are not superusers and are NOBYPASSRLS');

select is(
  (select count(*)::int from pg_auth_members m join pg_roles u on u.oid = m.member
   join svc on u.rolname in (svc.app_role, svc.owner_role)),
  0, 'service roles are members of no other role');

select is(
  (select count(*)::int from svc a cross join svc s
   where has_schema_privilege(a.app_role, s.schema_name, 'usage') <> (a.schema_name = s.schema_name)),
  0, 'each runtime role can use its own schema and no other service schema');

select is(
  (select count(*)::int from svc a cross join pg_namespace n
   where has_schema_privilege(a.app_role, n.oid, 'create')
     and n.nspname !~ '^pg_(toast_)?temp_'),
  0, 'runtime roles cannot create objects in any schema (session temp schemas aside)');

select is(
  (select count(*)::int from svc a cross join pg_namespace n
   where has_schema_privilege(a.app_role, n.oid, 'usage')
     and n.nspname !~ '^pg_(toast_)?temp_'
     and n.nspname::text not in (a.schema_name, 'ctx', 'extensions', 'public', 'pg_catalog', 'information_schema')),
  0, 'a runtime role can use only its own schema, ctx, extensions, public (empty) and the catalogs: not auth, storage, realtime, vault, the ledger or anything else');

select is(
  (select count(*)::int
   from (values ('public'), ('anon'), ('authenticated'), ('service_role'), ('authenticator')) r(name)
   cross join (select schema_name from svc union all select 'ctx' union all select 'migrations') s
   where has_schema_privilege(r.name, s.schema_name, 'usage')),
  0, 'PUBLIC and Supabase''s API roles (anon, authenticated, service_role) cannot use service schemas, ctx or the ledger');

select is(
  (select count(*)::int from svc a cross join svc s
   where a.owner_role <> s.owner_role
     and (has_schema_privilege(a.owner_role, s.schema_name, 'usage')
          or has_schema_privilege(a.owner_role, s.schema_name, 'create'))),
  0, 'an owner role has no rights on another service''s schema');

select results_eq(
  $$ select extname::text collate "default" from pg_extension
     where extnamespace = 'extensions'::regnamespace and extname in ('postgis', 'vector', 'pg_trgm')
     order by 1 $$,
  $$ values ('pg_trgm'), ('postgis'), ('vector') $$,
  'PostGIS, pgvector and pg_trgm are installed in the extensions schema');

select is(
  (select count(*)::int from svc
   where has_schema_privilege(app_role, 'extensions', 'usage')
     and has_schema_privilege(owner_role, 'extensions', 'usage')),
  13, 'service roles can use extension types and functions');

select is(
  (select count(*)::int from pg_class where relnamespace = 'public'::regnamespace)
  + (select count(*)::int from pg_proc where pronamespace = 'public'::regnamespace),
  0, 'the public schema stays empty (nothing for the Data API to expose)');

-- (SET ROLE is checked against the session's login role, so a test session cannot show this by
-- trying it; it follows from the role having no memberships, checked here.)
select is(
  (select count(*)::int from svc cross join pg_roles r
   where r.rolname <> svc.app_role and pg_has_role(svc.app_role, r.oid, 'set')),
  0, 'a runtime role cannot switch to any other role (its owner, postgres, service_role)');

select is(
  pg_temp.as_actor('svc_user_app', '{"actor_kind": "system"}', 'create table users.anything (id int)'),
  '42501', 'a runtime role cannot create tables, even in its own schema');

select is(
  (select count(*)::int from pg_roles r cross join svc
   where not r.rolsuper and r.rolname not in ('postgres', svc.app_role, svc.owner_role)
     and (pg_has_role(r.oid, svc.app_role, 'set') or pg_has_role(r.oid, svc.owner_role, 'set'))),
  0, 'only postgres (the migration runner) can switch into a service role; anon, authenticated, service_role and authenticator cannot');

select is(
  (select count(*)::int from pg_roles r join svc on r.rolname in (svc.app_role, svc.owner_role)
   where r.rolconfig is not null),
  0, 'no service role carries role-level settings (search_path, row_security, ...)');

-- What each service's own migrations will get: a table with its sequence, and a function, created
-- by the owner role (rolled back with the test).
do $probe$
declare
  s record;
begin
  for s in select schema_name, owner_role from svc loop
    execute format('set local role %I', s.owner_role);
    execute format('create table %I.heydovo_probe (id bigint generated always as identity primary key)', s.schema_name);
    execute format($f$create function %I.heydovo_probe() returns int language sql as 'select 1'$f$, s.schema_name);
    reset role;
  end loop;
end
$probe$;

select is(
  (select count(*)::int from svc
   where (select bool_and(has_table_privilege(app_role, format('%I.heydovo_probe', schema_name), p))
          from unnest(array['select', 'insert', 'update', 'delete']) p)
     and not (select bool_or(has_table_privilege(app_role, format('%I.heydovo_probe', schema_name), p))
              from unnest(array['truncate', 'references', 'trigger']) p)),
  13, 'a new table gives the runtime role select, insert, update and delete, never truncate, references or trigger');

select is(
  (select count(*)::int from svc
   where has_sequence_privilege(app_role, pg_get_serial_sequence(format('%I.heydovo_probe', schema_name), 'id'), 'usage')
     and has_sequence_privilege(app_role, pg_get_serial_sequence(format('%I.heydovo_probe', schema_name), 'id'), 'select')
     and not has_sequence_privilege(app_role, pg_get_serial_sequence(format('%I.heydovo_probe', schema_name), 'id'), 'update')),
  13, 'a new table''s sequence can be used by the runtime role (inserts work), not reset');

select is(
  (select count(*)::int from svc
   cross join (values ('public'), ('anon'), ('authenticated'), ('service_role')) r(name)
   where has_function_privilege(svc.app_role, format('%I.heydovo_probe()', schema_name), 'execute')
      or has_function_privilege(r.name, format('%I.heydovo_probe()', schema_name), 'execute')),
  0, 'a new function is executable by no one until it is granted by name');

select is(
  (select count(*)::int from pg_publication_tables
   where pubname = 'supabase_realtime' and schemaname in (select schema_name from svc)
     and not (schemaname = 'notify' and tablename = 'vendor_inbox')),
  0, 'no service table is published to Supabase Realtime (only notify.vendor_inbox, at step 17)');

-- D-059: nobody added an extension (before 4.0.1 supautils let any role create the ones on its list). Runs
-- with every staging database run; daily from the monitoring Worker once it exists. The expected
-- set: Supabase's defaults, ours (0001) and pgTAP while testing.
select is(
  (select coalesce(string_agg(extname, ', ' order by extname), '') from pg_extension
   where extname not in ('plpgsql', 'pg_stat_statements', 'pgcrypto', 'uuid-ossp', 'supabase_vault',
                         'pg_graphql', 'postgis', 'vector', 'pg_trgm', 'pgtap')),
  '', 'no extension beyond the expected list is installed');

-- Before 4.0.1, Supabase's supautils ran CREATE and DROP EXTENSION for its listed extensions as its
-- superuser, for any role (docs/OPEN_ITEMS.md, "Database"). heydovo-staging has 4.0.1, so there both
-- tests must pass; the pinned test image (scripts/db-test.sh) has 4.0.0, where the gap is known. The
-- TODO ends by itself with an image that has 4.0.1, and excuses no existing database (db-test.sh
-- --existing fails on it). An unknown version is held to passing.
create extension if not exists seg with schema extensions;
select todo('supautils before 4.0.1 lets any role create and drop its listed extensions (docs/OPEN_ITEMS.md)', 2)
where string_to_array(substring(current_setting('supautils.version', true) from '^\d+\.\d+\.\d+'), '.')::int[] < array[4, 0, 1];
select is(
  pg_temp.try_as('svc_user_app', '{"actor_kind": "system"}', 'drop extension seg'),
  '42501', 'a runtime role cannot drop an extension (with CASCADE it could remove other services'' PostGIS or vector columns)');
select is(
  pg_temp.try_as('svc_user_app', '{"actor_kind": "system"}', 'create extension hstore with schema extensions'),
  '42501', 'a runtime role cannot create an extension');

select * from finish();
rollback;
