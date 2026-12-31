-- auth-security-service step 6 slice 6 part 2: the emailed code (migration 0014; D-076, D-081 C8,
-- D-082 3.6, D-094), and every emailed-code statement of the service's src/db.ts, run verbatim as
-- svc_auth_app with actor kind `system` (test/email-db.test.ts keeps the texts equal); the policies'
-- shape, and actor kind `user` and another service's role refused on every table.
\ir helpers.psql

select plan(20);

\set u1 00000000-0000-4000-8000-00000000e101
\set u2 00000000-0000-4000-8000-00000000e102
\set u3 00000000-0000-4000-8000-00000000e103
\set e1 00000000-0000-7000-8000-00000000e111
\set e2 00000000-0000-7000-8000-00000000e112
\set e3 00000000-0000-7000-8000-00000000e113
\set f1 00000000-0000-7000-8000-00000000e141
\set f2 00000000-0000-7000-8000-00000000e142
\set l1 00000000-0000-7000-8000-00000000e121
\set l2 00000000-0000-7000-8000-00000000e122
\set l3 00000000-0000-7000-8000-00000000e123
\set f3 00000000-0000-7000-8000-00000000e143
\set c1 00000000-0000-7000-8000-00000000e131
\set c2 00000000-0000-7000-8000-00000000e132
\set c3 00000000-0000-7000-8000-00000000e133
\set c4 00000000-0000-7000-8000-00000000e134
\set c5 00000000-0000-7000-8000-00000000e135
\set c6 00000000-0000-7000-8000-00000000e136
\set c7 00000000-0000-7000-8000-00000000e137
\set c8 00000000-0000-7000-8000-00000000e138
\set c9 00000000-0000-7000-8000-00000000e139
\set c10 00000000-0000-7000-8000-00000000e13a

-- Runs `p_sql` as svc_auth_app with actor kind system: its rows as JSON, or the SQLSTATE.
create function pg_temp.rows14(p_sql text, p text[]) returns jsonb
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

-- The same for a statement that returns no rows: 'ok:<rows changed>' or the SQLSTATE.
create function pg_temp.run14(p_sql text, p text[]) returns text
language plpgsql as $$
declare
  n bigint;
  outcome text;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    execute p_sql using p[1], p[2], p[3], p[4], p[5];
    get diagnostics n = row_count;
    outcome := 'ok:' || n;
  exception when others then
    outcome := sqlstate;
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return outcome;
end
$$;

-- The tables, their RLS and rights ----------------------------------------------------------------
select is(
  array(select c.relname::text || ':' || c.relrowsecurity::text || ':' || c.relforcerowsecurity::text
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'authsec'
          and c.relname in ('email_factors', 'email_challenges', 'email_code_failures')
        order by c.relname),
  array['email_challenges:true:true', 'email_code_failures:true:true', 'email_factors:true:true'],
  'the three emailed-code tables exist with row level security forced');

select is(
  array(select t || ':' || p
        from unnest(array['email_factors', 'email_challenges', 'email_code_failures']) t,
          unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p
        where has_table_privilege('svc_auth_app', 'authsec.' || t, p)
        order by 1),
  array['email_challenges:insert', 'email_challenges:select', 'email_code_failures:insert',
        'email_code_failures:select', 'email_factors:insert', 'email_factors:select'],
  'svc_auth_app selects and inserts; no table-wide update, no delete, no truncate');

select is(
  array(select a.attrelid::regclass::text || '.' || a.attname from pg_attribute a
        where a.attrelid in ('authsec.email_factors'::regclass, 'authsec.email_challenges'::regclass,
                             'authsec.email_code_failures'::regclass)
          and a.attnum > 0 and not a.attisdropped
          and has_column_privilege('svc_auth_app', a.attrelid, a.attname, 'update')
        order by 1),
  array['authsec.email_challenges.attempts', 'authsec.email_challenges.email_factor_id',
        'authsec.email_challenges.ended_at', 'authsec.email_challenges.handed_over_at',
        'authsec.email_challenges.handovers', 'authsec.email_challenges.pass_expires_at',
        'authsec.email_challenges.pass_hash', 'authsec.email_challenges.pass_used_at',
        'authsec.email_challenges.passed_at', 'authsec.email_challenges.voided_at',
        'authsec.email_factors.confirmed_at', 'authsec.email_factors.removed_at'],
  'svc_auth_app updates only a confirmation or removal, and a code''s tries, end, pass and voiding (never a code''s hash, a failure or an address hash)');

