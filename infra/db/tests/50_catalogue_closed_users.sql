-- catalogue-quotes-service: the accounts it was told are closed (0050, D-212). Shape, RLS, who can
-- reach the table, and its two statements of services/catalogue-quotes-service/src/db.ts run
-- verbatim as svc_catalogue_app (test/db.test.ts keeps the texts equal): only the system marks an
-- account closed, nobody unmarks one, and that an account is closed shows to the system and to that
-- account's own actor (its own quote request asks), never to another customer, a vendor or staff.
-- How a request and a closing at the same moment settle, on real connections:
-- services/catalogue-quotes-service/test/integration/erasure.test.ts. Every row is rolled back.
\ir helpers.psql
select plan(19);

\set user_a 00000000-0000-7000-8000-0000000c5001
\set user_b 00000000-0000-7000-8000-0000000c5002
\set vendor 00000000-0000-7000-8000-0000000c5011
\set sys '{"actor_kind": "system"}'
\set as_a '{"actor_kind": "user", "user_id": "00000000-0000-7000-8000-0000000c5001"}'
\set as_b '{"actor_kind": "user", "user_id": "00000000-0000-7000-8000-0000000c5002"}'
\set nobody_known '{"actor_kind": "user"}'
\set ven '{"actor_kind": "vendor", "vendor_id": "00000000-0000-7000-8000-0000000c5011", "vendor_role": "owner", "vendor_status": "approved"}'
\set owner '{"actor_kind": "staff", "staff_role": "owner"}'

-- Runs `p_sql` as svc_catalogue_app with the context `p_ctx`: its rows as JSON, or the SQLSTATE.
create function pg_temp.q50(p_sql text, p_ctx jsonb, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
  k text;
begin
  begin
    execute 'set local role svc_catalogue_app';
    foreach k in array array['actor_kind', 'user_id', 'vendor_id', 'vendor_role', 'vendor_status',
                             'staff_role'] loop
      perform set_config('app.' || k, coalesce(p_ctx ->> k, ''), true);
    end loop;
    p_sql := replace(replace(p_sql, '$1', quote_literal(p[1])), '$2', quote_literal(p[2]));
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out;
  exception when others then
    out := to_jsonb(sqlstate::text);
  end;
  reset role;
  foreach k in array array['actor_kind', 'user_id', 'vendor_id', 'vendor_role', 'vendor_status',
                           'staff_role'] loop
    perform set_config('app.' || k, '', true);
  end loop;
  return out;
end
$$;

-- Shape ------------------------------------------------------------------------------------------
select ok(
  (select pg_get_userbyid(relowner) = 'svc_catalogue_owner' and relrowsecurity and relforcerowsecurity
   from pg_class where oid = 'catalogue.closed_users'::regclass),
  'closed_users: owned by svc_catalogue_owner, RLS enabled and forced');
select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod), attnotnull from pg_attribute
     where attrelid = 'catalogue.closed_users'::regclass and attnum > 0 and not attisdropped order by attnum $$,
  $$ values ('user_id', 'uuid', true), ('closed_at', 'timestamp with time zone', true) $$,
  'closed_users holds the user id and the time, nothing else');
select results_eq(
  $$ select cmd::text collate "default", roles::text collate "default", permissive::text collate "default"
     from pg_policies where schemaname = 'catalogue' and tablename = 'closed_users' order by 1 $$,
  $$ values ('INSERT', '{svc_catalogue_app}', 'PERMISSIVE'), ('SELECT', '{svc_catalogue_app}', 'PERMISSIVE') $$,
  'one policy to read, one to add, for svc_catalogue_app alone');
select is(
  (select string_agg(p, ',' order by p)
   from unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p
   where has_table_privilege('svc_catalogue_app', 'catalogue.closed_users', p)),
  'insert,select', 'svc_catalogue_app adds and reads; never changes or removes');
select is(
  (select count(*)::int
   from (select app_role as role from svc where app_role <> 'svc_catalogue_app'
         union all select owner_role from svc where owner_role <> 'svc_catalogue_owner'
         union all values ('anon'), ('authenticated'), ('service_role'), ('authenticator'),
                          ('svc_monitor_app')) r
   cross join unnest(array['select', 'insert', 'update', 'delete']) p
   where has_table_privilege(r.role, 'catalogue.closed_users', p)),
  0, 'no other service role, Supabase API role or the monitor has any right on it');

