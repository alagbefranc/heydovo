-- auth-security slice 1b (0007, D-083, D-084): staff_session_seen, vendor_status_cache and
-- staff_roles_audit. Shape, RLS (authsec.* is system only, docs/RLS_POLICIES.md), the audit table
-- being append-only, the constraints, and the exact statements src/db.ts sends (run verbatim as
-- svc_auth_app with the context withSystemActor sets; test/db.test.ts checks each text is the one
-- in src/db.ts). Every row is added by this test (probe ids below) and rolled back with it, and
-- every assertion on rows is filtered to them, so it can run on a database in use (--existing).
-- The whole file is one transaction, so now() is the same everywhere in it: "idle" rows are
-- written with an explicit older last_seen_at. The idle rule (src/db.ts STAFF_SEEN_SQL) depends
-- only on the later of last_seen_at and the session's 2FA time, so a re-authentication passes and
-- retention never changes an answer.
\ir helpers.psql
select plan(55);

\set probe_session_new 00000000-0000-4000-8000-00000000c001
\set probe_session_fresh 00000000-0000-4000-8000-00000000c002
\set probe_session_stale 00000000-0000-4000-8000-00000000c003
\set probe_session_late 00000000-0000-4000-8000-00000000c004
\set probe_session_other 00000000-0000-4000-8000-00000000c005
\set probe_session_older 00000000-0000-4000-8000-00000000c006
\set probe_user 00000000-0000-4000-8000-00000000c010
\set probe_other_user 00000000-0000-4000-8000-00000000c011
\set probe_vendor 00000000-0000-7000-8000-00000000c020
\set probe_vendor_unknown 00000000-0000-7000-8000-00000000c021
\set probe_event 00000000-0000-7000-8000-00000000c030
\set probe_audit 00000000-0000-4000-8000-00000000c040

create temp table slice1b (name text primary key);
insert into slice1b values ('staff_session_seen'), ('vendor_status_cache'), ('staff_roles_audit');

-- Runs `p_sql` as svc_auth_app with actor kind `p_kind` (as withSystemActor does) and returns its
-- rows as a JSON array, or the SQLSTATE as a JSON string. The statement is wrapped in a CTE, so an
-- INSERT or DELETE ... RETURNING works too; parameters are passed with EXECUTE ... USING, so the
-- statement's text is used as it is. One helper per parameter list.
create function pg_temp.seen_rows(p_sql text, p_kind text, a uuid, b uuid, c timestamptz, d int)
returns jsonb language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using a, b, c, d;
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

create function pg_temp.retention_rows(p_sql text, p_kind text, a int, b int)
returns jsonb language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using a, b;
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

create function pg_temp.status_rows(p_sql text, p_kind text, a uuid)
returns jsonb language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using a;
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- Shape -----------------------------------------------------------------------------------------
select is(
  (select count(*)::int from slice1b
   join pg_class c on c.oid = to_regclass(format('authsec.%I', slice1b.name))
   where pg_get_userbyid(c.relowner) = 'svc_auth_owner' and c.relrowsecurity and c.relforcerowsecurity),
  3, 'the three tables exist in authsec, owned by svc_auth_owner, RLS enabled and forced');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = 'authsec.staff_session_seen'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('session_id', 'uuid', true), ('auth_user_id', 'uuid', true),
            ('last_seen_at', 'timestamp with time zone', true) $$,
  'staff_session_seen: session id, sign-in, last seen; nothing else');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = 'authsec.vendor_status_cache'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('vendor_id', 'uuid', true), ('status', 'text', true),
            ('status_at', 'timestamp with time zone', true), ('event_id', 'uuid', true) $$,
  'vendor_status_cache: vendor, status, the event''s time and id');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = 'authsec.staff_roles_audit'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('id', 'uuid', true), ('at', 'timestamp with time zone', true),
            ('change', 'text', true), ('role', 'text', false), ('previous_role', 'text', false),
            ('user_id_hash', 'text', true), ('run_id', 'text', true) $$,
  'staff_roles_audit has exactly the shape the staff-records workflow writes (no email, no user id)');