select is(
  array(select r.rolname::text from pg_roles r
        where r.rolname in ('anon', 'authenticated', 'service_role', 'svc_user_app', 'svc_wallet_app',
                            'svc_notify_app', 'svc_admin_app')
          and (has_table_privilege(r.oid, 'authsec.email_factors', 'select')
            or has_table_privilege(r.oid, 'authsec.email_challenges', 'select')
            or has_table_privilege(r.oid, 'authsec.email_code_failures', 'select'))),
  array[]::text[],
  'no other role reads an emailed-code table (notification-service included)');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec'
     and p.tablename in ('email_factors', 'email_challenges', 'email_code_failures')
     and p.cmd = 'ALL' and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
     and p.qual like '%actor_kind()%''system''%' and p.with_check like '%actor_kind()%''system''%'),
  3, 'the emailed-code tables: one policy each, svc_auth_app as system');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec'
     and p.tablename in ('email_factors', 'email_challenges', 'email_code_failures')),
  3, 'no other policy on the emailed-code tables');

-- Rows to work with --------------------------------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at) values
          (%L, repeat('a', 63) || '1', %L, 'pin_reset', now() + interval '30 minutes'),
          (%L, repeat('a', 63) || '2', %L, 'unfreeze', now() + interval '30 minutes'),
          (%L, repeat('a', 63) || '3', %L, 'pin_reset', now() + interval '30 minutes') $q$,
      :'l1', :'u1', :'l2', :'u2', :'l3', :'u3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version, created_at, confirmed_at) values
          (%L, %L, repeat('c', 64), 1, now() - interval '2 hours', now() - interval '2 hours'),
          (%L, %L, repeat('d', 64), 1, now() - interval '2 hours', null),
          (%L, %L, repeat('f', 64), 1, now() - interval '2 hours', null) $q$,
      :'e1', :'u1', :'e2', :'u2', :'e3', :'u3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, email_factor_id, counts_from, created_at) values
          (%L, %L, 'email', %L, now() - interval '1 hour', now() - interval '2 hours'),
          (%L, %L, 'email', %L, now() - interval '1 hour', now() - interval '2 hours') $q$,
      :'f1', :'u1', :'e1', :'f2', :'u2', :'e2')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, email_factor_id, counts_from)
          values (gen_random_uuid(), %L, 'email', %L, null) $q$, :'u2', :'e3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version) values (gen_random_uuid(), %L, repeat('e', 64), 1) $q$,
      :'u3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version) values (gen_random_uuid(), %L, 'person@example.com', 1) $q$,
      :'u3'))],
  array['ok:3', 'ok:3', 'ok:2', '23503', '23505', '23514'],
  'links, three emails (one confirmed) and their factors; a factor is its email''s person''s, one waiting email per person, and only a 64-hex hash is ever an address');

-- Counting -----------------------------------------------------------------------------------------
select is(
  array[
    (pg_temp.rows14($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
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
    limit 1$sql$, array[:'u1']) -> 0 ->> 'id'),
    (pg_temp.rows14($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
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
    limit 1$sql$, array[:'u1']) -> 0 ->> 'address_hash'),
    (pg_temp.rows14($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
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
    limit 1$sql$, array[:'u2']))::text,
    (pg_temp.rows14($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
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
    limit 1$sql$, array[:'u3']))::text],
  array[:'e1', repeat('c', 64), '[]', '[]'],
  'EMAIL_COUNTING_SQL: the confirmed email whose factor counts, never an unconfirmed one');

