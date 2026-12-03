-- auth-security-service step 6 slice 6 part 3c: changing and removing a factor (migration 0018;
-- D-079, D-081 A3, C9, D-082 3.7, D-094 item 6, D-096 items 6 and 7). The undo link's limit, its
-- staff-only freeze cause, a confirmed email beside a waiting one, the policies unchanged, other
-- actors refused, and every new statement of src/db.ts verbatim.
\ir helpers.psql

select plan(16);

\set u1 00000000-0000-4000-8000-00000000c181
\set u2 00000000-0000-4000-8000-00000000c182
\set u3 00000000-0000-4000-8000-00000000c183
\set k1 00000000-0000-7000-8000-00000000c191
\set k2 00000000-0000-7000-8000-00000000c192
\set k3 00000000-0000-7000-8000-00000000c193
\set e1 00000000-0000-7000-8000-00000000c1a1
\set e2 00000000-0000-7000-8000-00000000c1a2
\set e3 00000000-0000-7000-8000-00000000c1a3
\set e4 00000000-0000-7000-8000-00000000c1a4
\set e5 00000000-0000-7000-8000-00000000c1a5
\set k4 00000000-0000-7000-8000-00000000c194
\set u4 00000000-0000-4000-8000-00000000c184
\set u5 00000000-0000-4000-8000-00000000c185
\set e6 00000000-0000-7000-8000-00000000c1a6
\set e7 00000000-0000-7000-8000-00000000c1a7
\set e8 00000000-0000-7000-8000-00000000c1a8
\set e9 00000000-0000-7000-8000-00000000c1a9
\set k5 00000000-0000-7000-8000-00000000c195
\set k6 00000000-0000-7000-8000-00000000c196
\set k7 00000000-0000-7000-8000-00000000c197
\set k8 00000000-0000-7000-8000-00000000c198
\set u6 00000000-0000-4000-8000-00000000c186
\set k9 00000000-0000-7000-8000-00000000c199
\set u7 00000000-0000-4000-8000-00000000c187
\set h1 00000000-0000-7000-8000-00000000c1c1
\set h2 00000000-0000-7000-8000-00000000c1c2
\set e10 00000000-0000-7000-8000-00000000c1b0
\set e11 00000000-0000-7000-8000-00000000c1b1
\set e12 00000000-0000-7000-8000-00000000c1b2

-- Runs `p_sql` as svc_auth_app with actor kind system: its rows as JSON, or the SQLSTATE.
create function pg_temp.rows18(p_sql text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using p[1], p[2], p[3];
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- The ids a statement answered, sorted.
create function pg_temp.ids18(p_rows jsonb) returns text
language sql as $$
  select coalesce(string_agg(x ->> 'id', ',' order by x ->> 'id'), '')
  from jsonb_array_elements(case when jsonb_typeof(p_rows) = 'array' then p_rows else '[]' end) x
$$;

-- The undo link and its freeze ------------------------------------------------------------------------
select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at) values
          (gen_random_uuid(), repeat('1', 64), %L, 'factor_undo', now() + interval '72 hours') $q$, :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at) values
          (gen_random_uuid(), repeat('2', 64), %L, 'factor_undo', now() + interval '73 hours') $q$, :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, cause) values
          (gen_random_uuid(), 'user', %L, 'frozen', 'factor_undo') $q$, :'u1'))],
  array['ok:1', '23514', 'ok:1'],
  'a factor-undo link lives 72 hours at most, and its freeze has its own (staff-only) cause');