-- Primary keys: one column each, read by position (indkey is an int2vector, subscripts from 0).
select is(
  (select count(*)::int
   from (values ('authsec.staff_session_seen'::regclass, 'session_id'),
                ('authsec.vendor_status_cache'::regclass, 'vendor_id'),
                ('authsec.staff_roles_audit'::regclass, 'id')) t(rel, col)
   where exists (
     select 1 from pg_index i
     join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
     where i.indrelid = t.rel and i.indisprimary and i.indnatts = 1 and a.attname = t.col)),
  3, 'primary keys: session_id, vendor_id and id, one column each');

select ok(
  (select coalesce(bool_or(true), false)
   from pg_index i
   join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
   where i.indrelid = 'authsec.staff_session_seen'::regclass and not i.indisprimary
     and i.indnatts = 1 and a.attname = 'last_seen_at'),
  'staff_session_seen is indexed by last_seen_at (the retention function)');

-- Policies and privileges -------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec' and p.tablename in ('staff_session_seen', 'vendor_status_cache')
     and p.cmd = 'ALL' and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
     and p.qual like '%actor_kind()%''system''%' and p.with_check like '%actor_kind()%''system''%'),
  2, 'staff_session_seen and vendor_status_cache: one policy each, svc_auth_app as system');

select results_eq(
  $$ select p.cmd::text collate "default", p.roles::text collate "default",
            coalesce(p.qual like '%actor_kind()%''system''%', false),
            coalesce(p.with_check like '%actor_kind()%''system''%', false)
     from pg_policies p
     where p.schemaname = 'authsec' and p.tablename = 'staff_roles_audit'
     order by p.cmd, p.roles::text $$,
  $$ values ('INSERT', '{svc_auth_owner}', false, true),
            ('SELECT', '{svc_auth_app}', true, false), ('SELECT', '{svc_auth_owner}', true, false) $$,
  'staff_roles_audit: the runtime role reads, the workflow''s owner role reads and appends, as system (no update, no delete)');

select is(
  (select count(*)::int from pg_policies p join slice1b on p.tablename = slice1b.name
   where p.schemaname = 'authsec'),
  5, 'no other policy on these tables');

-- The append-only trigger: statement-level, before UPDATE, DELETE and TRUNCATE, for every role.
select is(
  (select array_agg(e order by e)
   from pg_trigger t
   join pg_proc f on f.oid = t.tgfoid
   cross join lateral (values
     (case when t.tgtype & 8 <> 0 then 'delete' end),
     (case when t.tgtype & 16 <> 0 then 'update' end),
     (case when t.tgtype & 32 <> 0 then 'truncate' end)) v(e)
   where t.tgrelid = 'authsec.staff_roles_audit'::regclass and not t.tgisinternal
     and t.tgenabled = 'O' and t.tgtype & 1 = 0 and t.tgtype & 2 <> 0
     and f.proname = 'staff_roles_audit_append_only' and e is not null),
  array['delete', 'truncate', 'update'],
  'staff_roles_audit has one enabled, statement-level BEFORE trigger on UPDATE, DELETE and TRUNCATE');

-- The staff-records workflow's role (svc_auth_owner, D-084 item 4) --------------------------------
select results_eq(
  $$ select p.tablename::text collate "default", p.cmd::text collate "default",
            coalesce(p.qual like '%actor_kind()%''system''%', false),
            coalesce(p.with_check like '%actor_kind()%''system''%', false)
     from pg_policies p
     where p.schemaname = 'authsec' and 'svc_auth_owner' = any(p.roles)
     order by 1, 2 $$,
  $$ values ('staff_roles', 'ALL', true, true), ('staff_roles_audit', 'INSERT', false, true),
            ('staff_roles_audit', 'SELECT', true, false), ('vendor_staff_index', 'SELECT', true, false) $$,
  'svc_auth_owner''s only authsec policies: staff_roles in full, the audit select and insert, the vendor index read, each as system');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec' and 'svc_auth_owner' = any(p.roles)
     and p.roles <> array['svc_auth_owner']::name[]),
  0, 'each of those policies is for svc_auth_owner alone');

select ok(
  has_function_privilege('svc_auth_owner', 'ctx.actor_kind()', 'execute'),
  'svc_auth_owner can call ctx.actor_kind(), which its policies name');