-- Starting codes -----------------------------------------------------------------------------------
select is(
  array[
    pg_temp.run14($sql$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$, array[:'c1', :'u1', :'l1', repeat('1', 64), (now() + interval '10 minutes')::text]),
    pg_temp.run14($sql$update authsec.email_challenges set ended_at = now()
    where link_id = $1::uuid and ended_at is null$sql$, array[:'l1']),
    pg_temp.run14($sql$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$, array[:'c2', :'u1', :'l1', repeat('2', 64), (now() + interval '10 minutes')::text]),
    (pg_temp.rows14($sql$select id, user_id, link_id, code_hash, expires_at, attempts
    from authsec.email_challenges
    where link_id = $1::uuid and ended_at is null and expires_at > now()
    order by created_at desc, id desc
    limit 1$sql$, array[:'l1']) -> 0 ->> 'id'),
    (pg_temp.rows14($sql$select id, user_id, link_id, code_hash, expires_at, attempts
    from authsec.email_challenges
    where link_id = $1::uuid and ended_at is null and expires_at > now()
    order by created_at desc, id desc
    limit 1$sql$, array[:'l1']) -> 0 ->> 'code_hash'),
    (pg_temp.rows14($sql$select count(*)::int as n from authsec.email_challenges
    where user_id = $1::uuid and created_at > $2::timestamptz$sql$, array[:'u1', (now() - interval '15 minutes')::text]) -> 0 ->> 'n'),
    (pg_temp.rows14($sql$select count(*)::int as n from authsec.email_challenges
    where user_id = $1::uuid and created_at > $2::timestamptz$sql$, array[:'u1', now()::text]) -> 0 ->> 'n'),
    pg_temp.run14($sql$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$, array[gen_random_uuid()::text, :'u1', :'l1', repeat('3', 64), (now() + interval '20 minutes')::text])],
  array['ok:1', 'ok:1', 'ok:1', :'c2', repeat('2', 64), '2', '0', '23514'],
  'a new code ends the link''s live one; LIVE reads the newest; SENDS counts codes started after the window''s start; a code lives 15 minutes at most');

-- Wrong tries and the lock across challenges -------------------------------------------------------
select is(
  array[
    pg_temp.rows14($sql$update authsec.email_challenges
    set attempts = attempts + 1,
      ended_at = case when attempts + 1 >= $3::int then now() else null end
    where id = $1::uuid and user_id = $2::uuid and ended_at is null and expires_at > now()
      and attempts < $3::int
    returning attempts, ended_at is not null as ended$sql$, array[:'c2', :'u2', '5'])::text,
    pg_temp.rows14($sql$update authsec.email_challenges
    set attempts = attempts + 1,
      ended_at = case when attempts + 1 >= $3::int then now() else null end
    where id = $1::uuid and user_id = $2::uuid and ended_at is null and expires_at > now()
      and attempts < $3::int
    returning attempts, ended_at is not null as ended$sql$, array[:'c2', :'u1', '5'])::text,
    pg_temp.run14($sql$insert into authsec.email_code_failures (user_id, challenge_id)
    values ($1::uuid, $2::uuid)$sql$, array[:'u1', :'c2']),
    pg_temp.rows14($sql$update authsec.email_challenges
    set attempts = attempts + 1,
      ended_at = case when attempts + 1 >= $3::int then now() else null end
    where id = $1::uuid and user_id = $2::uuid and ended_at is null and expires_at > now()
      and attempts < $3::int
    returning attempts, ended_at is not null as ended$sql$, array[:'c2', :'u1', '5'])::text,
    pg_temp.rows14($sql$update authsec.email_challenges
    set attempts = attempts + 1,
      ended_at = case when attempts + 1 >= $3::int then now() else null end
    where id = $1::uuid and user_id = $2::uuid and ended_at is null and expires_at > now()
      and attempts < $3::int
    returning attempts, ended_at is not null as ended$sql$, array[:'c2', :'u1', '5'])::text,
    pg_temp.rows14($sql$update authsec.email_challenges
    set attempts = attempts + 1,
      ended_at = case when attempts + 1 >= $3::int then now() else null end
    where id = $1::uuid and user_id = $2::uuid and ended_at is null and expires_at > now()
      and attempts < $3::int
    returning attempts, ended_at is not null as ended$sql$, array[:'c2', :'u1', '5'])::text,
    pg_temp.rows14($sql$update authsec.email_challenges
    set attempts = attempts + 1,
      ended_at = case when attempts + 1 >= $3::int then now() else null end
    where id = $1::uuid and user_id = $2::uuid and ended_at is null and expires_at > now()
      and attempts < $3::int
    returning attempts, ended_at is not null as ended$sql$, array[:'c2', :'u1', '5'])::text,
    pg_temp.rows14($sql$update authsec.email_challenges
    set attempts = attempts + 1,
      ended_at = case when attempts + 1 >= $3::int then now() else null end
    where id = $1::uuid and user_id = $2::uuid and ended_at is null and expires_at > now()
      and attempts < $3::int
    returning attempts, ended_at is not null as ended$sql$, array[:'c2', :'u1', '5'])::text,
    (pg_temp.rows14($sql$select id, user_id, link_id, code_hash, expires_at, attempts
    from authsec.email_challenges
    where link_id = $1::uuid and ended_at is null and expires_at > now()
    order by created_at desc, id desc
    limit 1$sql$, array[:'l1']))::text],
  array['[]', '[{"ended": false, "attempts": 1}]', 'ok:1', '[{"ended": false, "attempts": 2}]',
        '[{"ended": false, "attempts": 3}]', '[{"ended": false, "attempts": 4}]',
        '[{"ended": true, "attempts": 5}]', '[]', '[]'],
  'EMAIL_WRONG_SQL counts a try only for the code''s own person; the fifth ends it, a sixth changes nothing');