-- Emails: a confirmed one and its replacement side by side, one waiting at most ----------------------
-- u1: e1 confirmed and counting; e2 its replacement, confirmed 10 hours into its 72; e4 unconfirmed.
-- u3: e3 counting, e5 its replacement, waiting 73 hours: counting now.
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version, confirmed_at, created_at) values
          (%L, %L, repeat('ab', 32), 1, now(), now() - interval '100 hours'),
          (%L, %L, repeat('cd', 32), 1, now(), now() - interval '10 hours'),
          (%L, %L, repeat('ef', 32), 1, now(), now() - interval '100 hours'),
          (%L, %L, repeat('12', 32), 1, null, now()),
          (%L, %L, repeat('34', 32), 1, now(), now() - interval '73 hours') $q$,
      :'e1', :'u1', :'e2', :'u1', :'e3', :'u3', :'e4', :'u1', :'e5', :'u3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, email_factor_id, counts_from, waits_from, created_at) values
          (gen_random_uuid(), %L, 'email', %L, now() - interval '100 hours', null, now() - interval '200 hours'),
          (gen_random_uuid(), %L, 'email', %L, null, now() - interval '10 hours', now() - interval '200 hours'),
          (gen_random_uuid(), %L, 'email', %L, now() - interval '100 hours', null, now() - interval '200 hours'),
          (gen_random_uuid(), %L, 'email', %L, null, now(), now() - interval '200 hours'),
          (gen_random_uuid(), %L, 'email', %L, null, now() - interval '73 hours', now() - interval '200 hours') $q$,
      :'u1', :'e1', :'u1', :'e2', :'u3', :'e3', :'u1', :'e4', :'u3', :'e5')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version) values
          (gen_random_uuid(), %L, repeat('56', 32), 1) $q$, :'u1'))],
  array['ok:5', 'ok:5', '23505'],
  'two confirmed emails may live side by side (D-099 item 1); never two unconfirmed');

select is(
  array[
    pg_temp.ids18(pg_temp.rows18($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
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
    limit 1$sql$, array[:'u1'])),
    pg_temp.ids18(pg_temp.rows18($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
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
    limit 1$sql$, array[:'u3']))],
  array[:'e1', :'e5'],
  'EMAIL_COUNTING_SQL: the replaced email counts until its replacement does, then only the replacement (no gap)');

-- One email change at a time (D-104 item 7): u1's e2 (confirmed, 10 hours in) and e4 (unconfirmed)
-- still wait beside the confirmed e1; u3's e5 has waited 73 hours and counts.
select is(
  array[
    pg_temp.ids18(pg_temp.rows18($sql$select e.id from authsec.email_factors e
    join authsec.factor_state f on f.email_factor_id = e.id and f.user_id = e.user_id
    where e.user_id = $1::uuid and e.removed_at is null and f.waits_from is not null
      and ((f.cancelled_at is null and not (f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))
        or (f.cancelled_at is not null and e.confirmed_at is not null))
      and exists (select 1 from authsec.email_factors o where o.user_id = e.user_id
        and o.id <> e.id and o.removed_at is null and o.confirmed_at is not null)$sql$, array[:'u1'])),
    pg_temp.ids18(pg_temp.rows18($sql$select e.id from authsec.email_factors e
    join authsec.factor_state f on f.email_factor_id = e.id and f.user_id = e.user_id
    where e.user_id = $1::uuid and e.removed_at is null and f.waits_from is not null
      and ((f.cancelled_at is null and not (f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))
        or (f.cancelled_at is not null and e.confirmed_at is not null))
      and exists (select 1 from authsec.email_factors o where o.user_id = e.user_id
        and o.id <> e.id and o.removed_at is null and o.confirmed_at is not null)$sql$, array[:'u3']))],
  array[:'e2' || ',' || :'e4', ''],
  'EMAIL_WAITING_SQL: a replacement still in its 72 hours, confirmed or not; none once it counts');