select is(
  array(select p from unnest(array['update', 'delete', 'truncate']) p
        where has_table_privilege('svc_auth_owner', 'authsec.staff_roles_audit', p)),
  array[]::text[], 'svc_auth_owner holds no update, delete or truncate on staff_roles_audit');

-- Probe rows: the staff record as the workflow writes it, the membership as the service does.
select pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
  $q$ insert into authsec.staff_roles (auth_user_id, role, email)
      values (%L, 'ops', 'probe.workflow@heydovo.test') $q$, :'probe_user'));
select pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
  $q$ insert into authsec.vendor_staff_index (auth_user_id, vendor_id, staff_id, role)
      values (%L, %L, %L, 'staff') $q$, :'probe_other_user', :'probe_vendor', :'probe_event'));

select is(
  array[
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
      'select 1 from authsec.staff_roles where auth_user_id = %L', :'probe_user')),
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
      $q$ update authsec.staff_roles set role = 'finance' where auth_user_id = %L $q$, :'probe_user')),
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.staff_roles (auth_user_id, role, email)
          values (%L, 'support', 'probe.workflow2@heydovo.test') $q$, :'probe_other_user')),
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
      'delete from authsec.staff_roles where auth_user_id = %L', :'probe_other_user'))],
  array['ok:1', 'ok:1', 'ok:1', 'ok:1'],
  'svc_auth_owner as system reads, changes, adds and removes staff records');

select is(
  array[
    pg_temp.as_actor('svc_auth_owner', '{}', format(
      'select 1 from authsec.staff_roles where auth_user_id = %L', :'probe_user')),
    pg_temp.as_actor('svc_auth_owner', '{}', format(
      $q$ update authsec.staff_roles set role = 'owner' where auth_user_id = %L $q$, :'probe_user')),
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "staff"}', format(
      'delete from authsec.staff_roles where auth_user_id = %L', :'probe_user')),
    pg_temp.as_actor('svc_auth_owner', '{}',
      $q$ insert into authsec.staff_roles (auth_user_id, role, email)
          values (gen_random_uuid(), 'owner', 'probe.workflow3@heydovo.test') $q$)],
  array['ok:0', 'ok:0', 'ok:0', '42501'],
  'svc_auth_owner without the system context sees, changes and removes nothing, and adds nothing');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ select 1 from authsec.staff_roles where auth_user_id = %L and role = 'finance' $q$,
    :'probe_user')),
  'ok:1', 'the probe staff record holds only the system-context change');

select is(
  array[
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ insert into authsec.staff_roles_audit (change, role, previous_role, user_id_hash, run_id)
          values ('role_change', 'finance', 'ops', repeat('e', 64), 'probe-workflow-run') $q$),
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ select 1 from authsec.staff_roles_audit where run_id = 'probe-workflow-run' $q$),
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ update authsec.staff_roles_audit set role = 'owner' where run_id = 'probe-workflow-run' $q$),
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ delete from authsec.staff_roles_audit where run_id = 'probe-workflow-run' $q$),
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}', 'truncate authsec.staff_roles_audit'),
    pg_temp.as_actor('svc_auth_owner', '{}',
      $q$ insert into authsec.staff_roles_audit (change, user_id_hash, run_id)
          values ('add', repeat('e', 64), 'probe-workflow-run') $q$),
    pg_temp.as_actor('svc_auth_owner', '{}',
      $q$ select 1 from authsec.staff_roles_audit where run_id = 'probe-workflow-run' $q$)],
  array['ok:1', 'ok:1', '42501', '42501', '42501', '42501', 'ok:0'],
  'svc_auth_owner appends to the audit as system and reads it back, never changes, removes or truncates it, and does nothing without the context');

select is(
  array[
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
      'select 1 from authsec.vendor_staff_index where auth_user_id = %L', :'probe_other_user')),
    pg_temp.as_actor('svc_auth_owner', '{}', format(
      'select 1 from authsec.vendor_staff_index where auth_user_id = %L', :'probe_other_user')),
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
      $q$ update authsec.vendor_staff_index set role = 'owner' where auth_user_id = %L $q$,
      :'probe_other_user')),
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
      'delete from authsec.vendor_staff_index where auth_user_id = %L', :'probe_other_user')),
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vendor_staff_index (auth_user_id, vendor_id, staff_id, role)
          values (%L, gen_random_uuid(), gen_random_uuid(), 'owner') $q$, :'probe_user'))],
  array['ok:1', 'ok:0', 'ok:0', 'ok:0', '42501'],
  'svc_auth_owner reads vendor_staff_index as system only, and never writes it');