select is(
  array[
    (pg_temp.rows14($sql$select exists (
      select 1 from authsec.email_code_failures f
      where f.user_id = $1::uuid and f.at > now() - make_interval(hours => $3::int)
        and (select count(*) from authsec.email_code_failures g
             where g.user_id = f.user_id and g.at > f.at - make_interval(hours => $3::int)
               and g.at <= f.at) >= $2::int
    ) as locked$sql$, array[:'u1', '10', '24']) -> 0 ->> 'locked'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_code_failures (user_id, challenge_id, at)
          select %L, %L, now() - make_interval(hours => g) from generate_series(1, 9) g $q$, :'u1', :'c2')),
    (pg_temp.rows14($sql$select exists (
      select 1 from authsec.email_code_failures f
      where f.user_id = $1::uuid and f.at > now() - make_interval(hours => $3::int)
        and (select count(*) from authsec.email_code_failures g
             where g.user_id = f.user_id and g.at > f.at - make_interval(hours => $3::int)
               and g.at <= f.at) >= $2::int
    ) as locked$sql$, array[:'u1', '10', '24']) -> 0 ->> 'locked'),
    pg_temp.run14($sql$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$, array[:'c9', :'u3', :'l3', repeat('9', 64), (now() + interval '10 minutes')::text]),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_code_failures (user_id, challenge_id, at)
          select %L, %L, now() - interval '30 hours' - make_interval(mins => g) from generate_series(1, 12) g $q$, :'u3', :'c9')),
    (pg_temp.rows14($sql$select exists (
      select 1 from authsec.email_code_failures f
      where f.user_id = $1::uuid and f.at > now() - make_interval(hours => $3::int)
        and (select count(*) from authsec.email_code_failures g
             where g.user_id = f.user_id and g.at > f.at - make_interval(hours => $3::int)
               and g.at <= f.at) >= $2::int
    ) as locked$sql$, array[:'u3', '10', '24']) -> 0 ->> 'locked'),
    (pg_temp.rows14($sql$select exists (
      select 1 from authsec.email_code_failures f
      where f.user_id = $1::uuid and f.at > now() - make_interval(hours => $3::int)
        and (select count(*) from authsec.email_code_failures g
             where g.user_id = f.user_id and g.at > f.at - make_interval(hours => $3::int)
               and g.at <= f.at) >= $2::int
    ) as locked$sql$, array[:'u2', '10', '24']) -> 0 ->> 'locked')],
  array['false', 'ok:9', 'true', 'ok:1', 'ok:12', 'false', 'false'],
  'EMAIL_LOCKED_SQL: 10 wrong codes within 24 hours lock it (1 does not); 12 that ended more than 24 hours ago no longer do');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
      format($q$ update authsec.email_code_failures set at = now() where user_id = %L $q$, :'u1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
      format($q$ delete from authsec.email_code_failures where user_id = %L $q$, :'u1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
      format($q$ update authsec.email_challenges set code_hash = repeat('9', 64) where id = %L $q$, :'c2')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
      format($q$ update authsec.email_challenges set attempts = 0 where id = %L $q$, :'c2')),
    pg_temp.run14($sql$insert into authsec.email_code_failures (user_id, challenge_id)
    values ($1::uuid, $2::uuid)$sql$, array[:'u2', :'c2'])],
  array['42501', '42501', '42501', 'P0001', '23503'],
  'a failure is never changed or removed; a code''s hash never changes; tries never go back; a failure is its code''s own person''s');