-- u7: e10 counts; its confirmed replacement e11 was cancelled; e12, unconfirmed, too. e11 blocks
-- until user-service has dropped it (removed_at); e12 never does.
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version, confirmed_at, created_at) values
          (%L, %L, repeat('a1', 32), 1, now(), now() - interval '100 hours'),
          (%L, %L, repeat('a2', 32), 1, now(), now() - interval '5 hours'),
          (%L, %L, repeat('a3', 32), 1, null, now() - interval '1 hour') $q$,
      :'e10', :'u7', :'e11', :'u7', :'e12', :'u7')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, email_factor_id, counts_from, waits_from, cancelled_at, cancelled_by, created_at) values
          (gen_random_uuid(), %L, 'email', %L, now() - interval '100 hours', null, null, null, now() - interval '200 hours'),
          (gen_random_uuid(), %L, 'email', %L, null, now() - interval '5 hours', now(), 'customer', now() - interval '200 hours'),
          (gen_random_uuid(), %L, 'email', %L, null, now() - interval '1 hour', now(), 'customer', now() - interval '200 hours') $q$,
      :'u7', :'e10', :'u7', :'e11', :'u7', :'e12')),
    pg_temp.ids18(pg_temp.rows18($sql$select e.id from authsec.email_factors e
    join authsec.factor_state f on f.email_factor_id = e.id and f.user_id = e.user_id
    where e.user_id = $1::uuid and e.removed_at is null and f.waits_from is not null
      and ((f.cancelled_at is null and not (f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))
        or (f.cancelled_at is not null and e.confirmed_at is not null))
      and exists (select 1 from authsec.email_factors o where o.user_id = e.user_id
        and o.id <> e.id and o.removed_at is null and o.confirmed_at is not null)$sql$, array[:'u7'])),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.email_factors set removed_at = now() where id = %L $q$, :'e11')),
    pg_temp.ids18(pg_temp.rows18($sql$select e.id from authsec.email_factors e
    join authsec.factor_state f on f.email_factor_id = e.id and f.user_id = e.user_id
    where e.user_id = $1::uuid and e.removed_at is null and f.waits_from is not null
      and ((f.cancelled_at is null and not (f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))))
        or (f.cancelled_at is not null and e.confirmed_at is not null))
      and exists (select 1 from authsec.email_factors o where o.user_id = e.user_id
        and o.id <> e.id and o.removed_at is null and o.confirmed_at is not null)$sql$, array[:'u7']))],
  array['ok:3', 'ok:3', :'e11', 'ok:1', ''],
  'EMAIL_WAITING_SQL: a cancelled confirmed replacement blocks until user-service has dropped it');

select is(
  array[
    pg_temp.ids18(pg_temp.rows18($sql$select e.id from authsec.email_factors e
    where e.user_id = $1::uuid and e.removed_at is null and e.confirmed_at is not null
      and (exists (select 1 from authsec.email_factors ne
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))) or exists (select 1 from authsec.factor_state f
        where f.email_factor_id = e.id and f.cancelled_at is not null))$sql$, array[:'u1'])),
    pg_temp.ids18(pg_temp.rows18($sql$select e.id from authsec.email_factors e
    where e.user_id = $1::uuid and e.removed_at is null and e.confirmed_at is not null
      and (exists (select 1 from authsec.email_factors ne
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))) or exists (select 1 from authsec.factor_state f
        where f.email_factor_id = e.id and f.cancelled_at is not null))$sql$, array[:'u3'])),
    pg_temp.ids18(pg_temp.rows18($sql$update authsec.email_factors set removed_at = now()
    where id = $1::uuid and removed_at is null
    returning id$sql$, array[:'e3'])),
    pg_temp.ids18(pg_temp.rows18($sql$update authsec.email_factors set removed_at = now()
    where id = $1::uuid and removed_at is null
    returning id$sql$, array[:'e3'])),
    pg_temp.ids18(pg_temp.rows18($sql$select e.id from authsec.email_factors e
    where e.user_id = $1::uuid and e.removed_at is null and e.confirmed_at is not null
      and (exists (select 1 from authsec.email_factors ne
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))) or exists (select 1 from authsec.factor_state f
        where f.email_factor_id = e.id and f.cancelled_at is not null))$sql$, array[:'u3'])),
    pg_temp.ids18(pg_temp.rows18($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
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
    limit 1$sql$, array[:'u3']))],
  array['', :'e3', :'e3', '', '', :'e5'],
  'EMAILS_DROPPABLE_SQL names a replaced email only once its replacement counts; EMAIL_DROPPED_SQL removes it once (D-100 item 2)');

