-- auth-security-service step 6 slice 6 part 3a: the email address hash's key version (migration
-- 0015; D-095 item 2). The column, its rights and rules, the policies' shape after it, other actors
-- refused, and EMAIL_COUNTING_SQL (src/db.ts, verbatim) answering the version.
\ir helpers.psql

select plan(9);

\set u1 00000000-0000-4000-8000-00000000f101
\set u2 00000000-0000-4000-8000-00000000f102
\set e1 00000000-0000-7000-8000-00000000f111
\set e2 00000000-0000-7000-8000-00000000f112

-- Runs `p_sql` as svc_auth_app with actor kind system: its rows as JSON, or the SQLSTATE.
create function pg_temp.rows15(p_sql text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using p[1], p[2], p[3], p[4], p[5];
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- The column and its rights -------------------------------------------------------------------------
select is(
  (select format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' || a.atthasdef::text
   from pg_attribute a where a.attrelid = 'authsec.email_factors'::regclass and a.attname = 'key_version'),
  'smallint:true:false',
  'email_factors.key_version: smallint, required, no default (every new row names its version)');

select is(
  array[
    has_column_privilege('svc_auth_app', 'authsec.email_factors', 'key_version', 'select'),
    has_column_privilege('svc_auth_app', 'authsec.email_factors', 'key_version', 'insert'),
    has_column_privilege('svc_auth_app', 'authsec.email_factors', 'key_version', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.email_factors', 'address_hash', 'update')],
  array[true, true, false, false],
  'svc_auth_app reads and sets the version, never changes it or the hash');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec' and p.tablename = 'email_factors'
     and p.cmd = 'ALL' and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
     and p.qual like '%actor_kind()%''system''%' and p.with_check like '%actor_kind()%''system''%'),
  1, 'email_factors keeps one policy, svc_auth_app as system');

select is(
  (select count(*)::int from pg_policies p where p.schemaname = 'authsec' and p.tablename = 'email_factors'),
  1, 'no other policy on email_factors');

-- Rows ----------------------------------------------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version, confirmed_at)
          values (%L, %L, repeat('1', 64), 2, now()) $q$, :'e1', :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash) values (gen_random_uuid(), %L, repeat('2', 64)) $q$, :'u2')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version) values (gen_random_uuid(), %L, repeat('2', 64), 0) $q$, :'u2')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version) values (gen_random_uuid(), %L, repeat('2', 64), 10) $q$, :'u2'))],
  array['ok:1', '23502', '23514', '23514'],
  'a row names its key version, 1 to 9');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, email_factor_id, counts_from, created_at)
          values (gen_random_uuid(), %L, 'email', %L, now() - interval '1 hour', now() - interval '2 hours') $q$, :'u1', :'e1')),
    (pg_temp.rows15($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
    join authsec.factor_state f on f.email_factor_id = e.id
    where e.user_id = $1::uuid and e.confirmed_at is not null and e.removed_at is null
      and f.user_id = e.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
      or (f.waits_from is not null and now() - f.waits_from - (
        select coalesce(sum(greatest(least(b.lifted_at, b.until, now())
          - greatest(b.set_at, f.waits_from), interval '0')), interval '0')
        from authsec.blocks b where b.subject_type = 'user' and b.subject_id = f.user_id::text
          and b.kind in ('sim_change', 'locked', 'reset_required')) >= interval '72 hours'
        and not exists (select 1 from authsec.pins p
          where p.user_id = f.user_id and p.reset_required_at is not null
            and p.reset_required_at - f.waits_from - (
            select coalesce(sum(greatest(least(b.lifted_at, b.until, p.reset_required_at)
              - greatest(b.set_at, f.waits_from), interval '0')), interval '0')
            from authsec.blocks b where b.subject_type = 'user' and b.subject_id = f.user_id::text
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))
      and not exists (select 1 from authsec.email_factors ne
        join authsec.factor_state nf on nf.email_factor_id = ne.id
        where ne.user_id = e.user_id and (ne.created_at, ne.id) > (e.created_at, e.id)
          and ne.confirmed_at is not null and ne.removed_at is null and nf.user_id = ne.user_id
          and nf.cancelled_at is null and ((nf.counts_from is not null and nf.counts_from <= now())
      or (nf.waits_from is not null and now() - nf.waits_from - (
        select coalesce(sum(greatest(least(b.lifted_at, b.until, now())
          - greatest(b.set_at, nf.waits_from), interval '0')), interval '0')
        from authsec.blocks b where b.subject_type = 'user' and b.subject_id = nf.user_id::text
          and b.kind in ('sim_change', 'locked', 'reset_required')) >= interval '72 hours'
        and not exists (select 1 from authsec.pins p
          where p.user_id = nf.user_id and p.reset_required_at is not null
            and p.reset_required_at - nf.waits_from - (
            select coalesce(sum(greatest(least(b.lifted_at, b.until, p.reset_required_at)
              - greatest(b.set_at, nf.waits_from), interval '0')), interval '0')
            from authsec.blocks b where b.subject_type = 'user' and b.subject_id = nf.user_id::text
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours'))))
    order by e.created_at desc, e.id desc
    limit 1$sql$, array[:'u1']) -> 0 ->> 'key_version'),
    (pg_temp.rows15($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
    join authsec.factor_state f on f.email_factor_id = e.id
    where e.user_id = $1::uuid and e.confirmed_at is not null and e.removed_at is null
      and f.user_id = e.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
      or (f.waits_from is not null and now() - f.waits_from - (
        select coalesce(sum(greatest(least(b.lifted_at, b.until, now())
          - greatest(b.set_at, f.waits_from), interval '0')), interval '0')
        from authsec.blocks b where b.subject_type = 'user' and b.subject_id = f.user_id::text
          and b.kind in ('sim_change', 'locked', 'reset_required')) >= interval '72 hours'
        and not exists (select 1 from authsec.pins p
          where p.user_id = f.user_id and p.reset_required_at is not null
            and p.reset_required_at - f.waits_from - (
            select coalesce(sum(greatest(least(b.lifted_at, b.until, p.reset_required_at)
              - greatest(b.set_at, f.waits_from), interval '0')), interval '0')
            from authsec.blocks b where b.subject_type = 'user' and b.subject_id = f.user_id::text
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))
      and not exists (select 1 from authsec.email_factors ne
        join authsec.factor_state nf on nf.email_factor_id = ne.id
        where ne.user_id = e.user_id and (ne.created_at, ne.id) > (e.created_at, e.id)
          and ne.confirmed_at is not null and ne.removed_at is null and nf.user_id = ne.user_id
          and nf.cancelled_at is null and ((nf.counts_from is not null and nf.counts_from <= now())
      or (nf.waits_from is not null and now() - nf.waits_from - (
        select coalesce(sum(greatest(least(b.lifted_at, b.until, now())
          - greatest(b.set_at, nf.waits_from), interval '0')), interval '0')
        from authsec.blocks b where b.subject_type = 'user' and b.subject_id = nf.user_id::text
          and b.kind in ('sim_change', 'locked', 'reset_required')) >= interval '72 hours'
        and not exists (select 1 from authsec.pins p
          where p.user_id = nf.user_id and p.reset_required_at is not null
            and p.reset_required_at - nf.waits_from - (
            select coalesce(sum(greatest(least(b.lifted_at, b.until, p.reset_required_at)
              - greatest(b.set_at, nf.waits_from), interval '0')), interval '0')
            from authsec.blocks b where b.subject_type = 'user' and b.subject_id = nf.user_id::text
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours'))))
    order by e.created_at desc, e.id desc
    limit 1$sql$, array[:'u1']) -> 0 ->> 'address_hash')],
  array['ok:1', '2', repeat('1', 64)],
  'EMAIL_COUNTING_SQL answers the hash with the version that made it');

select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ update authsec.email_factors set key_version = 3 where id = %L $q$, :'e1')),
  '42501',
  'svc_auth_app cannot change a key version');

-- The trigger holds for any role with the right: given it here (rolled back with the test).
set local role svc_auth_owner;
grant update (key_version, address_hash) on authsec.email_factors to svc_auth_app;
reset role;

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.email_factors set key_version = 3 where id = %L $q$, :'e1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.email_factors set address_hash = repeat('9', 64) where id = %L $q$, :'e1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.email_factors set removed_at = now() where id = %L $q$, :'e1'))],
  array['P0001', 'P0001', 'ok:1'],
  'a hash and its version are final even with the right to update them (the trigger); a removal still works');

-- Other actors --------------------------------------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', 'select key_version from authsec.email_factors'),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version) values (gen_random_uuid(), %L, repeat('3', 64), 1) $q$, :'u2')),
    pg_temp.as_actor('svc_notify_app', '{"actor_kind": "system"}', 'select key_version from authsec.email_factors'),
    pg_temp.as_actor('svc_user_app', '{"actor_kind": "system"}', 'select key_version from authsec.email_factors')],
  array['ok:0', '42501', '42501', '42501'],
  'actor kind user sees and adds nothing; notification-service''s and user-service''s roles read nothing');

select * from finish();
rollback;