-- Nobody but auth-security as system ----------------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', 'select 1 from authsec.email_factors'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', 'select 1 from authsec.email_challenges'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', 'select 1 from authsec.email_code_failures'),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version) values (gen_random_uuid(), %L, repeat('a', 64), 1) $q$, :'u3')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ insert into authsec.email_challenges (id, user_id, link_id, code_hash, expires_at)
          values (gen_random_uuid(), %L, %L, repeat('a', 64), now() + interval '10 minutes') $q$, :'u1', :'l1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ insert into authsec.email_code_failures (user_id, challenge_id) values (%L, %L) $q$, :'u1', :'c2')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ update authsec.email_factors set removed_at = now() where id = %L $q$, :'e1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ update authsec.email_challenges set ended_at = now() where id = %L $q$, :'c9')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ update authsec.email_code_failures set at = now() where user_id = %L $q$, :'u1'))],
  array['ok:0', 'ok:0', 'ok:0', '42501', '42501', '42501', 'ok:0', 'ok:0', '42501'],
  'actor kind user: nothing seen, no insert, no update on any emailed-code table');

select is(
  array[
    pg_temp.as_actor('svc_notify_app', '{"actor_kind": "system"}', 'select 1 from authsec.email_factors'),
    pg_temp.as_actor('svc_notify_app', '{"actor_kind": "system"}', 'select 1 from authsec.email_challenges'),
    pg_temp.as_actor('svc_notify_app', '{"actor_kind": "system"}', 'select 1 from authsec.email_code_failures'),
    pg_temp.try_as('svc_notify_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version) values (gen_random_uuid(), %L, repeat('a', 64), 1) $q$, :'u3')),
    pg_temp.try_as('svc_notify_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.email_challenges set ended_at = now() where id = %L $q$, :'c9'))],
  array['42501', '42501', '42501', '42501', '42501'],
  'notification-service''s role, even as system, neither reads nor writes an emailed-code table');

-- Passing, the pass, its use -----------------------------------------------------------------------
select is(
  array[
    pg_temp.run14($sql$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$, array[:'c3', :'u1', :'l1', repeat('4', 64), (now() + interval '10 minutes')::text]),
    (pg_temp.rows14($sql$update authsec.email_challenges
    set ended_at = now(), passed_at = now(), email_factor_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ended_at is null and expires_at > now() and attempts < $5::int
    returning id$sql$, array[:'c3', :'e1', repeat('b', 64), (now() + interval '5 minutes')::text, '5']) -> 0 ->> 'id'),
    (pg_temp.rows14($sql$update authsec.email_challenges
    set ended_at = now(), passed_at = now(), email_factor_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ended_at is null and expires_at > now() and attempts < $5::int
    returning id$sql$, array[:'c3', :'e1', repeat('7', 64), (now() + interval '5 minutes')::text, '5']))::text,
    (pg_temp.rows14($sql$select c.id from authsec.email_challenges c
    where c.link_id = $1::uuid and c.user_id = $2::uuid and c.pass_hash = $3::text
      and c.pass_used_at is null and c.voided_at is null and c.pass_expires_at > now()
      and exists (
        select 1 from authsec.email_factors e
        join authsec.factor_state f on f.email_factor_id = e.id
        where e.id = c.email_factor_id and e.user_id = c.user_id and e.confirmed_at is not null and e.removed_at is null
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))$sql$, array[:'l1', :'u1', repeat('b', 64)]) -> 0 ->> 'id'),
    (pg_temp.rows14($sql$select c.id from authsec.email_challenges c
    where c.link_id = $1::uuid and c.user_id = $2::uuid and c.pass_hash = $3::text
      and c.pass_used_at is null and c.voided_at is null and c.pass_expires_at > now()
      and exists (
        select 1 from authsec.email_factors e
        join authsec.factor_state f on f.email_factor_id = e.id
        where e.id = c.email_factor_id and e.user_id = c.user_id and e.confirmed_at is not null and e.removed_at is null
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))$sql$, array[:'l2', :'u1', repeat('b', 64)]))::text,
    (pg_temp.rows14($sql$select c.id from authsec.email_challenges c
    where c.link_id = $1::uuid and c.user_id = $2::uuid and c.pass_hash = $3::text
      and c.pass_used_at is null and c.voided_at is null and c.pass_expires_at > now()
      and exists (
        select 1 from authsec.email_factors e
        join authsec.factor_state f on f.email_factor_id = e.id
        where e.id = c.email_factor_id and e.user_id = c.user_id and e.confirmed_at is not null and e.removed_at is null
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))$sql$, array[:'l1', :'u2', repeat('b', 64)]))::text,
    (pg_temp.rows14($sql$update authsec.email_challenges c set pass_used_at = now()
    where c.link_id = $1::uuid and c.user_id = $2::uuid and c.pass_hash = $3::text
      and c.pass_used_at is null and c.voided_at is null and c.pass_expires_at > now()
      and exists (
        select 1 from authsec.email_factors e
        join authsec.factor_state f on f.email_factor_id = e.id
        where e.id = c.email_factor_id and e.user_id = c.user_id and e.confirmed_at is not null and e.removed_at is null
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))
    returning c.id$sql$, array[:'l1', :'u1', repeat('b', 64)]) -> 0 ->> 'id'),
    (pg_temp.rows14($sql$update authsec.email_challenges c set pass_used_at = now()
    where c.link_id = $1::uuid and c.user_id = $2::uuid and c.pass_hash = $3::text
      and c.pass_used_at is null and c.voided_at is null and c.pass_expires_at > now()
      and exists (
        select 1 from authsec.email_factors e
        join authsec.factor_state f on f.email_factor_id = e.id
        where e.id = c.email_factor_id and e.user_id = c.user_id and e.confirmed_at is not null and e.removed_at is null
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))
    returning c.id$sql$, array[:'l1', :'u1', repeat('b', 64)]))::text,
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
      format($q$ update authsec.email_challenges set pass_used_at = null where id = %L $q$, :'c3'))],
  array['ok:1', :'c3', '[]', :'c3', '[]', '[]', :'c3', '[]', 'P0001'],
  'EMAIL_PASS_SQL passes a live code once; the pass is valid only for its link and person, and used once (a use is final)');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_challenges (id, user_id, link_id, code_hash, created_at, expires_at)
          values (%L, %L, %L, repeat('5', 64), now() - interval '20 minutes', now() - interval '10 minutes') $q$,
      :'c4', :'u1', :'l1')),
    (pg_temp.rows14($sql$update authsec.email_challenges
    set ended_at = now(), passed_at = now(), email_factor_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ended_at is null and expires_at > now() and attempts < $5::int
    returning id$sql$, array[:'c4', :'e1', repeat('6', 64), (now() + interval '5 minutes')::text, '5']))::text,
    pg_temp.run14($sql$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$, array[:'c5', :'u2', :'l2', repeat('8', 64), (now() + interval '10 minutes')::text]),
    (pg_temp.rows14($sql$update authsec.email_challenges
    set ended_at = now(), passed_at = now(), email_factor_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ended_at is null and expires_at > now() and attempts < $5::int
    returning id$sql$, array[:'c5', :'e1', repeat('6', 64), (now() + interval '5 minutes')::text, '5']))::text,
    (pg_temp.rows14($sql$update authsec.email_challenges
    set ended_at = now(), passed_at = now(), email_factor_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ended_at is null and expires_at > now() and attempts < $5::int
    returning id$sql$, array[:'c5', :'e2', repeat('6', 64), (now() + interval '20 minutes')::text, '5']))::text,
    pg_temp.run14($sql$update authsec.email_challenges set ended_at = now()
    where id = $1::uuid and ended_at is null$sql$, array[:'c5']),
    pg_temp.run14($sql$update authsec.email_challenges set ended_at = now()
    where id = $1::uuid and ended_at is null$sql$, array[:'c5'])],
  array['ok:1', '[]', 'ok:1', '"23503"', '"23514"', 'ok:1', 'ok:0'],
  'an expired code never passes; a pass names the code''s own person''s email and lives 10 minutes at most; END_SQL ends a code once');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_challenges (id, user_id, link_id, code_hash, created_at, expires_at,
            ended_at, passed_at, email_factor_id, pass_hash, pass_expires_at)
          values (%L, %L, %L, repeat('a', 64), now() - interval '20 minutes', now() - interval '10 minutes',
            now() - interval '15 minutes', now() - interval '15 minutes', %L, repeat('e', 64),
            now() - interval '12 minutes') $q$,
      :'c10', :'u1', :'l1', :'e1')),
    (pg_temp.rows14($sql$update authsec.email_challenges c set pass_used_at = now()
    where c.link_id = $1::uuid and c.user_id = $2::uuid and c.pass_hash = $3::text
      and c.pass_used_at is null and c.voided_at is null and c.pass_expires_at > now()
      and exists (
        select 1 from authsec.email_factors e
        join authsec.factor_state f on f.email_factor_id = e.id
        where e.id = c.email_factor_id and e.user_id = c.user_id and e.confirmed_at is not null and e.removed_at is null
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))
    returning c.id$sql$, array[:'l1', :'u1', repeat('e', 64)]))::text,
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
      format($q$ update authsec.email_challenges set pass_used_at = now() where id = %L $q$, :'c10'))],
  array['ok:1', '[]', 'P0001'],
  'an expired pass is never used: the statement skips it and the table refuses it');