-- Passkeys: the same rule, and removal spares a waiting one -----------------------------------------------
-- u2: k1 counting, k2 its replacement waiting (10 hours). u3: k3 counting, k4 its replacement counting.
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id, created_at) values
          (%L, %L, 'AQIDBAUGBwgJCgsMDQ4PEg', '\x0102030405060708090a0b0c0d0e0f12', 'secure.heydovo.test', now() - interval '100 hours'),
          (%L, %L, 'AgIDBAUGBwgJCgsMDQ4PEg', '\x0202030405060708090a0b0c0d0e0f12', 'secure.heydovo.test', now() - interval '10 hours'),
          (%L, %L, 'AwIDBAUGBwgJCgsMDQ4PEg', '\x0302030405060708090a0b0c0d0e0f12', 'secure.heydovo.test', now() - interval '100 hours'),
          (%L, %L, 'BAIDBAUGBwgJCgsMDQ4PEg', '\x0402030405060708090a0b0c0d0e0f12', 'secure.heydovo.test', now() - interval '80 hours') $q$,
      :'k1', :'u2', :'k2', :'u2', :'k3', :'u3', :'k4', :'u3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, passkey_id, counts_from, waits_from, created_at) values
          (gen_random_uuid(), %L, 'passkey', %L, now() - interval '100 hours', null, now() - interval '200 hours'),
          (gen_random_uuid(), %L, 'passkey', %L, null, now() - interval '10 hours', now() - interval '200 hours'),
          (gen_random_uuid(), %L, 'passkey', %L, now() - interval '100 hours', null, now() - interval '200 hours'),
          (gen_random_uuid(), %L, 'passkey', %L, null, now() - interval '80 hours', now() - interval '200 hours') $q$,
      :'u2', :'k1', :'u2', :'k2', :'u3', :'k3', :'u3', :'k4')),
    pg_temp.ids18(pg_temp.rows18($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
      p.rp_id, p.transports
    from authsec.passkeys p
    join authsec.factor_state f on f.passkey_id = p.id
    where p.user_id = $1::uuid and p.rp_id = $2::text and p.revoked_at is null and p.flagged_at is null
      and f.user_id = p.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
      and not exists (select 1 from authsec.passkeys np
        join authsec.factor_state nf on nf.passkey_id = np.id
        where np.user_id = p.user_id and np.rp_id = p.rp_id and (np.created_at, np.id) > (p.created_at, p.id)
          and np.revoked_at is null and np.flagged_at is null and nf.user_id = np.user_id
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
    order by p.created_at, p.id$sql$, array[:'u2', 'secure.heydovo.test'])),
    pg_temp.ids18(pg_temp.rows18($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
      p.rp_id, p.transports
    from authsec.passkeys p
    join authsec.factor_state f on f.passkey_id = p.id
    where p.user_id = $1::uuid and p.rp_id = $2::text and p.revoked_at is null and p.flagged_at is null
      and f.user_id = p.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
      and not exists (select 1 from authsec.passkeys np
        join authsec.factor_state nf on nf.passkey_id = np.id
        where np.user_id = p.user_id and np.rp_id = p.rp_id and (np.created_at, np.id) > (p.created_at, p.id)
          and np.revoked_at is null and np.flagged_at is null and nf.user_id = np.user_id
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
    order by p.created_at, p.id$sql$, array[:'u3', 'secure.heydovo.test']))],
  array['ok:4', 'ok:4', :'k1', :'k4'],
  'PASSKEYS_COUNTING_SQL: a replaced passkey counts until its replacement does (D-099 item 2)');