-- Marking an account closed ------------------------------------------------------------------------
select is(pg_temp.q50($sql$insert into catalogue.closed_users (user_id, closed_at) values ($1, $2)
  on conflict (user_id) do nothing returning user_id$sql$, :'as_a', array[:'user_a', '2026-12-23T10:00:00Z']),
  '"42501"'::jsonb, 'USER_CLOSE_SQL: not by the customer');
select is(pg_temp.q50($sql$insert into catalogue.closed_users (user_id, closed_at) values ($1, $2)
  on conflict (user_id) do nothing returning user_id$sql$, :'ven', array[:'user_a', '2026-12-23T10:00:00Z']),
  '"42501"'::jsonb, 'USER_CLOSE_SQL: nor a vendor');
select is(pg_temp.q50($sql$insert into catalogue.closed_users (user_id, closed_at) values ($1, $2)
  on conflict (user_id) do nothing returning user_id$sql$, :'owner', array[:'user_a', '2026-12-23T10:00:00Z']),
  '"42501"'::jsonb, 'USER_CLOSE_SQL: nor staff');
select is(pg_temp.q50($sql$insert into catalogue.closed_users (user_id, closed_at) values ($1, $2)
  on conflict (user_id) do nothing returning user_id$sql$, :'sys', array[:'user_a', '2026-12-23T10:00:00Z']),
  jsonb_build_array(jsonb_build_object('user_id', :'user_a')), 'USER_CLOSE_SQL: by the event consumer (system)');
select is(pg_temp.q50($sql$insert into catalogue.closed_users (user_id, closed_at) values ($1, $2)
  on conflict (user_id) do nothing returning user_id$sql$, :'sys', array[:'user_a', '2026-12-24T10:00:00Z']),
  '[]'::jsonb, 'USER_CLOSE_SQL: told twice, the first stands');

-- Who may see it -------------------------------------------------------------------------------------
select is(pg_temp.q50($sql$select exists (select 1 from catalogue.closed_users where user_id = $1) as closed$sql$, :'as_a', array[:'user_a', '']),
  '[{"closed": true}]'::jsonb, 'USER_CLOSED_SQL: the closed account''s own request learns it');
select is(pg_temp.q50($sql$select exists (select 1 from catalogue.closed_users where user_id = $1) as closed$sql$, :'as_b', array[:'user_a', '']),
  '[{"closed": false}]'::jsonb, 'USER_CLOSED_SQL: another customer never does');
select is(pg_temp.q50($sql$select exists (select 1 from catalogue.closed_users where user_id = $1) as closed$sql$, :'nobody_known', array[:'user_a', '']),
  '[{"closed": false}]'::jsonb, 'USER_CLOSED_SQL: nor a caller with no user id');
select is(pg_temp.q50($sql$select exists (select 1 from catalogue.closed_users where user_id = $1) as closed$sql$, :'ven', array[:'user_a', '']),
  '[{"closed": false}]'::jsonb, 'USER_CLOSED_SQL: nor a vendor');
select is(pg_temp.q50($sql$select exists (select 1 from catalogue.closed_users where user_id = $1) as closed$sql$, :'owner', array[:'user_a', '']),
  '[{"closed": false}]'::jsonb, 'USER_CLOSED_SQL: nor staff, the owner included');
select is(pg_temp.q50($sql$select exists (select 1 from catalogue.closed_users where user_id = $1) as closed$sql$, :'sys', array[:'user_a', '']),
  '[{"closed": true}]'::jsonb, 'USER_CLOSED_SQL: the system does');
select is(pg_temp.q50('select * from catalogue.closed_users', :'as_b', array['', '']),
  '[]'::jsonb, 'an open account sees no row at all');

-- Kept ---------------------------------------------------------------------------------------------
select is(pg_temp.try_as('svc_catalogue_app', :'sys', format('delete from catalogue.closed_users where user_id = %L', :'user_a')),
  '42501', 'never removed, even by the system');
select is(pg_temp.try_as('svc_catalogue_app', :'sys', format('update catalogue.closed_users set closed_at = now() where user_id = %L', :'user_a')),
  '42501', 'nor changed');

select * from finish();
rollback;