-- A freeze voids live codes and unused passes; a removed email's pass is dead -----------------------
select is(
  array[
    pg_temp.run14($sql$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$, array[:'c6', :'u1', :'l1', repeat('6', 64), (now() + interval '10 minutes')::text]),
    (pg_temp.rows14($sql$update authsec.email_challenges
    set ended_at = now(), passed_at = now(), email_factor_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ended_at is null and expires_at > now() and attempts < $5::int
    returning id$sql$, array[:'c6', :'e1', repeat('c', 64), (now() + interval '5 minutes')::text, '5']) -> 0 ->> 'id'),
    pg_temp.run14($sql$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$, array[:'c7', :'u1', :'l1', repeat('7', 64), (now() + interval '10 minutes')::text]),
    (select string_agg(e ->> 'id', ',' order by e ->> 'id')
       from jsonb_array_elements(pg_temp.rows14($sql$update authsec.email_challenges
    set ended_at = coalesce(ended_at, now()), voided_at = now()
    where user_id = $1::uuid and voided_at is null
      and ((ended_at is null and expires_at > now())
        or (pass_hash is not null and pass_used_at is null and pass_expires_at > now()))
    returning id$sql$, array[:'u1'])) e),
    (pg_temp.rows14($sql$update authsec.email_challenges
    set ended_at = coalesce(ended_at, now()), voided_at = now()
    where user_id = $1::uuid and voided_at is null
      and ((ended_at is null and expires_at > now())
        or (pass_hash is not null and pass_used_at is null and pass_expires_at > now()))
    returning id$sql$, array[:'u1']))::text,
    (pg_temp.rows14($sql$select c.id from authsec.email_challenges c
    where c.link_id = $1::uuid and c.user_id = $2::uuid and c.pass_hash = $3::text
      and c.pass_used_at is null and c.voided_at is null and c.pass_expires_at > now()
      and exists (
        select 1 from authsec.email_factors e
        join authsec.factor_state f on f.email_factor_id = e.id
        where e.id = c.email_factor_id and e.user_id = c.user_id and e.confirmed_at is not null and e.removed_at is null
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))$sql$, array[:'l1', :'u1', repeat('c', 64)]))::text,
    (pg_temp.rows14($sql$select id, user_id, link_id, code_hash, expires_at, attempts
    from authsec.email_challenges
    where link_id = $1::uuid and ended_at is null and expires_at > now()
    order by created_at desc, id desc
    limit 1$sql$, array[:'l1']))::text,
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
      format($q$ update authsec.email_challenges set pass_used_at = now() where id = %L $q$, :'c6'))],
  array['ok:1', :'c6', 'ok:1',
        :'c6' || ',' || :'c7',
        '[]', '[]', '[]', 'P0001'],
  'EMAIL_CODES_VOID_SQL voids the live code and the unused pass (a used or expired one stays), once; a voided row is final');