select is(
  pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}',
    'select 1 from authsec.staff_session_seen union all select 1 from authsec.vendor_status_cache'),
  'ok:0', 'svc_auth_owner sees nothing in the service''s other new tables, even as system');

select is(
  (select count(*)::int from (values ('staff_session_seen'), ('vendor_status_cache')) t(name)
   where (select bool_and(has_table_privilege('svc_auth_app', format('authsec.%I', name), p))
          from unnest(array['select', 'insert', 'update', 'delete']) p)
     and not (select bool_or(has_table_privilege('svc_auth_app', format('authsec.%I', name), p))
              from unnest(array['truncate', 'references', 'trigger']) p)),
  2, 'svc_auth_app: select, insert, update and delete on the session and status tables');

select is(
  array(select p from unnest(array['select', 'insert', 'update', 'delete', 'truncate',
                                   'references', 'trigger']) p
        where has_table_privilege('svc_auth_app', 'authsec.staff_roles_audit', p)),
  array['select'],
  'svc_auth_app on staff_roles_audit: select only (the service never writes the audit)');

select is(
  (select count(*)::int from slice1b
   cross join (select app_role as role from svc where app_role <> 'svc_auth_app'
               union all select owner_role from svc where owner_role <> 'svc_auth_owner'
               union all values ('anon'), ('authenticated'), ('service_role'), ('authenticator'),
                                ('svc_monitor_app')) r
   cross join unnest(array['select', 'insert', 'update', 'delete']) p
   where has_table_privilege(r.role, format('authsec.%I', slice1b.name), p)),
  0, 'no other service role, Supabase API role or the monitor has any right on these tables');

-- staff_roles_audit: append-only, written only by the workflow's role, as system ------------------
select is(
  pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.staff_roles_audit (id, change, role, user_id_hash, run_id)
        values (%L, 'add', 'support', repeat('a', 64), 'probe-run') $q$, :'probe_audit')),
  'ok:1', 'the workflow''s role appends an audit row as system');

select is(
  (select pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
     $q$ select 1 from authsec.staff_roles_audit
         where id = %L and at is not null and previous_role is null $q$, :'probe_audit'))),
  'ok:1', 'the service reads it as system; its time is filled in by default');

select is(
  pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}',
    $q$ insert into authsec.staff_roles_audit (change, role, previous_role, user_id_hash, run_id)
        values ('role_change', 'ops', 'finance', repeat('b', 64), 'probe-run') $q$),
  'ok:1', 'the id is filled in by default (gen_random_uuid)');

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
      $q$ insert into authsec.staff_roles_audit (change, user_id_hash, run_id)
          values ('add', repeat('c', 64), 'probe-run') $q$),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.staff_roles_audit set role = 'owner' where id = %L $q$, :'probe_audit')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ delete from authsec.staff_roles_audit where id = %L $q$, :'probe_audit')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', 'truncate authsec.staff_roles_audit')],
  array['42501', '42501', '42501', '42501'],
  'the service''s runtime role cannot write, change, remove or truncate audit rows, even as system');

-- Runs `p_sql` as svc_auth_owner as system after the owner re-grants itself every write on the
-- audit table (an owner always can), then undoes everything: only the trigger is left to refuse.
create function pg_temp.audit_regranted(p_sql text) returns text
language plpgsql as $$
declare
  outcome text;
begin
  begin
    execute 'set local role svc_auth_owner';
    execute 'grant update, delete, truncate on authsec.staff_roles_audit to svc_auth_owner';
    perform set_config('app.actor_kind', 'system', true);
    execute p_sql;
    outcome := 'ok';
    raise exception using errcode = 'P0001', message = 'heydovo-test-undo';
  exception when others then
    if sqlerrm <> 'heydovo-test-undo' then
      outcome := sqlstate || ': ' || sqlerrm;
    end if;
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return outcome;
end
$$;

