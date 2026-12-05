-- auth-security-service step 6 slice 6 part 3b-2: a first factor added later (migration 0017;
-- D-079, D-081 C16, C19, D-094 item 5, D-096 items 3 to 5). The factor purposes' limits, the
-- waiting factor's column and its rights, the 72 hours paused by a SIM-change block, PIN lock or
-- reset-required (and by nothing else), a freeze or the cancel link cancelling only what does not
-- count, the 3-per-7-days page limit, other actors refused, and every new or changed statement of
-- src/db.ts verbatim.
\ir helpers.psql

select plan(13);

\set u1 00000000-0000-4000-8000-00000000b171
\set u2 00000000-0000-4000-8000-00000000b172
\set u3 00000000-0000-4000-8000-00000000b173
\set u4 00000000-0000-4000-8000-00000000b174
\set u5 00000000-0000-4000-8000-00000000b175
\set u6 00000000-0000-4000-8000-00000000b176
\set k1 00000000-0000-7000-8000-00000000b181
\set k2 00000000-0000-7000-8000-00000000b182
\set k3 00000000-0000-7000-8000-00000000b183
\set k4 00000000-0000-7000-8000-00000000b184
\set k5 00000000-0000-7000-8000-00000000b185
\set k6 00000000-0000-7000-8000-00000000b186
\set k7 00000000-0000-7000-8000-00000000b187
\set k8 00000000-0000-7000-8000-00000000b188
\set f1 00000000-0000-7000-8000-00000000b191
\set f2 00000000-0000-7000-8000-00000000b192
\set f3 00000000-0000-7000-8000-00000000b193
\set f4 00000000-0000-7000-8000-00000000b194
\set f5 00000000-0000-7000-8000-00000000b195
\set f6 00000000-0000-7000-8000-00000000b196
\set f7 00000000-0000-7000-8000-00000000b197
\set f8 00000000-0000-7000-8000-00000000b198
\set f9 00000000-0000-7000-8000-00000000b199
\set e1 00000000-0000-7000-8000-00000000b1a1
\set l1 00000000-0000-7000-8000-00000000b1b1
\set l2 00000000-0000-7000-8000-00000000b1b2
\set l3 00000000-0000-7000-8000-00000000b1b3

-- Runs `p_sql` as svc_auth_app with actor kind system: its rows as JSON, or the SQLSTATE.
create function pg_temp.rows17(p_sql text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using p[1], p[2], p[3], p[4], p[5], p[6];
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- The ids a statement answered, sorted.
create function pg_temp.ids17(p_rows jsonb, p_key text default 'id') returns text
language sql as $$
  select coalesce(string_agg(x ->> p_key, ',' order by x ->> p_key), '')
  from jsonb_array_elements(case when jsonb_typeof(p_rows) = 'array' then p_rows else '[]' end) x
$$;

-- The column and its rights -------------------------------------------------------------------------
select is(
  array[
    (select format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text from pg_attribute a
     where a.attrelid = 'authsec.factor_state'::regclass and a.attname = 'waits_from')::text,
    has_column_privilege('svc_auth_app', 'authsec.factor_state', 'waits_from', 'insert')::text,
    has_column_privilege('svc_auth_app', 'authsec.factor_state', 'waits_from', 'update')::text],
  array['timestamp with time zone:false', 'true', 'false'],
  'factor_state.waits_from: set once at insert, never updated');

-- The factor purposes --------------------------------------------------------------------------------
select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at) values
          (gen_random_uuid(), repeat('1', 64), %L, 'factor', now() + interval '15 minutes'),
          (gen_random_uuid(), repeat('2', 64), %L, 'factor_cancel', now() + interval '72 hours') $q$,
      :'u1', :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at) values
          (gen_random_uuid(), repeat('3', 64), %L, 'factor', now() + interval '16 minutes') $q$, :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at) values
          (gen_random_uuid(), repeat('4', 64), %L, 'factor_cancel', now() + interval '73 hours') $q$, :'u1'))],
  array['ok:2', '23514', '23514'],
  'a factor link lives 15 minutes at most, a factor-cancel link 72 hours at most');