select is(
  array[
    pg_temp.ids18(pg_temp.rows18($sql$update authsec.passkeys p set revoked_at = now()
    where p.user_id = $1::uuid and p.revoked_at is null
      and exists (select 1 from authsec.factor_state f
        where f.passkey_id = p.id and f.user_id = p.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours'))))
    returning p.id$sql$, array[:'u2'])),
    pg_temp.ids18(pg_temp.rows18($sql$update authsec.passkeys p set revoked_at = now()
    where p.user_id = $1::uuid and p.revoked_at is null
      and exists (select 1 from authsec.factor_state f
        where f.passkey_id = p.id and f.user_id = p.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours'))))
    returning p.id$sql$, array[:'u2'])),
    pg_temp.ids18(pg_temp.rows18($sql$update authsec.passkeys p set revoked_at = now()
    where p.user_id = $1::uuid and p.revoked_at is null
      and exists (select 1 from authsec.factor_state f
        where f.passkey_id = p.id and f.user_id = p.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours'))))
    returning p.id$sql$, array[:'u3']))],
  array[:'k1', '', :'k3' || ',' || :'k4'],
  'PASSKEYS_REMOVE_SQL: the passkeys that count or are superseded, once, never one still waiting');

select is(
  array[
    pg_temp.ids18(pg_temp.rows18($sql$update authsec.email_factors set removed_at = now()
    where user_id = $1::uuid and removed_at is null
    returning id, confirm_link_id$sql$, array[:'u1'])),
    pg_temp.ids18(pg_temp.rows18($sql$update authsec.email_factors set removed_at = now()
    where user_id = $1::uuid and removed_at is null
    returning id, confirm_link_id$sql$, array[:'u1'])),
    pg_temp.ids18(pg_temp.rows18($sql$update authsec.factor_state f
    set cancelled_at = now(), cancelled_by = 'replaced'
    where f.email_factor_id = $1::uuid and f.cancelled_at is null and not (f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours'))))
    returning f.id$sql$, array[:'e1'])),
    (pg_temp.ids18(pg_temp.rows18($sql$update authsec.factor_state f
    set cancelled_at = now(), cancelled_by = 'replaced'
    where f.email_factor_id = $1::uuid and f.cancelled_at is null and not (f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours'))))
    returning f.id$sql$, array[:'e4'])) <> '')::text,
    pg_temp.rows18('select f.cancelled_by from authsec.factor_state f where f.email_factor_id = $1::uuid',
      array[:'e4']) -> 0 ->> 'cancelled_by'],
  array[:'e1' || ',' || :'e2' || ',' || :'e4', '', '', 'true', 'replaced'],
  'EMAILS_REMOVE_SQL removes every email once; EMAIL_REMOVED_CANCEL_SQL cancels only a waiting factor, as replaced (no customer cancel, D-100)');

-- Reset-required after a replacement counted (D-099 items 1 and 2) --------------------------------------
-- u4: e6/k5 replaced by e7/k6, which counted 28 hours before; the PIN went reset-required 10 hours ago.
-- u5: e8/k7 replaced by e9/k8, at 70 of their 72 hours when the PIN went reset-required: held back.
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version, reset_required_at) values
          (%L, '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 1, now() - interval '10 hours'),
          (%L, '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 1, now() - interval '10 hours') $q$, :'u4', :'u5')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version, confirmed_at, created_at) values
          (%L, %L, repeat('a1', 32), 1, now(), now() - interval '200 hours'),
          (%L, %L, repeat('a2', 32), 1, now(), now() - interval '100 hours'),
          (%L, %L, repeat('a3', 32), 1, now(), now() - interval '200 hours'),
          (%L, %L, repeat('a4', 32), 1, now(), now() - interval '80 hours') $q$,
      :'e6', :'u4', :'e7', :'u4', :'e8', :'u5', :'e9', :'u5')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id, created_at) values
          (%L, %L, 'BQIDBAUGBwgJCgsMDQ4PEg', '\x0502030405060708090a0b0c0d0e0f12', 'secure.heydovo.test', now() - interval '200 hours'),
          (%L, %L, 'BgIDBAUGBwgJCgsMDQ4PEg', '\x0602030405060708090a0b0c0d0e0f12', 'secure.heydovo.test', now() - interval '100 hours'),
          (%L, %L, 'BwIDBAUGBwgJCgsMDQ4PEg', '\x0702030405060708090a0b0c0d0e0f12', 'secure.heydovo.test', now() - interval '200 hours'),
          (%L, %L, 'CAIDBAUGBwgJCgsMDQ4PEg', '\x0802030405060708090a0b0c0d0e0f12', 'secure.heydovo.test', now() - interval '80 hours') $q$,
      :'k5', :'u4', :'k6', :'u4', :'k7', :'u5', :'k8', :'u5')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, email_factor_id, passkey_id, counts_from, waits_from, created_at) values
          (gen_random_uuid(), %L, 'email', %L, null, now() - interval '200 hours', null, now() - interval '300 hours'),
          (gen_random_uuid(), %L, 'email', %L, null, null, now() - interval '100 hours', now() - interval '300 hours'),
          (gen_random_uuid(), %L, 'email', %L, null, now() - interval '200 hours', null, now() - interval '300 hours'),
          (gen_random_uuid(), %L, 'email', %L, null, null, now() - interval '80 hours', now() - interval '300 hours'),
          (gen_random_uuid(), %L, 'passkey', null, %L, now() - interval '200 hours', null, now() - interval '300 hours'),
          (gen_random_uuid(), %L, 'passkey', null, %L, null, now() - interval '100 hours', now() - interval '300 hours'),
          (gen_random_uuid(), %L, 'passkey', null, %L, now() - interval '200 hours', null, now() - interval '300 hours'),
          (gen_random_uuid(), %L, 'passkey', null, %L, null, now() - interval '80 hours', now() - interval '300 hours') $q$,
      :'u4', :'e6', :'u4', :'e7', :'u5', :'e8', :'u5', :'e9',
      :'u4', :'k5', :'u4', :'k6', :'u5', :'k7', :'u5', :'k8')),
    pg_temp.ids18(pg_temp.rows18($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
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
    limit 1$sql$, array[:'u4'])),
    pg_temp.ids18(pg_temp.rows18($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
      p.rp_id, p.transports
    from authsec.passkeys p
    join authsec.factor_state f on f.passkey_id = p.id
    where p.user_id = $1::uuid and p.rp_id = $2::text and p.revoked_at is null and p.flagged_at is null
      and f.user_id = p.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
      and not exists (select 1 from authsec.passkeys np
        join authsec.factor_state nf on nf.passkey_id = np.id
        where np.user_id = p.user_id and np.rp_id = p.rp_id and (np.created_at, np.id) > (p.created_at, p.id)
          and np.revoked_at is null and np.flagged_at is null and nf.user_id = np.user_id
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
    order by p.created_at, p.id$sql$, array[:'u4', 'secure.heydovo.test'])),
    pg_temp.ids18(pg_temp.rows18($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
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
    limit 1$sql$, array[:'u5'])),
    pg_temp.ids18(pg_temp.rows18($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
      p.rp_id, p.transports
    from authsec.passkeys p
    join authsec.factor_state f on f.passkey_id = p.id
    where p.user_id = $1::uuid and p.rp_id = $2::text and p.revoked_at is null and p.flagged_at is null
      and f.user_id = p.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
      and not exists (select 1 from authsec.passkeys np
        join authsec.factor_state nf on nf.passkey_id = np.id
        where np.user_id = p.user_id and np.rp_id = p.rp_id and (np.created_at, np.id) > (p.created_at, p.id)
          and np.revoked_at is null and np.flagged_at is null and nf.user_id = np.user_id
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
    order by p.created_at, p.id$sql$, array[:'u5', 'secure.heydovo.test']))],
  array['ok:2', 'ok:4', 'ok:4', 'ok:8', :'e7', :'k6', :'e8', :'k7'],
  'reset-required never brings a replaced factor back once its replacement counted, and never lets a waiting one dodge it');