select is(
  array[
    pg_temp.audit_regranted(format(
      $q$ update authsec.staff_roles_audit set role = 'owner' where id = %L $q$, :'probe_audit')),
    pg_temp.audit_regranted(format(
      'delete from authsec.staff_roles_audit where id = %L', :'probe_audit')),
    pg_temp.audit_regranted('update authsec.staff_roles_audit set run_id = run_id where false'),
    pg_temp.audit_regranted('truncate authsec.staff_roles_audit')],
  array['P0001: authsec.staff_roles_audit is append-only',
        'P0001: authsec.staff_roles_audit is append-only',
        'P0001: authsec.staff_roles_audit is append-only',
        'P0001: authsec.staff_roles_audit is append-only'],
  'with every grant back, the trigger still refuses update, delete (even of no row) and truncate');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    'select 1 from authsec.staff_roles_audit where id = %L', :'probe_audit')),
  'ok:1', 'the probe audit row is untouched');

select is(
  array[
    pg_temp.as_actor('svc_auth_owner', '{}',
      $q$ insert into authsec.staff_roles_audit (change, user_id_hash, run_id)
          values ('remove', repeat('c', 64), 'probe-run') $q$),
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "staff"}',
      $q$ insert into authsec.staff_roles_audit (change, user_id_hash, run_id)
          values ('remove', repeat('c', 64), 'probe-run') $q$)],
  array['42501', '42501'], 'without the system context no audit row can be written');

select is(
  (select count(*)::int from (values ('user'), ('vendor'), ('staff'), ('agent')) k(kind)
   where pg_temp.as_actor('svc_auth_app', jsonb_build_object('actor_kind', k.kind),
           format('select 1 from authsec.staff_roles_audit where id = %L', :'probe_audit')) = 'ok:0'),
  4, 'a user, vendor, staff or agent actor reads no audit row');

select is(
  array[
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ insert into authsec.staff_roles_audit (change, user_id_hash, run_id)
          values ('grant', repeat('d', 64), 'probe-run') $q$),
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ insert into authsec.staff_roles_audit (change, role, user_id_hash, run_id)
          values ('add', 'admin', repeat('d', 64), 'probe-run') $q$),
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ insert into authsec.staff_roles_audit (change, previous_role, user_id_hash, run_id)
          values ('remove', 'manager', repeat('d', 64), 'probe-run') $q$),
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ insert into authsec.staff_roles_audit (change, user_id_hash, run_id)
          values ('add', repeat('D', 64), 'probe-run') $q$),
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ insert into authsec.staff_roles_audit (change, user_id_hash, run_id)
          values ('add', 'probe.staff@heydovo.test', 'probe-run') $q$),
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ insert into authsec.staff_roles_audit (change, user_id_hash, run_id)
          values ('add', repeat('d', 63), 'probe-run') $q$)],
  array['23514', '23514', '23514', '23514', '23514', '23514'],
  'audit checks: a known change and role, and a 64-character lowercase hex hash (never an email)');

select is(
  pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
    $q$ insert into authsec.staff_roles_audit (change, user_id_hash)
        values ('add', repeat('d', 64)) $q$),
  '23502', 'an audit row needs its run id');

-- vendor_status_cache -------------------------------------------------------------------------------
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.vendor_status_cache (vendor_id, status, status_at, event_id)
        values (%L, 'paused', now() - interval '1 minute', %L) $q$,
    :'probe_vendor', :'probe_event')),
  'ok:1', 'system writes a vendor''s status');

select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.vendor_status_cache (vendor_id, status, status_at, event_id)
        values (%L, 'suspended', now(), %L) $q$, :'probe_vendor_unknown', :'probe_event')),
  '23514', 'a status outside the contract''s VendorStatus is refused');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "vendor"}', format(
    $q$ update authsec.vendor_status_cache set status = 'approved' where vendor_id = %L $q$,
    :'probe_vendor')),
  'ok:0', 'a vendor actor cannot change its own status in the cache');

-- VENDOR_STATUS_SQL
select is(
  pg_temp.status_rows($sql$select status from authsec.vendor_status_cache where vendor_id = $1$sql$,
    'system', :'probe_vendor'),
  '[{"status": "paused"}]'::jsonb, 'VENDOR_STATUS_SQL reads the cached status');