select is(
  array[
    pg_temp.run14($sql$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$, array[:'c8', :'u1', :'l1', repeat('8', 64), (now() + interval '10 minutes')::text]),
    (pg_temp.rows14($sql$update authsec.email_challenges
    set ended_at = now(), passed_at = now(), email_factor_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ended_at is null and expires_at > now() and attempts < $5::int
    returning id$sql$, array[:'c8', :'e1', repeat('d', 64), (now() + interval '5 minutes')::text, '5']) -> 0 ->> 'id'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
      format($q$ update authsec.email_factors set removed_at = now() where id = %L $q$, :'e1')),
    (pg_temp.rows14($sql$select c.id from authsec.email_challenges c
    where c.link_id = $1::uuid and c.user_id = $2::uuid and c.pass_hash = $3::text
      and c.pass_used_at is null and c.voided_at is null and c.pass_expires_at > now()
      and exists (
        select 1 from authsec.email_factors e
        join authsec.factor_state f on f.email_factor_id = e.id
        where e.id = c.email_factor_id and e.user_id = c.user_id and e.confirmed_at is not null and e.removed_at is null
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))$sql$, array[:'l1', :'u1', repeat('d', 64)]))::text,
    (pg_temp.rows14($sql$update authsec.email_challenges c set pass_used_at = now()
    where c.link_id = $1::uuid and c.user_id = $2::uuid and c.pass_hash = $3::text
      and c.pass_used_at is null and c.voided_at is null and c.pass_expires_at > now()
      and exists (
        select 1 from authsec.email_factors e
        join authsec.factor_state f on f.email_factor_id = e.id
        where e.id = c.email_factor_id and e.user_id = c.user_id and e.confirmed_at is not null and e.removed_at is null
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))
    returning c.id$sql$, array[:'l1', :'u1', repeat('d', 64)]))::text,
    (pg_temp.rows14($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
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
    limit 1$sql$, array[:'u1']))::text,
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
      format($q$ update authsec.email_factors set removed_at = null where id = %L $q$, :'e1'))],
  array['ok:1', :'c8', 'ok:1', '[]', '[]', '[]', 'P0001'],
  'a pass dies with its email: removed, it no longer counts, its pass is neither valid nor usable, and a removal is final');

-- The 0013 rules hold for an email factor (0014's header) --------------------------------------------
select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set counts_from = now() - interval '2 hours' where id = %L $q$, :'f2')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set counts_from = null where id = %L $q$, :'f2')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, email_factor_id, counts_from, created_at)
          values (gen_random_uuid(), %L, 'email', %L, now() - interval '1 day', now()) $q$, :'u3', :'e3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, email_factor_id) values (%L, %L, 'email', %L) $q$,
      :'f3', :'u3', :'e3')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set counts_from = now() - interval '1 hour' where id = %L $q$, :'f3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set cancelled_at = now(), cancelled_by = 'customer' where id = %L $q$, :'f3')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set cancelled_at = null, cancelled_by = null where id = %L $q$, :'f3')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set counts_from = now() + interval '80 hours' where id = %L $q$, :'f3'))],
  array['P0001', 'P0001', '23514', 'ok:1', 'P0001', 'ok:1', 'P0001', 'P0001'],
  'an email factor: counts_from never moves earlier, is never cleared or backdated; a cancel is final');

select * from finish();
rollback;