-- u6: k9 waits from 100 hours ago; a SIM-change block from 25 hours ago, still on; reset-required
-- 20 hours ago. At reset-required: 80 - 5 (the block clipped there) = 75 hours: it had counted, so it
-- still counts (now: 100 - 25 = 75). Unclipped, the block's 25 hours would hold it back.
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version, reset_required_at) values
          (%L, '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 1, now() - interval '20 hours') $q$, :'u6')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id, created_at) values
          (%L, %L, 'CQIDBAUGBwgJCgsMDQ4PEg', '\x0902030405060708090a0b0c0d0e0f12', 'secure.heydovo.test', now() - interval '100 hours') $q$,
      :'k9', :'u6')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, passkey_id, waits_from, created_at) values
          (gen_random_uuid(), %L, 'passkey', %L, now() - interval '100 hours', now() - interval '100 hours') $q$,
      :'u6', :'k9')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until, lifted_at) values
          (gen_random_uuid(), 'user', %L, 'sim_change', now() - interval '25 hours', null, null) $q$, :'u6')),
    pg_temp.ids18(pg_temp.rows18($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
      p.rp_id, p.transports
    from authsec.passkeys p
    join authsec.factor_state f on f.passkey_id = p.id
    where p.user_id = $1::uuid and p.rp_id = $2::text and p.revoked_at is null and p.flagged_at is null
      and f.user_id = p.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
      and not exists (select 1 from authsec.passkeys np
        join authsec.factor_state nf on nf.passkey_id = np.id
        where np.user_id = p.user_id and np.rp_id = p.rp_id and (np.created_at, np.id) > (p.created_at, p.id)
          and np.revoked_at is null and np.flagged_at is null and nf.user_id = np.user_id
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
    order by p.created_at, p.id$sql$, array[:'u6', 'secure.heydovo.test']))],
  array['ok:1', 'ok:1', 'ok:1', 'ok:1', :'k9'],
  'a factor whose 72 hours passed before reset-required still counts through it, a block''s pause clipped at reset_required_at');