select is(
  pg_temp.status_rows($sql$select status from authsec.vendor_status_cache where vendor_id = $1$sql$,
    'system', :'probe_vendor_unknown'),
  '[]'::jsonb, 'VENDOR_STATUS_SQL: a vendor not in the cache has no row (the service answers UNAVAILABLE)');

select is(
  pg_temp.status_rows($sql$select status from authsec.vendor_status_cache where vendor_id = $1$sql$,
    null, :'probe_vendor'),
  '[]'::jsonb, 'VENDOR_STATUS_SQL without the system context finds nothing');

-- STAFF_SEEN_SQL (the staff idle limit, 30 minutes) -------------------------------------------------
-- Probe rows: one seen 10 minutes ago, one 31 minutes ago (idle), one another sign-in's.
select pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
  $q$ insert into authsec.staff_session_seen (session_id, auth_user_id, last_seen_at) values
      (%L, %L, now() - interval '10 minutes'),
      (%L, %L, now() - interval '31 minutes'),
      (%L, %L, now() - interval '1 minute'),
      (%L, %L, now() - interval '40 minutes') $q$,
  :'probe_session_fresh', :'probe_user', :'probe_session_stale', :'probe_user',
  :'probe_session_other', :'probe_other_user', :'probe_session_older', :'probe_user'));

select is(
  pg_temp.seen_rows($sql$insert into authsec.staff_session_seen as seen (session_id, auth_user_id, last_seen_at)
  select $1::uuid, $2::uuid, now()
  where greatest($3::timestamptz, (select fresh.last_seen_at from authsec.staff_session_seen fresh
      where fresh.session_id = $1::uuid)) >= now() - make_interval(mins => $4::int)
  on conflict (session_id) do update set last_seen_at = excluded.last_seen_at
    where seen.auth_user_id = excluded.auth_user_id
      and greatest(seen.last_seen_at, $3::timestamptz) >= excluded.last_seen_at - make_interval(mins => $4::int)
  returning session_id$sql$, 'system', :'probe_session_new', :'probe_user',
    now() - interval '1 minute', 30),
  jsonb_build_array(jsonb_build_object('session_id', :'probe_session_new')),
  'STAFF_SEEN_SQL: a new session signed in a minute ago is recorded and passes');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ select 1 from authsec.staff_session_seen
        where session_id = %L and auth_user_id = %L and last_seen_at = now() $q$,
    :'probe_session_new', :'probe_user')),
  'ok:1', 'its record holds the sign-in and the time it was seen');

select is(
  pg_temp.seen_rows($sql$insert into authsec.staff_session_seen as seen (session_id, auth_user_id, last_seen_at)
  select $1::uuid, $2::uuid, now()
  where greatest($3::timestamptz, (select fresh.last_seen_at from authsec.staff_session_seen fresh
      where fresh.session_id = $1::uuid)) >= now() - make_interval(mins => $4::int)
  on conflict (session_id) do update set last_seen_at = excluded.last_seen_at
    where seen.auth_user_id = excluded.auth_user_id
      and greatest(seen.last_seen_at, $3::timestamptz) >= excluded.last_seen_at - make_interval(mins => $4::int)
  returning session_id$sql$, 'system', :'probe_session_fresh', :'probe_user',
    now() - interval '2 hours', 30),
  jsonb_build_array(jsonb_build_object('session_id', :'probe_session_fresh')),
  'STAFF_SEEN_SQL: a session seen 10 minutes ago passes, however long ago it signed in');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ select 1 from authsec.staff_session_seen where session_id = %L and last_seen_at = now() $q$,
    :'probe_session_fresh')),
  'ok:1', 'and its last-seen time moves to now');