-- Rows to work with: passkeys k1..k7 of u1..u5, and u4's waiting email ---------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id, created_at) values
          (%L, %L, 'AQIDBAUGBwgJCgsMDQ4PEQ', '\x0102030405060708090a0b0c0d0e0f11', 'secure.heydovo.test', now() - interval '100 hours'),
          (%L, %L, 'AgIDBAUGBwgJCgsMDQ4PEQ', '\x0202030405060708090a0b0c0d0e0f11', 'secure.heydovo.test', now() - interval '100 hours'),
          (%L, %L, 'AwIDBAUGBwgJCgsMDQ4PEQ', '\x0302030405060708090a0b0c0d0e0f11', 'secure.heydovo.test', now() - interval '100 hours'),
          (%L, %L, 'BAIDBAUGBwgJCgsMDQ4PEQ', '\x0402030405060708090a0b0c0d0e0f11', 'secure.heydovo.test', now() - interval '100 hours'),
          (%L, %L, 'BQIDBAUGBwgJCgsMDQ4PEQ', '\x0502030405060708090a0b0c0d0e0f11', 'secure.heydovo.test', now()),
          (%L, %L, 'BgIDBAUGBwgJCgsMDQ4PEQ', '\x0602030405060708090a0b0c0d0e0f11', 'secure.heydovo.test', now() - interval '100 hours'),
          (%L, %L, 'BwIDBAUGBwgJCgsMDQ4PEQ', '\x0702030405060708090a0b0c0d0e0f11', 'secure.heydovo.test', now()) $q$,
      :'k1', :'u1', :'k2', :'u1', :'k3', :'u2', :'k4', :'u3', :'k5', :'u4', :'k6', :'u5', :'k7', :'u1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, passkey_id, waits_from, created_at) values
          (%L, %L, 'passkey', %L, now() - interval '73 hours', now() - interval '73 hours'),
          (%L, %L, 'passkey', %L, now() - interval '71 hours', now() - interval '71 hours'),
          (%L, %L, 'passkey', %L, now() - interval '80 hours', now() - interval '80 hours'),
          (%L, %L, 'passkey', %L, now() - interval '80 hours', now() - interval '80 hours'),
          (%L, %L, 'passkey', %L, now() - interval '80 hours', now() - interval '80 hours'),
          (%L, %L, 'passkey', %L, null, now()) $q$,
      :'f1', :'u1', :'k1', :'f2', :'u1', :'k2', :'f3', :'u2', :'k3', :'f4', :'u3', :'k4',
      :'f7', :'u5', :'k6', :'f8', :'u1', :'k7')),
    -- u2: a SIM-change block of 15 hours inside the wait (80 - 15 = 65 hours: still waiting).
    -- u3: a freeze of 20 hours (no pause: a freeze cancels instead) and a PIN lock that ended before
    -- the wait began.
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until, lifted_at) values
          (gen_random_uuid(), 'user', %L, 'sim_change', now() - interval '20 hours', now() - interval '5 hours', null),
          (gen_random_uuid(), 'user', %L, 'frozen', now() - interval '40 hours', null, now() - interval '20 hours'),
          (gen_random_uuid(), 'user', %L, 'locked', now() - interval '99 hours', null, now() - interval '90 hours') $q$,
      :'u2', :'u3', :'u3')),
    -- u5: the PIN went reset-required 70 hours into the wait (a column of pins, never a block row).
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version, reset_required_at) values
          (%L, '$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 1, now() - interval '10 hours') $q$,
      :'u5'))],
  array['ok:7', 'ok:6', 'ok:3', 'ok:1'],
  'svc_auth_app (system) adds passkeys, their factors (one a setup factor still pending), blocks and a reset-required PIN');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, passkey_id, counts_from, waits_from) values
          (%L, %L, 'passkey', %L, now(), now()) $q$, :'f5', :'u4', :'k5')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, passkey_id, waits_from, created_at) values
          (%L, %L, 'passkey', %L, now() - interval '1 hour', now()) $q$, :'f5', :'u4', :'k5')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set counts_from = now() where id = %L $q$, :'f2')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set waits_from = now() - interval '100 hours' where id = %L $q$, :'f2'))],
  array['23514', '23514', '23514', '42501'],
  'a waiting factor never also has counts_from, never waits from before it was made, and its wait is never moved');