-- The hold above measures the wait at reset_required_at, so once set it never moves, only clears.
select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.pins set reset_required_at = now() where user_id = %L $q$, :'u6')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.pins set reset_required_at = now() - interval '30 hours' where user_id = %L $q$, :'u6')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.pins set reset_required_at = null where user_id = %L $q$, :'u6')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.pins set reset_required_at = now() where user_id = %L $q$, :'u6'))],
  array['P0001', 'P0001', 'ok:1', 'ok:1'],
  'pins.reset_required_at, once set, never moves: it only clears, and may be set again after');

-- Policies and other actors -----------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec'
     and p.tablename in ('email_factors', 'passkeys', 'factor_state', 'secure_links', 'blocks')
     and p.cmd = 'ALL' and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
     and p.qual like '%actor_kind()%''system''%' and p.with_check like '%actor_kind()%''system''%'),
  5, 'the changed tables keep their policy, svc_auth_app as system');

select is(
  (select array_agg(p.tablename || ':' || n::text order by p.tablename) from (
     select tablename, count(*) as n from pg_policies
     where schemaname = 'authsec'
       and tablename in ('email_factors', 'passkeys', 'factor_state', 'secure_links', 'blocks')
     group by tablename) p),
  array['blocks:1', 'email_factors:1', 'factor_state:1', 'passkeys:1', 'secure_links:1'],
  'and no other policy on them');

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ update authsec.email_factors set removed_at = now() where user_id = %L $q$, :'u3')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ update authsec.passkeys set revoked_at = now() where user_id = %L $q$, :'u3')),
    pg_temp.try_as('svc_notify_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.email_factors set removed_at = now() where user_id = %L $q$, :'u3')),
    pg_temp.try_as('svc_user_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, cause) values
          (gen_random_uuid(), 'user', %L, 'frozen', 'factor_undo') $q$, :'u3'))],
  array['ok:0', 'ok:0', '42501', '42501'],
  'actor kind user removes nothing; notification-service''s and user-service''s roles are refused');

-- D-106 (migration 0020): wrong holder PINs per number over 24 hours, on live codes only.
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.otp_challenges (id, phone_e164, purpose, code_hash, idempotency_key,
          created_at, expires_at, holder_pin_failures) values
          (%L, '+14165550199', 'vendor_staff_phone', repeat('b1', 32), 'otp:holder-1', now(), now() + interval '5 minutes', 0),
          (%L, '+14165550199', 'vendor_staff_phone', repeat('b2', 32), 'otp:holder-2', now() - interval '25 hours', now() - interval '25 hours' + interval '5 minutes', 3) $q$,
      :'h1', :'h2')),
    pg_temp.rows18($sql$update authsec.otp_challenges
    set holder_pin_failures = holder_pin_failures + 1
    where id = $1::uuid and consumed_at is null
    returning id$sql$, array[:'h1'])::text,
    pg_temp.rows18($sql$update authsec.otp_challenges
    set holder_pin_failures = holder_pin_failures + 1
    where id = $1::uuid and consumed_at is null
    returning id$sql$, array[:'h1'])::text,
    pg_temp.rows18($sql$select coalesce(sum(holder_pin_failures), 0)::int as n
    from authsec.otp_challenges
    where phone_e164 = $1 and created_at > now() - interval '24 hours'$sql$, array['+14165550199'])::text,
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.otp_challenges set consumed_at = now() where id = %L $q$, :'h1')),
    pg_temp.rows18($sql$update authsec.otp_challenges
    set holder_pin_failures = holder_pin_failures + 1
    where id = $1::uuid and consumed_at is null
    returning id$sql$, array[:'h1'])::text],
  array['ok:2', '[{"id": "' || :'h1' || '"}]', '[{"id": "' || :'h1' || '"}]', '[{"n": 2}]', 'ok:1', '[]'],
  'HOLDER_PIN_FAIL_SQL counts a live code''s wrong holder PINs, never a spent one; HOLDER_PIN_FAILURES_SQL sums the last 24 hours');

select * from finish();
rollback;