select is(
  pg_temp.seen_rows($sql$insert into authsec.staff_session_seen as seen (session_id, auth_user_id, last_seen_at)
  select $1::uuid, $2::uuid, now()
  where greatest($3::timestamptz, (select fresh.last_seen_at from authsec.staff_session_seen fresh
      where fresh.session_id = $1::uuid)) >= now() - make_interval(mins => $4::int)
  on conflict (session_id) do update set last_seen_at = excluded.last_seen_at
    where seen.auth_user_id = excluded.auth_user_id
      and greatest(seen.last_seen_at, $3::timestamptz) >= excluded.last_seen_at - make_interval(mins => $4::int)
  returning session_id$sql$, 'system', :'probe_session_older', :'probe_user',
    now() - interval '2 hours', 30),
  '[]'::jsonb, 'STAFF_SEEN_SQL: a session idle 40 minutes, its 2FA older still, is refused');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ select 1 from authsec.staff_session_seen
        where session_id = %L and last_seen_at = now() - interval '40 minutes' $q$,
    :'probe_session_older')),
  'ok:1', 'and its record is not refreshed (a refusal writes nothing)');

select is(
  pg_temp.seen_rows($sql$insert into authsec.staff_session_seen as seen (session_id, auth_user_id, last_seen_at)
  select $1::uuid, $2::uuid, now()
  where greatest($3::timestamptz, (select fresh.last_seen_at from authsec.staff_session_seen fresh
      where fresh.session_id = $1::uuid)) >= now() - make_interval(mins => $4::int)
  on conflict (session_id) do update set last_seen_at = excluded.last_seen_at
    where seen.auth_user_id = excluded.auth_user_id
      and greatest(seen.last_seen_at, $3::timestamptz) >= excluded.last_seen_at - make_interval(mins => $4::int)
  returning session_id$sql$, 'system', :'probe_session_stale', :'probe_user',
    now() - interval '1 minute', 30),
  jsonb_build_array(jsonb_build_object('session_id', :'probe_session_stale')),
  'STAFF_SEEN_SQL: a session idle 31 minutes that re-authenticated a minute ago (2FA newer than its last-seen time) passes');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ select 1 from authsec.staff_session_seen where session_id = %L and last_seen_at = now() $q$,
    :'probe_session_stale')),
  'ok:1', 'and its last-seen time moves to now');

select is(
  pg_temp.seen_rows($sql$insert into authsec.staff_session_seen as seen (session_id, auth_user_id, last_seen_at)
  select $1::uuid, $2::uuid, now()
  where greatest($3::timestamptz, (select fresh.last_seen_at from authsec.staff_session_seen fresh
      where fresh.session_id = $1::uuid)) >= now() - make_interval(mins => $4::int)
  on conflict (session_id) do update set last_seen_at = excluded.last_seen_at
    where seen.auth_user_id = excluded.auth_user_id
      and greatest(seen.last_seen_at, $3::timestamptz) >= excluded.last_seen_at - make_interval(mins => $4::int)
  returning session_id$sql$, 'system', :'probe_session_late', :'probe_user',
    now() - interval '31 minutes', 30)
  || to_jsonb(pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    'select 1 from authsec.staff_session_seen where session_id = %L', :'probe_session_late'))),
  '["ok:0"]'::jsonb,
  'STAFF_SEEN_SQL: a session never seen, signed in 31 minutes ago, is refused and not recorded');

select is(
  pg_temp.seen_rows($sql$insert into authsec.staff_session_seen as seen (session_id, auth_user_id, last_seen_at)
  select $1::uuid, $2::uuid, now()
  where greatest($3::timestamptz, (select fresh.last_seen_at from authsec.staff_session_seen fresh
      where fresh.session_id = $1::uuid)) >= now() - make_interval(mins => $4::int)
  on conflict (session_id) do update set last_seen_at = excluded.last_seen_at
    where seen.auth_user_id = excluded.auth_user_id
      and greatest(seen.last_seen_at, $3::timestamptz) >= excluded.last_seen_at - make_interval(mins => $4::int)
  returning session_id$sql$, 'system', :'probe_session_other', :'probe_user',
    now() - interval '1 minute', 30),
  '[]'::jsonb, 'STAFF_SEEN_SQL: a session recorded for another sign-in is refused');