-- The 72 hours and their pause -------------------------------------------------------------------------
select is(
  array[
    pg_temp.ids17(pg_temp.rows17($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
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
    order by p.created_at, p.id$sql$, array[:'u1', 'secure.heydovo.test'])),
    pg_temp.ids17(pg_temp.rows17($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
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
    pg_temp.ids17(pg_temp.rows17($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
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
    order by p.created_at, p.id$sql$, array[:'u3', 'secure.heydovo.test'])),
    pg_temp.ids17(pg_temp.rows17($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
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
  array[:'k1', '', :'k4', ''],
  'PASSKEYS_COUNTING_SQL: a waiting factor counts after 72 hours, the SIM-change block''s 15 hours not counted, a freeze and an earlier lock not pausing, held while reset-required before its 72 hours');

select is(
  array[
    pg_temp.ids17(pg_temp.rows17($sql$update authsec.factor_state f
    set cancelled_at = now(), cancelled_by = $2::text
    where f.user_id = $1::uuid and f.cancelled_at is null and not (f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
      and ($2::text <> 'customer' or f.waits_from is not null)
    returning f.id$sql$, array[:'u1', 'customer'])),
    pg_temp.rows17('select coalesce(cancelled_by, ''counting'') as c from authsec.factor_state where id = $1::uuid',
      array[:'f2']) -> 0 ->> 'c',
    pg_temp.rows17('select coalesce(cancelled_by, ''counting'') as c from authsec.factor_state where id = $1::uuid',
      array[:'f1']) -> 0 ->> 'c',
    pg_temp.ids17(pg_temp.rows17($sql$update authsec.factor_state f
    set cancelled_at = now(), cancelled_by = $2::text
    where f.user_id = $1::uuid and f.cancelled_at is null and not (f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
      and ($2::text <> 'customer' or f.waits_from is not null)
    returning f.id$sql$, array[:'u2', 'freeze'])),
    pg_temp.ids17(pg_temp.rows17($sql$update authsec.factor_state f
    set cancelled_at = now(), cancelled_by = $2::text
    where f.user_id = $1::uuid and f.cancelled_at is null and not (f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
      and ($2::text <> 'customer' or f.waits_from is not null)
    returning f.id$sql$, array[:'u3', 'freeze'])),
    pg_temp.ids17(pg_temp.rows17($sql$update authsec.factor_state f
    set cancelled_at = now(), cancelled_by = $2::text
    where f.user_id = $1::uuid and f.cancelled_at is null and not (f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
      and ($2::text <> 'customer' or f.waits_from is not null)
    returning f.id$sql$, array[:'u1', 'freeze']))],
  array[:'f2', 'customer', 'counting', :'f3', '', :'f8'],
  'FACTOR_CANCEL_PENDING_SQL: the cancel link cancels only factors added later and not counting yet; a freeze any not counting yet');

-- The changed inserts ------------------------------------------------------------------------------------
select is(
  array[
    pg_temp.rows17($sql$insert into authsec.factor_state
      (id, user_id, kind, passkey_id, counts_from, waits_from)
    values ($1::uuid, $2::uuid, 'passkey', $3::uuid,
      case when $4::boolean then null else now() end, case when $4::boolean then now() end)$sql$ || ' returning (counts_from is null)::text as c, (waits_from is not null)::text as w',
      array[:'f5', :'u4', :'k5', 'true']) -> 0 ->> 'c',
    pg_temp.rows17('select (waits_from is not null)::text as w from authsec.factor_state where id = $1::uuid',
      array[:'f5']) -> 0 ->> 'w'],
  array['true', 'true'],
  'FACTOR_INSERT_SQL: from the factor page the passkey waits');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_factors (id, user_id, address_hash, key_version) values
          (%L, %L, repeat('ab', 32), 1) $q$, :'e1', :'u4')),
    pg_temp.rows17($sql$insert into authsec.factor_state
      (id, user_id, kind, email_factor_id, counts_from, waits_from)
    values ($1::uuid, $2::uuid, 'email', $3::uuid, null, case when $4::boolean then now() end)$sql$ || ' returning id', array[:'f6', :'u4', :'e1', 'true']) -> 0 ->> 'id',
    pg_temp.rows17($sql$update authsec.factor_state
    set counts_from = case when waits_from is null then now() end
    where email_factor_id = $1::uuid and cancelled_at is null and counts_from is null
    returning id$sql$, array[:'e1']) -> 0 ->> 'id',
    pg_temp.rows17('select (counts_from is null and waits_from is not null)::text as w from authsec.factor_state where id = $1::uuid',
      array[:'f6']) -> 0 ->> 'w'],
  array['ok:1', :'f6', :'f6', 'true'],
  'EMAIL_FACTOR_STATE_INSERT_SQL waits from the factor page, and EMAIL_COUNTS_NOW_SQL leaves it waiting');

select is(
  array[
    pg_temp.ids17(pg_temp.rows17($sql$update authsec.factor_state f
    set cancelled_at = now(), cancelled_by = $2::text
    where f.user_id = $1::uuid and f.cancelled_at is null and not (f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
      and ($2::text <> 'customer' or f.waits_from is not null)
    returning f.id$sql$, array[:'u4', 'customer'])),
    pg_temp.ids17(pg_temp.rows17($sql$update authsec.email_factors e set removed_at = now()
    where e.user_id = $1::uuid and e.removed_at is null and e.confirmed_at is null
      and exists (select 1 from authsec.factor_state f
      where f.email_factor_id = e.id and f.cancelled_at is not null)
    returning e.id$sql$, array[:'u4'])),
    pg_temp.ids17(pg_temp.rows17($sql$update authsec.email_factors e set removed_at = now()
    where e.user_id = $1::uuid and e.removed_at is null and e.confirmed_at is null
      and exists (select 1 from authsec.factor_state f
      where f.email_factor_id = e.id and f.cancelled_at is not null)
    returning e.id$sql$, array[:'u4']))],
  array[:'f5' || ',' || :'f6', :'e1', ''],
  'EMAIL_CANCELLED_REMOVE_SQL: a cancelled email is removed with it, once');

-- The ticket and the page limit -------------------------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at) values
          (%L, repeat('5', 64), %L, 'factor', now() + interval '15 minutes'),
          (%L, repeat('6', 64), %L, 'setup', now() + interval '30 minutes') $q$,
      :'l1', :'u1', :'l2', :'u3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkey_tickets (id, user_id, setup_link_id, token_hash, expires_at) values
          (gen_random_uuid(), %L, %L, repeat('7', 64), now() + interval '5 minutes'),
          (gen_random_uuid(), %L, %L, repeat('8', 64), now() + interval '5 minutes'),
          (gen_random_uuid(), %L, %L, repeat('9', 64), now() + interval '5 minutes'),
          (gen_random_uuid(), %L, %L, repeat('a', 64), now() + interval '5 minutes') $q$,
      :'u1', :'l1', :'u1', :'l1', :'u1', :'l1', :'u3', :'l2')),
    pg_temp.rows17($sql$select t.id, t.user_id, t.expires_at, t.used_at, t.email_used_at,
      l.purpose = 'factor' or t.email_only as waits, t.email_only
    from authsec.passkey_tickets t join authsec.secure_links l on l.id = t.setup_link_id
    where t.token_hash = $1::text$sql$, array[repeat('7', 64)]) -> 0 ->> 'waits',
    pg_temp.rows17($sql$select t.id, t.user_id, t.expires_at, t.used_at, t.email_used_at,
      l.purpose = 'factor' or t.email_only as waits, t.email_only
    from authsec.passkey_tickets t join authsec.secure_links l on l.id = t.setup_link_id
    where t.token_hash = $1::text$sql$, array[repeat('a', 64)]) -> 0 ->> 'waits'],
  array['ok:2', 'ok:4', 'true', 'false'],
  'PASSKEY_TICKET_FIND_SQL: a ticket from a factor link waits, one from a setup link does not');

-- u1's f2 was cancelled by the customer (the cancel link): a cancel. u6's only cancel is a replaced
-- email (a typo): not one, whatever its pages.
select is(
  array[
    pg_temp.rows17($sql$select exists (
      select 1 from authsec.factor_state
      where user_id = $1::uuid and waits_from is not null and cancelled_by <> 'replaced'
        and cancelled_at > now() - interval '7 days'
    ) and (
      select count(*) from authsec.passkey_tickets t
      join authsec.secure_links l on l.id = t.setup_link_id
      where t.user_id = $1::uuid and (l.purpose = 'factor' or t.email_only)
        and t.created_at > now() - interval '7 days'
    ) >= 3 as limited$sql$, array[:'u1']) -> 0 ->> 'limited',
    pg_temp.rows17($sql$select exists (
      select 1 from authsec.factor_state
      where user_id = $1::uuid and waits_from is not null and cancelled_by <> 'replaced'
        and cancelled_at > now() - interval '7 days'
    ) and (
      select count(*) from authsec.passkey_tickets t
      join authsec.secure_links l on l.id = t.setup_link_id
      where t.user_id = $1::uuid and (l.purpose = 'factor' or t.email_only)
        and t.created_at > now() - interval '7 days'
    ) >= 3 as limited$sql$, array[:'u3']) -> 0 ->> 'limited',
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id) values
          (%L, %L, 'CAIDBAUGBwgJCgsMDQ4PEQ', '\x0802030405060708090a0b0c0d0e0f11', 'secure.heydovo.test') $q$,
      :'k8', :'u6')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, passkey_id, waits_from) values
          (%L, %L, 'passkey', %L, now()) $q$, :'f9', :'u6', :'k8')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set cancelled_at = now(), cancelled_by = 'replaced' where id = %L $q$, :'f9')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at) values
          (%L, repeat('c', 64), %L, 'factor', now() + interval '15 minutes') $q$, :'l3', :'u6')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkey_tickets (id, user_id, setup_link_id, token_hash, expires_at) values
          (gen_random_uuid(), %L, %L, repeat('d', 64), now() + interval '5 minutes'),
          (gen_random_uuid(), %L, %L, repeat('e', 64), now() + interval '5 minutes'),
          (gen_random_uuid(), %L, %L, repeat('f', 64), now() + interval '5 minutes') $q$,
      :'u6', :'l3', :'u6', :'l3', :'u6', :'l3')),
    pg_temp.rows17($sql$select exists (
      select 1 from authsec.factor_state
      where user_id = $1::uuid and waits_from is not null and cancelled_by <> 'replaced'
        and cancelled_at > now() - interval '7 days'
    ) and (
      select count(*) from authsec.passkey_tickets t
      join authsec.secure_links l on l.id = t.setup_link_id
      where t.user_id = $1::uuid and (l.purpose = 'factor' or t.email_only)
        and t.created_at > now() - interval '7 days'
    ) >= 3 as limited$sql$, array[:'u6']) -> 0 ->> 'limited'],
  array['true', 'false', 'ok:1', 'ok:1', 'ok:1', 'ok:1', 'ok:3', 'false'],
  'FACTOR_PAGES_LIMITED_SQL: 3 factor pages in 7 days after a cancel are the limit; none without one, and a replaced email is not one');

-- The factor-cancel page's freeze (D-097 item 5) ---------------------------------------------------------
select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, cause) values
          (gen_random_uuid(), 'user', %L, 'frozen', 'factor_cancel') $q$, :'u2')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, cause) values
          (gen_random_uuid(), 'user', %L, 'frozen', 'fraud') $q$, :'u2'))],
  array['ok:1', '23514'],
  'a freeze may have cause factor_cancel (staff-only), not an unknown one');

-- Other actors -------------------------------------------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', 'select 1 from authsec.factor_state'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, passkey_id, counts_from) values
          (gen_random_uuid(), %L, 'passkey', %L, now()) $q$, :'u4', :'k5')),
    pg_temp.as_actor('svc_notify_app', '{"actor_kind": "system"}', 'select 1 from authsec.factor_state')],
  array['ok:0', '42501', '42501'],
  'actor kind user sees and adds no factor; notification-service''s role reads nothing');

select * from finish();
rollback;