select is(
  pg_temp.seen_rows($sql$insert into authsec.staff_session_seen as seen (session_id, auth_user_id, last_seen_at)
  select $1::uuid, $2::uuid, now()
  where greatest($3::timestamptz, (select fresh.last_seen_at from authsec.staff_session_seen fresh
      where fresh.session_id = $1::uuid)) >= now() - make_interval(mins => $4::int)
  on conflict (session_id) do update set last_seen_at = excluded.last_seen_at
    where seen.auth_user_id = excluded.auth_user_id
      and greatest(seen.last_seen_at, $3::timestamptz) >= excluded.last_seen_at - make_interval(mins => $4::int)
  returning session_id$sql$, null, :'probe_session_late', :'probe_user',
    now() - interval '1 minute', 30),
  '"42501"'::jsonb, 'STAFF_SEEN_SQL without the system context is refused');

select is(
  pg_temp.seen_rows($sql$insert into authsec.staff_session_seen as seen (session_id, auth_user_id, last_seen_at)
  select $1::uuid, $2::uuid, now()
  where greatest($3::timestamptz, (select fresh.last_seen_at from authsec.staff_session_seen fresh
      where fresh.session_id = $1::uuid)) >= now() - make_interval(mins => $4::int)
  on conflict (session_id) do update set last_seen_at = excluded.last_seen_at
    where seen.auth_user_id = excluded.auth_user_id
      and greatest(seen.last_seen_at, $3::timestamptz) >= excluded.last_seen_at - make_interval(mins => $4::int)
  returning session_id$sql$, 'staff', :'probe_session_late', :'probe_user',
    now() - interval '1 minute', 30),
  '"42501"'::jsonb, 'STAFF_SEEN_SQL as a staff actor is refused');

-- STAFF_SEEN_RETENTION_SQL ----------------------------------------------------------------------------
select is(
  (select jsonb_build_object(
     'stale', r @> jsonb_build_array(jsonb_build_object('session_id', :'probe_session_stale')),
     'older', r @> jsonb_build_array(jsonb_build_object('session_id', :'probe_session_older')),
     'fresh', r @> jsonb_build_array(jsonb_build_object('session_id', :'probe_session_fresh')),
     'new', r @> jsonb_build_array(jsonb_build_object('session_id', :'probe_session_new')))
   from (select pg_temp.retention_rows($sql$delete from authsec.staff_session_seen
  where session_id in (select session_id from authsec.staff_session_seen
    where last_seen_at < now() - make_interval(mins => $1::int)
    order by last_seen_at limit $2::int)
  returning session_id$sql$, 'system', 30, 100000) r) t),
  '{"stale": false, "older": true, "fresh": false, "new": false}'::jsonb,
  'STAFF_SEEN_RETENTION_SQL removes the sessions idle past the limit and keeps the live ones');

select is(
  (select array[
     pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
       'select 1 from authsec.staff_session_seen where session_id in (%L, %L, %L)',
       :'probe_session_fresh', :'probe_session_new', :'probe_session_stale')),
     pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
       'select 1 from authsec.staff_session_seen where session_id = %L',
       :'probe_session_older'))]),
  array['ok:3', 'ok:0'], 'after it, only the live probe sessions are left');

select is(
  pg_temp.seen_rows($sql$insert into authsec.staff_session_seen as seen (session_id, auth_user_id, last_seen_at)
  select $1::uuid, $2::uuid, now()
  where greatest($3::timestamptz, (select fresh.last_seen_at from authsec.staff_session_seen fresh
      where fresh.session_id = $1::uuid)) >= now() - make_interval(mins => $4::int)
  on conflict (session_id) do update set last_seen_at = excluded.last_seen_at
    where seen.auth_user_id = excluded.auth_user_id
      and greatest(seen.last_seen_at, $3::timestamptz) >= excluded.last_seen_at - make_interval(mins => $4::int)
  returning session_id$sql$, 'system', :'probe_session_older', :'probe_user',
    now() - interval '2 hours', 30),
  '[]'::jsonb,
  'STAFF_SEEN_SQL after retention removed the row: still refused (the same answer as with the row)');

select is(
  pg_temp.retention_rows($sql$delete from authsec.staff_session_seen
  where session_id in (select session_id from authsec.staff_session_seen
    where last_seen_at < now() - make_interval(mins => $1::int)
    order by last_seen_at limit $2::int)
  returning session_id$sql$, null, 30, 100000),
  '[]'::jsonb, 'STAFF_SEEN_RETENTION_SQL without the system context removes nothing');

select * from finish();
rollback;
