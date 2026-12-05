-- auth-security-service step 6 slice 6: the passkey tables (migration 0013; D-076, D-081 B2, C3,
-- C5; D-092; D-093), and every passkey statement of the service's src/db.ts, run verbatim as
-- svc_auth_app with actor kind `system` (test/passkey-db.test.ts keeps the texts equal).
\ir helpers.psql

select plan(25);

\set u1 00000000-0000-4000-8000-00000000f101
\set u2 00000000-0000-4000-8000-00000000f102
\set k1 00000000-0000-7000-8000-00000000f111
\set k2 00000000-0000-7000-8000-00000000f112
\set k3 00000000-0000-7000-8000-00000000f113
\set k4 00000000-0000-7000-8000-00000000f114
\set k5 00000000-0000-7000-8000-00000000f115
\set k6 00000000-0000-7000-8000-00000000f116
\set f1 00000000-0000-7000-8000-00000000f141
\set f2 00000000-0000-7000-8000-00000000f142
\set f3 00000000-0000-7000-8000-00000000f143
\set f4 00000000-0000-7000-8000-00000000f144
\set f5 00000000-0000-7000-8000-00000000f145
\set l1 00000000-0000-7000-8000-00000000f121
\set l2 00000000-0000-7000-8000-00000000f122
\set c1 00000000-0000-7000-8000-00000000f131
\set c2 00000000-0000-7000-8000-00000000f132
\set c3 00000000-0000-7000-8000-00000000f133
\set c4 00000000-0000-7000-8000-00000000f134
\set c5 00000000-0000-7000-8000-00000000f135
\set c6 00000000-0000-7000-8000-00000000f136
\set t1 00000000-0000-7000-8000-00000000f151
\set t2 00000000-0000-7000-8000-00000000f152

-- Runs `p_sql` as svc_auth_app with actor kind system and returns its rows as a JSON array, or
-- the SQLSTATE as a JSON string (12's helper).
create function pg_temp.rows13(p_sql text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using p[1], p[2], p[3], p[4], p[5], p[6], p[7];
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- The same for a statement that returns no rows: 'ok:<rows changed>' or the SQLSTATE.
create function pg_temp.run13(p_sql text, p text[]) returns text
language plpgsql as $$
declare
  n bigint;
  outcome text;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    execute p_sql using p[1], p[2], p[3], p[4], p[5], p[6], p[7];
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
          and c.relname in ('passkeys', 'factor_state', 'webauthn_challenges', 'passkey_tickets')
        order by c.relname),
  array['factor_state:true:true', 'passkey_tickets:true:true', 'passkeys:true:true',
        'webauthn_challenges:true:true'],
  'the four passkey tables exist with row level security forced');

select is(
  array(select t || ':' || p
        from unnest(array['passkeys', 'factor_state', 'webauthn_challenges', 'passkey_tickets']) t,
          unnest(array['select', 'insert', 'update', 'delete']) p
        where has_table_privilege('svc_auth_app', 'authsec.' || t, p)
        order by 1),
  array['factor_state:insert', 'factor_state:select', 'passkey_tickets:insert',
        'passkey_tickets:select', 'passkeys:insert', 'passkeys:select',
        'webauthn_challenges:insert', 'webauthn_challenges:select'],
  'svc_auth_app selects and inserts; no table-wide update and no delete');

select is(
  array(select a.attrelid::regclass::text || '.' || a.attname from pg_attribute a
        where a.attrelid in ('authsec.passkeys'::regclass, 'authsec.factor_state'::regclass,
                             'authsec.webauthn_challenges'::regclass,
                             'authsec.passkey_tickets'::regclass)
          and a.attnum > 0 and not a.attisdropped
          and has_column_privilege('svc_auth_app', a.attrelid, a.attname, 'update')
        order by 1),
  array['authsec.factor_state.cancelled_at', 'authsec.factor_state.cancelled_by',
        'authsec.factor_state.counts_from', 'authsec.passkey_tickets.email_used_at',
        'authsec.passkey_tickets.used_at',
        'authsec.passkeys.flagged_at', 'authsec.passkeys.revoked_at',
        'authsec.passkeys.sign_count', 'authsec.webauthn_challenges.pass_expires_at',
        'authsec.webauthn_challenges.pass_hash', 'authsec.webauthn_challenges.pass_used_at',
        'authsec.webauthn_challenges.passed_at', 'authsec.webauthn_challenges.passkey_id',
        'authsec.webauthn_challenges.used_at'],
  'svc_auth_app updates only the sign count, revocation and flag, factor state, challenge and pass use, and ticket use (its email use since 0016)');

select is(
  array(select r.rolname::text from pg_roles r
        where r.rolname in ('anon', 'authenticated', 'service_role', 'svc_user_app', 'svc_wallet_app',
                            'svc_notify_app', 'svc_admin_app')
          and (has_table_privilege(r.oid, 'authsec.passkeys', 'select')
            or has_table_privilege(r.oid, 'authsec.factor_state', 'select')
            or has_table_privilege(r.oid, 'authsec.webauthn_challenges', 'select')
            or has_table_privilege(r.oid, 'authsec.passkey_tickets', 'select'))),
  array[]::text[],
  'no other role reads a passkey table');

-- Rows to work with --------------------------------------------------------------------------------
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at) values
        (%L, repeat('e', 64), %L, 'pin_reset', now() + interval '30 minutes'),
        (%L, repeat('f', 64), %L, 'setup', now() + interval '30 minutes') $q$,
    :'l1', :'u1', :'l2', :'u2')),
  'ok:2',
  'a pin_reset link for one probe person and a setup link for the other');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id)
          values (%L, %L, 'AQIDBAUGBwgJCgsMDQ4PEA', '\x0102030405060708090a0b0c0d0e0f10', 'secure.heydovo.test') $q$,
      :'k1', :'u1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}',
      'select 1 from authsec.webauthn_challenges'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}',
      'select 1 from authsec.passkey_tickets')],
  array['42501', 'ok:0', 'ok:0'],
  'actor kind user: a passkey insert is refused and no challenge or ticket is seen');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, sign_count, rp_id, transports, created_at) values
          (%L, %L, 'AQIDBAUGBwgJCgsMDQ4PEA', '\x0102030405060708090a0b0c0d0e0f10', 5, 'secure.heydovo.test', '{internal,hybrid}', now() - interval '2 hours'),
          (%L, %L, 'AgIDBAUGBwgJCgsMDQ4PEA', '\x0202030405060708090a0b0c0d0e0f10', 0, 'secure.heydovo.test', '{}', now() - interval '1 hour'),
          (%L, %L, 'AwIDBAUGBwgJCgsMDQ4PEA', '\x0302030405060708090a0b0c0d0e0f10', 0, 'secure.heydovo.test', '{}', now()),
          (%L, %L, 'BAIDBAUGBwgJCgsMDQ4PEA', '\x0402030405060708090a0b0c0d0e0f10', 0, 'secure.heydovo.test', '{}', now()),
          (%L, %L, 'BQIDBAUGBwgJCgsMDQ4PEA', '\x0502030405060708090a0b0c0d0e0f10', 0, 'secure.heydovo.com', '{}', now()) $q$,
      :'k1', :'u1', :'k2', :'u1', :'k3', :'u1', :'k4', :'u2', :'k5', :'u1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, passkey_id, counts_from, cancelled_at, cancelled_by, created_at) values
          (%L, %L, 'passkey', %L, now() - interval '1 hour', null, null, now() - interval '2 hours'),
          (%L, %L, 'passkey', %L, now() + interval '71 hours', null, null, now() - interval '1 hour'),
          (%L, %L, 'passkey', %L, now(), now(), 'customer', now()),
          (%L, %L, 'passkey', %L, now(), null, null, now()),
          (%L, %L, 'passkey', %L, now(), null, null, now()) $q$,
      :'f1', :'u1', :'k1', :'f2', :'u1', :'k2', :'f3', :'u1', :'k3', :'f4', :'u2', :'k4',
      :'f5', :'u1', :'k5'))],
  array['ok:5', 'ok:5'],
  'svc_auth_app (system) adds passkeys and their factor state');

select is(
  array[
    pg_temp.rows13($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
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
    order by p.created_at, p.id$sql$, array[:'u1', 'secure.heydovo.test']),
    pg_temp.rows13($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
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
    order by p.created_at, p.id$sql$, array[:'u1', 'secure.heydovo.com'])],
  array[
    jsonb_build_array(jsonb_build_object('id', :'k1', 'user_id', :'u1',
      'credential_id', 'AQIDBAUGBwgJCgsMDQ4PEA', 'public_key', '\x0102030405060708090a0b0c0d0e0f10',
      'sign_count', '5', 'rp_id', 'secure.heydovo.test', 'transports', jsonb_build_array('internal', 'hybrid'))),
    jsonb_build_array(jsonb_build_object('id', :'k5', 'user_id', :'u1',
      'credential_id', 'BQIDBAUGBwgJCgsMDQ4PEA', 'public_key', '\x0502030405060708090a0b0c0d0e0f10',
      'sign_count', '0', 'rp_id', 'secure.heydovo.com', 'transports', '[]'::jsonb))],
  'PASSKEYS_COUNTING_SQL: only counting passkeys of that relying party (not one waiting, nor cancelled, nor another RP''s)');

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id) values (gen_random_uuid(), gen_random_uuid(), 'has spaces in it!', '\x0102030405060708090a0b0c0d0e0f10', 'secure.heydovo.test') $q$),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id) values (gen_random_uuid(), gen_random_uuid(), 'BgIDBAUGBwgJCgsMDQ4PEA', '\x0102030405060708090a0b0c0d0e0f10', 'Secure.HeyDovo.test') $q$),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id, transports) values (gen_random_uuid(), gen_random_uuid(), 'BgIDBAUGBwgJCgsMDQ4PEA', '\x0102030405060708090a0b0c0d0e0f10', 'secure.heydovo.test', '{telepathy}') $q$),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id, transports) values (gen_random_uuid(), gen_random_uuid(), 'BgIDBAUGBwgJCgsMDQ4PEA', '\x0102030405060708090a0b0c0d0e0f10', 'secure.heydovo.test', '{ble,cable,hybrid,internal,nfc,smart-card,usb,usb}') $q$),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
      $q$ insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id) values (gen_random_uuid(), gen_random_uuid(), 'AQIDBAUGBwgJCgsMDQ4PEA', '\x0102030405060708090a0b0c0d0e0f10', 'secure.heydovo.test') $q$),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
      $q$ insert into authsec.factor_state (id, user_id, kind) values (gen_random_uuid(), gen_random_uuid(), 'passkey') $q$),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ with p as (insert into authsec.passkeys (id, user_id, credential_id, public_key, rp_id) values (gen_random_uuid(), %L, 'CAIDBAUGBwgJCgsMDQ4PEA', '\x0802030405060708090a0b0c0d0e0f10', 'secure.heydovo.test') returning id)
          insert into authsec.factor_state (id, user_id, kind, passkey_id) select gen_random_uuid(), %L, 'passkey', id from p $q$, :'u1', :'u2')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, passkey_id, counts_from, created_at) values (gen_random_uuid(), %L, 'passkey', %L, now() - interval '1 day', now()) $q$, :'u1', :'k1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set cancelled_at = now() where passkey_id = %L $q$, :'k1'))],
  array['23514', '23514', '23514', '23514', '23505', '23514', '23503', '23514', '23514'],
  'refused: a malformed credential id, an upper-case relying party, an unknown transport, eight transports, a credential id twice, a passkey factor naming none, a factor for another person''s passkey, a backdated counts_from, a cancel without who');

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.passkeys set sign_count = 4 where id = %L $q$, :'k1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.passkeys set credential_id = 'BgIDBAUGBwgJCgsMDQ4PEA' where id = %L $q$, :'k1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ delete from authsec.passkeys where id = %L $q$, :'k1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set counts_from = now() where passkey_id = %L $q$, :'k3')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set counts_from = now() - interval '2 hours' where id = %L $q$, :'f1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set counts_from = null where id = %L $q$, :'f1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set counts_from = now() where id = %L $q$, :'f2')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.factor_state set counts_from = now() + interval '80 hours' where id = %L $q$, :'f2'))],
  array['P0001', '42501', '42501', 'P0001', 'P0001', 'P0001', 'P0001', 'ok:1'],
  'refused: a sign count going back, a credential id changed, a passkey deleted, a cancelled factor changed, counts_from moved earlier or cleared; a later counts_from is allowed');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ insert into authsec.factor_state (id, user_id, kind, passkey_id) values (gen_random_uuid(), %L, 'passkey', %L) $q$, :'u1', :'k1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', 'select 1 from authsec.factor_state'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ update authsec.factor_state set cancelled_at = now(), cancelled_by = 'customer' where id = %L $q$, :'f1'))],
  array['42501', 'ok:0', 'ok:0'],
  'actor kind user on factor_state: no insert, nothing seen, nothing cancelled');

-- The challenge statements -------------------------------------------------------------------------
select is(
  array[
    pg_temp.run13($sql$insert into authsec.webauthn_challenges
      (id, user_id, link_id, ticket_id, ceremony, challenge_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, $6::text, $7::timestamptz)$sql$, array[:'c1', :'u1', :'l1', null, 'assert', repeat('1', 64), (now() + interval '5 minutes')::text]),
    pg_temp.run13($sql$update authsec.webauthn_challenges set used_at = now()
    where id in (
      select id from authsec.webauthn_challenges
      where link_id is not distinct from $1::uuid and ticket_id is not distinct from $2::uuid
        and ceremony = $3::text and used_at is null
      order by created_at desc, id desc
      offset $4::int)$sql$, array[:'l1', null, 'assert', '3']),
    pg_temp.run13($sql$insert into authsec.webauthn_challenges
      (id, user_id, link_id, ticket_id, ceremony, challenge_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, $6::text, $7::timestamptz)$sql$, array[:'c2', :'u1', :'l1', null, 'assert', repeat('2', 64), (now() + interval '5 minutes')::text]),
    pg_temp.run13($sql$insert into authsec.webauthn_challenges
      (id, user_id, link_id, ticket_id, ceremony, challenge_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, $6::text, $7::timestamptz)$sql$, array[:'c3', :'u1', :'l1', null, 'assert', repeat('3', 64), (now() + interval '5 minutes')::text]),
    pg_temp.run13($sql$update authsec.webauthn_challenges set used_at = now()
    where id in (
      select id from authsec.webauthn_challenges
      where link_id is not distinct from $1::uuid and ticket_id is not distinct from $2::uuid
        and ceremony = $3::text and used_at is null
      order by created_at desc, id desc
      offset $4::int)$sql$, array[:'l1', null, 'assert', '3']),
    pg_temp.run13($sql$insert into authsec.webauthn_challenges
      (id, user_id, link_id, ticket_id, ceremony, challenge_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, $6::text, $7::timestamptz)$sql$, array[:'c4', :'u1', :'l1', null, 'assert', repeat('4', 64), (now() + interval '5 minutes')::text]),
    pg_temp.run13($sql$update authsec.webauthn_challenges set used_at = now()
    where id in (
      select id from authsec.webauthn_challenges
      where link_id is not distinct from $1::uuid and ticket_id is not distinct from $2::uuid
        and ceremony = $3::text and used_at is null
      order by created_at desc, id desc
      offset $4::int)$sql$, array[:'l1', null, 'assert', '3'])],
  array['ok:1', 'ok:0', 'ok:1', 'ok:1', 'ok:0', 'ok:1', 'ok:1'],
  'a link keeps three live challenges: the fourth start ends the oldest, and no unique-index race');

select is(
  array[
    pg_temp.rows13($sql$select id, user_id, challenge_hash from authsec.webauthn_challenges
    where link_id is not distinct from $1::uuid and ticket_id is not distinct from $2::uuid
      and ceremony = $3::text and used_at is null and expires_at > now()
    order by created_at, id$sql$, array[:'l1', null, 'assert']),
    pg_temp.rows13($sql$select id, user_id, challenge_hash from authsec.webauthn_challenges
    where link_id is not distinct from $1::uuid and ticket_id is not distinct from $2::uuid
      and ceremony = $3::text and used_at is null and expires_at > now()
    order by created_at, id$sql$, array[:'l1', null, 'register'])],
  array[
    jsonb_build_array(
      jsonb_build_object('id', :'c2', 'user_id', :'u1', 'challenge_hash', repeat('2', 64)),
      jsonb_build_object('id', :'c3', 'user_id', :'u1', 'challenge_hash', repeat('3', 64)),
      jsonb_build_object('id', :'c4', 'user_id', :'u1', 'challenge_hash', repeat('4', 64))),
    '[]'::jsonb],
  'WEBAUTHN_CHALLENGES_LIVE_SQL reads the live ones (the oldest ended), using nothing');

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.webauthn_challenges (id, user_id, link_id, ceremony, challenge_hash, expires_at) values (gen_random_uuid(), %L, %L, 'assert', repeat('5', 64), now() + interval '11 minutes') $q$, :'u1', :'l1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.webauthn_challenges (id, user_id, link_id, ceremony, challenge_hash, expires_at) values (gen_random_uuid(), %L, gen_random_uuid(), 'assert', repeat('5', 64), now() + interval '5 minutes') $q$, :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.webauthn_challenges (id, user_id, link_id, ceremony, challenge_hash, expires_at) values (gen_random_uuid(), %L, %L, 'assert', 'not-a-hash', now() + interval '5 minutes') $q$, :'u1', :'l1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.webauthn_challenges (id, user_id, link_id, ceremony, challenge_hash, expires_at, passed_at, passkey_id) values (gen_random_uuid(), %L, %L, 'assert', repeat('6', 64), now() + interval '5 minutes', now(), %L) $q$, :'u1', :'l1', :'k1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.webauthn_challenges (id, user_id, link_id, ceremony, challenge_hash, expires_at) values (gen_random_uuid(), %L, %L, 'register', repeat('7', 64), now() + interval '5 minutes') $q$, :'u1', :'l1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.webauthn_challenges (id, user_id, ceremony, challenge_hash, expires_at) values (gen_random_uuid(), %L, 'assert', repeat('8', 64), now() + interval '5 minutes') $q$, :'u1'))],
  array['23514', '23503', '23514', '23514', '23514', '23514'],
  'refused: a challenge living over 10 minutes, one for no link, one kept in clear, a pass on an unused one, a registration on a link, a check on nothing');

select is(
  array[
    pg_temp.rows13($sql$update authsec.webauthn_challenges
    set used_at = now(), passed_at = now(), passkey_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ceremony = 'assert' and used_at is null and expires_at > now()
    returning id$sql$, array[:'c2', :'k4', repeat('a', 64), (now() + interval '5 minutes')::text]),
    pg_temp.rows13($sql$update authsec.webauthn_challenges
    set used_at = now(), passed_at = now(), passkey_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ceremony = 'assert' and used_at is null and expires_at > now()
    returning id$sql$, array[:'c2', :'k1', repeat('a', 64), (now() + interval '11 minutes')::text]),
    pg_temp.rows13($sql$update authsec.webauthn_challenges
    set used_at = now(), passed_at = now(), passkey_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ceremony = 'assert' and used_at is null and expires_at > now()
    returning id$sql$, array[:'c2', :'k1', repeat('a', 64), (now() + interval '5 minutes')::text]),
    pg_temp.rows13($sql$update authsec.webauthn_challenges
    set used_at = now(), passed_at = now(), passkey_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ceremony = 'assert' and used_at is null and expires_at > now()
    returning id$sql$, array[:'c2', :'k1', repeat('b', 64), (now() + interval '5 minutes')::text]),
    to_jsonb(pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.webauthn_challenges set used_at = null where id = %L $q$, :'c2'))),
    to_jsonb(pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.webauthn_challenges set pass_hash = repeat('c', 64) where id = %L $q$, :'c2'))),
    to_jsonb(pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.webauthn_challenges set pass_used_at = now() where id = %L $q$, :'c3')))],
  array[
    to_jsonb('P0001'::text),
    to_jsonb('23514'::text),
    jsonb_build_array(jsonb_build_object('id', :'c2')),
    '[]'::jsonb,
    to_jsonb('P0001'::text), to_jsonb('P0001'::text), to_jsonb('P0001'::text)],
  'WEBAUTHN_PASS_SQL: never with another person''s passkey, never a pass over 10 minutes; once; a used challenge never back to unused, its pass hash final, and no pass used before it exists');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.webauthn_challenges (id, user_id, link_id, ceremony, challenge_hash, created_at, expires_at) values (%L, %L, %L, 'assert', repeat('9', 64), now() - interval '6 minutes', now() - interval '1 minute') $q$, :'c5', :'u1', :'l1')),
    (pg_temp.rows13($sql$update authsec.webauthn_challenges
    set used_at = now(), passed_at = now(), passkey_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ceremony = 'assert' and used_at is null and expires_at > now()
    returning id$sql$, array[:'c5', :'k1', repeat('d', 64), (now() + interval '5 minutes')::text]))::text,
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.webauthn_challenges set used_at = now(), passed_at = now(), passkey_id = %L where id = %L $q$, :'k1', :'c5'))],
  array['ok:1', '[]', 'P0001'],
  'an expired challenge never passes: not through WEBAUTHN_PASS_SQL, not by a direct update (trigger)');

select is(
  array[
    pg_temp.rows13($sql$select exists (
      select 1 from authsec.webauthn_challenges c
      join authsec.passkeys p on p.id = c.passkey_id
      join authsec.factor_state f on f.passkey_id = p.id
      where c.link_id = $1::uuid and c.user_id = $2::uuid and c.ceremony = 'assert'
      and c.pass_hash = $3::text and c.pass_used_at is null and c.pass_expires_at > now()
      and p.user_id = c.user_id and p.rp_id = $4::text and p.revoked_at is null and p.flagged_at is null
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
    ) as valid$sql$, array[:'l1', :'u1', repeat('a', 64), 'secure.heydovo.test']),
    pg_temp.rows13($sql$select exists (
      select 1 from authsec.webauthn_challenges c
      join authsec.passkeys p on p.id = c.passkey_id
      join authsec.factor_state f on f.passkey_id = p.id
      where c.link_id = $1::uuid and c.user_id = $2::uuid and c.ceremony = 'assert'
      and c.pass_hash = $3::text and c.pass_used_at is null and c.pass_expires_at > now()
      and p.user_id = c.user_id and p.rp_id = $4::text and p.revoked_at is null and p.flagged_at is null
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
    ) as valid$sql$, array[:'l1', :'u1', repeat('a', 64), 'secure.heydovo.com']),
    pg_temp.rows13($sql$select exists (
      select 1 from authsec.webauthn_challenges c
      join authsec.passkeys p on p.id = c.passkey_id
      join authsec.factor_state f on f.passkey_id = p.id
      where c.link_id = $1::uuid and c.user_id = $2::uuid and c.ceremony = 'assert'
      and c.pass_hash = $3::text and c.pass_used_at is null and c.pass_expires_at > now()
      and p.user_id = c.user_id and p.rp_id = $4::text and p.revoked_at is null and p.flagged_at is null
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
    ) as valid$sql$, array[:'l1', :'u2', repeat('a', 64), 'secure.heydovo.test']),
    pg_temp.rows13($sql$select exists (
      select 1 from authsec.webauthn_challenges c
      join authsec.passkeys p on p.id = c.passkey_id
      join authsec.factor_state f on f.passkey_id = p.id
      where c.link_id = $1::uuid and c.user_id = $2::uuid and c.ceremony = 'assert'
      and c.pass_hash = $3::text and c.pass_used_at is null and c.pass_expires_at > now()
      and p.user_id = c.user_id and p.rp_id = $4::text and p.revoked_at is null and p.flagged_at is null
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
    ) as valid$sql$, array[:'l2', :'u1', repeat('a', 64), 'secure.heydovo.test']),
    pg_temp.rows13($sql$select exists (
      select 1 from authsec.webauthn_challenges c
      join authsec.passkeys p on p.id = c.passkey_id
      join authsec.factor_state f on f.passkey_id = p.id
      where c.link_id = $1::uuid and c.user_id = $2::uuid and c.ceremony = 'assert'
      and c.pass_hash = $3::text and c.pass_used_at is null and c.pass_expires_at > now()
      and p.user_id = c.user_id and p.rp_id = $4::text and p.revoked_at is null and p.flagged_at is null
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
    ) as valid$sql$, array[:'l1', :'u1', repeat('b', 64), 'secure.heydovo.test']),
    pg_temp.rows13($sql$update authsec.webauthn_challenges c set pass_used_at = now()
    from authsec.passkeys p, authsec.factor_state f
    where p.id = c.passkey_id and f.passkey_id = p.id and c.link_id = $1::uuid and c.user_id = $2::uuid and c.ceremony = 'assert'
      and c.pass_hash = $3::text and c.pass_used_at is null and c.pass_expires_at > now()
      and p.user_id = c.user_id and p.rp_id = $4::text and p.revoked_at is null and p.flagged_at is null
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
    returning c.id$sql$, array[:'l1', :'u1', repeat('a', 64), 'secure.heydovo.test']),
    pg_temp.rows13($sql$update authsec.webauthn_challenges c set pass_used_at = now()
    from authsec.passkeys p, authsec.factor_state f
    where p.id = c.passkey_id and f.passkey_id = p.id and c.link_id = $1::uuid and c.user_id = $2::uuid and c.ceremony = 'assert'
      and c.pass_hash = $3::text and c.pass_used_at is null and c.pass_expires_at > now()
      and p.user_id = c.user_id and p.rp_id = $4::text and p.revoked_at is null and p.flagged_at is null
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
    returning c.id$sql$, array[:'l1', :'u1', repeat('a', 64), 'secure.heydovo.test']),
    pg_temp.rows13($sql$select exists (
      select 1 from authsec.webauthn_challenges c
      join authsec.passkeys p on p.id = c.passkey_id
      join authsec.factor_state f on f.passkey_id = p.id
      where c.link_id = $1::uuid and c.user_id = $2::uuid and c.ceremony = 'assert'
      and c.pass_hash = $3::text and c.pass_used_at is null and c.pass_expires_at > now()
      and p.user_id = c.user_id and p.rp_id = $4::text and p.revoked_at is null and p.flagged_at is null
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
    ) as valid$sql$, array[:'l1', :'u1', repeat('a', 64), 'secure.heydovo.test']),
    to_jsonb(pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.webauthn_challenges set pass_used_at = null where id = %L $q$, :'c2')))],
  array[
    '[{"valid": true}]'::jsonb, '[{"valid": false}]'::jsonb, '[{"valid": false}]'::jsonb,
    '[{"valid": false}]'::jsonb, '[{"valid": false}]'::jsonb,
    jsonb_build_array(jsonb_build_object('id', :'c2')), '[]'::jsonb,
    '[{"valid": false}]'::jsonb, to_jsonb('P0001'::text)],
  'a pass is valid only on its link, person, hash and relying party; WEBAUTHN_PASS_USE_SQL uses it once, finally');

select is(
  array[
    pg_temp.run13($sql$update authsec.passkeys set sign_count = $2::bigint
    where id = $1::uuid and $2::bigint > sign_count$sql$, array[:'k1', '9']),
    pg_temp.run13($sql$update authsec.passkeys set sign_count = $2::bigint
    where id = $1::uuid and $2::bigint > sign_count$sql$, array[:'k1', '3']),
    pg_temp.run13($sql$update authsec.passkeys set sign_count = $2::bigint
    where id = $1::uuid and $2::bigint > sign_count$sql$, array[:'k1', '9'])],
  array['ok:1', 'ok:0', 'ok:0'],
  'PASSKEY_SIGN_COUNT_SQL keeps a sign count only when it moves forward');

-- Tickets and registration -------------------------------------------------------------------------
select is(
  array[
    pg_temp.run13($sql$insert into authsec.passkey_tickets
      (id, user_id, setup_link_id, token_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$, array[:'t1', :'u2', :'l2', repeat('1', 64), (now() + interval '5 minutes')::text]),
    (pg_temp.rows13($sql$select t.id, t.user_id, t.expires_at, t.used_at, t.email_used_at,
      l.purpose = 'factor' or t.email_only as waits, t.email_only
    from authsec.passkey_tickets t join authsec.secure_links l on l.id = t.setup_link_id
    where t.token_hash = $1::text$sql$, array[repeat('1', 64)]) -> 0 ->> 'id'),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkey_tickets (id, user_id, setup_link_id, token_hash, expires_at) values (gen_random_uuid(), %L, %L, repeat('2', 64), now() + interval '11 minutes') $q$, :'u2', :'l2')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkey_tickets (id, user_id, setup_link_id, token_hash, expires_at) values (gen_random_uuid(), %L, %L, 'in-clear', now() + interval '5 minutes') $q$, :'u2', :'l2'))],
  array['ok:1', :'t1', '23514', '23514'],
  'PASSKEY_TICKET_INSERT_SQL and _FIND_SQL; a ticket living over 10 minutes or kept in clear is refused');

select is(
  array[
    pg_temp.run13($sql$insert into authsec.webauthn_challenges
      (id, user_id, link_id, ticket_id, ceremony, challenge_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, $6::text, $7::timestamptz)$sql$, array[:'c6', :'u2', null, :'t1', 'register', repeat('6', 64), (now() + interval '5 minutes')::text]),
    (pg_temp.rows13($sql$update authsec.passkey_tickets set used_at = now()
    where id = $1::uuid and used_at is null and expires_at > now()
    returning user_id$sql$, array[:'t1']))::text,
    (pg_temp.rows13($sql$insert into authsec.passkeys
      (id, user_id, credential_id, public_key, sign_count, rp_id, transports)
    values ($1::uuid, $2::uuid, $3::text, $4::bytea, $5::bigint, $6::text, $7::text[])
    on conflict (credential_id) do nothing
    returning id$sql$, array[:'k6', :'u2', 'BwIDBAUGBwgJCgsMDQ4PEA', '\x0702030405060708090a0b0c0d0e0f10', '0', 'secure.heydovo.test', '{internal}']) -> 0 ->> 'id'),
    (pg_temp.rows13($sql$insert into authsec.passkeys
      (id, user_id, credential_id, public_key, sign_count, rp_id, transports)
    values ($1::uuid, $2::uuid, $3::text, $4::bytea, $5::bigint, $6::text, $7::text[])
    on conflict (credential_id) do nothing
    returning id$sql$, array[gen_random_uuid()::text, :'u2', 'BwIDBAUGBwgJCgsMDQ4PEA', '\x0702030405060708090a0b0c0d0e0f10', '0', 'secure.heydovo.test', '{}']))::text,
    pg_temp.run13($sql$insert into authsec.factor_state
      (id, user_id, kind, passkey_id, counts_from, waits_from)
    values ($1::uuid, $2::uuid, 'passkey', $3::uuid,
      case when $4::boolean then null else now() end, case when $4::boolean then now() end)$sql$, array[gen_random_uuid()::text, :'u2', :'k6', 'false']),
    (pg_temp.rows13($sql$update authsec.webauthn_challenges
    set used_at = now(), passed_at = now(), passkey_id = $3::uuid
    where id = $1::uuid and ticket_id = $2::uuid and ceremony = 'register' and used_at is null
      and expires_at > now()
    returning id$sql$, array[:'c6', :'t1', :'k6']) -> 0 ->> 'id'),
    (select string_agg(x ->> 'id', ',') from jsonb_array_elements(
      pg_temp.rows13($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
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
    order by p.created_at, p.id$sql$, array[:'u2', 'secure.heydovo.test'])) x),
    (pg_temp.rows13($sql$update authsec.passkey_tickets set used_at = now()
    where id = $1::uuid and used_at is null and expires_at > now()
    returning user_id$sql$, array[:'t1']))::text,
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.passkey_tickets set used_at = null where id = %L $q$, :'t1'))],
  array['ok:1', jsonb_build_array(jsonb_build_object('user_id', :'u2'))::text, :'k6', '[]', 'ok:1', :'c6',
        :'k6', '[]', 'P0001'],
  'registration: the ticket used once, the passkey added once (a credential twice adds nothing), its factor counting at once (the older one superseded, D-099), the challenge naming it; a used ticket is final');

-- Flagging, revoking, freezing ----------------------------------------------------------------------
select is(
  array[
    pg_temp.run13($sql$update authsec.passkeys set flagged_at = now()
    where id = $1::uuid and user_id = $2::uuid and flagged_at is null$sql$, array[:'k1', :'u1']),
    pg_temp.run13($sql$update authsec.passkeys set flagged_at = now()
    where id = $1::uuid and user_id = $2::uuid and flagged_at is null$sql$, array[:'k1', :'u1']),
    pg_temp.run13($sql$update authsec.passkeys set flagged_at = now()
    where id = $1::uuid and user_id = $2::uuid and flagged_at is null$sql$, array[:'k4', :'u1']),
    (pg_temp.rows13($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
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
    order by p.created_at, p.id$sql$, array[:'u1', 'secure.heydovo.test']))::text,
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.passkeys set flagged_at = null where id = %L $q$, :'k1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.security_events (id, subject_type, subject_id, kind, detail) values (gen_random_uuid(), 'user', %L, 'passkey_counter_regressed', jsonb_build_object('passkeyId', %L)) $q$, :'u1', :'k1'))],
  array['ok:1', 'ok:0', 'ok:0', '[]', 'P0001', 'ok:1'],
  'PASSKEY_FLAG_SQL flags the person''s own passkey once, which stops counting; a flag is final; the security event kind exists');

select is(
  array[
    (pg_temp.rows13($sql$update authsec.factor_state f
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
    returning f.id$sql$, array[:'u1', 'freeze']))::text,
    (pg_temp.rows13($sql$update authsec.factor_state f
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
    returning f.id$sql$, array[:'u1', 'freeze']))::text,
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ select 1 from authsec.factor_state where id = %L and cancelled_by = 'freeze' $q$, :'f2'))],
  array[jsonb_build_array(jsonb_build_object('id', :'f2'))::text, '[]', 'ok:1'],
  'FACTOR_CANCEL_PENDING_SQL cancels only the factor still waiting, by freeze, once');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.passkeys set revoked_at = now() where id = %L $q$, :'k4')),
    (pg_temp.rows13($sql$select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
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
    order by p.created_at, p.id$sql$, array[:'u2', 'secure.heydovo.test']) -> 0 ->> 'id'),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.passkeys set revoked_at = null where id = %L $q$, :'k4'))],
  array['ok:1', :'k6', 'P0001'],
  'a revoked passkey no longer counts, and a revocation is final');

-- The security re-pass (D-093 review) -------------------------------------------------------------
select is(
  array[
    pg_temp.rows13($sql$select sign_count::text as sign_count from authsec.passkeys
    where id = $1::uuid
    for update$sql$, array[:'k6']),
    pg_temp.rows13($sql$select user_id from authsec.passkeys where id = $1::uuid$sql$, array[:'k6']),
    pg_temp.rows13($sql$select exists (
      select 1 from authsec.passkeys p
      join authsec.factor_state f on f.passkey_id = p.id
      where p.user_id = $1::uuid and p.rp_id = $2::text and p.revoked_at is null
        and p.flagged_at is not null and f.user_id = p.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
    ) as flagged$sql$, array[:'u1', 'secure.heydovo.test']),
    pg_temp.rows13($sql$select exists (
      select 1 from authsec.passkeys p
      join authsec.factor_state f on f.passkey_id = p.id
      where p.user_id = $1::uuid and p.rp_id = $2::text and p.revoked_at is null
        and p.flagged_at is not null and f.user_id = p.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
    ) as flagged$sql$, array[:'u1', 'secure.heydovo.com']),
    pg_temp.rows13($sql$select exists (
      select 1 from authsec.passkeys p
      join authsec.factor_state f on f.passkey_id = p.id
      where p.user_id = $1::uuid and p.rp_id = $2::text and p.revoked_at is null
        and p.flagged_at is not null and f.user_id = p.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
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
    ) as flagged$sql$, array[:'u2', 'secure.heydovo.test'])],
  array[
    '[{"sign_count": "0"}]'::jsonb,
    jsonb_build_array(jsonb_build_object('user_id', :'u2')),
    '[{"flagged": true}]'::jsonb, '[{"flagged": false}]'::jsonb, '[{"flagged": false}]'::jsonb],
  'PASSKEY_SIGN_COUNT_READ_SQL and PASSKEY_OWNER_SQL read one passkey; PASSKEYS_FLAGGED_SQL finds a flagged passkey of that person and relying party only');

select is(
  array[
    pg_temp.run13($sql$insert into authsec.passkey_tickets
      (id, user_id, setup_link_id, token_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$, array[:'t2', :'u2', :'l2', repeat('3', 64), (now() + interval '5 minutes')::text]),
    (pg_temp.rows13($sql$update authsec.passkey_tickets
    set used_at = coalesce(used_at, now()), email_used_at = coalesce(email_used_at, now())
    where user_id = $1::uuid and (used_at is null or email_used_at is null) and expires_at > now()
    returning id$sql$, array[:'u1']))::text,
    (select jsonb_agg(x order by x ->> 'id') from jsonb_array_elements(pg_temp.rows13($sql$update authsec.passkey_tickets
    set used_at = coalesce(used_at, now()), email_used_at = coalesce(email_used_at, now())
    where user_id = $1::uuid and (used_at is null or email_used_at is null) and expires_at > now()
    returning id$sql$, array[:'u2'])) x)::text,
    (pg_temp.rows13($sql$update authsec.passkey_tickets
    set used_at = coalesce(used_at, now()), email_used_at = coalesce(email_used_at, now())
    where user_id = $1::uuid and (used_at is null or email_used_at is null) and expires_at > now()
    returning id$sql$, array[:'u2']))::text,
    (pg_temp.rows13($sql$update authsec.passkey_tickets set used_at = now()
    where id = $1::uuid and used_at is null and expires_at > now()
    returning user_id$sql$, array[:'t2']))::text],
  array['ok:1', '[]', jsonb_build_array(jsonb_build_object('id', :'t1'), jsonb_build_object('id', :'t2'))::text, '[]', '[]'],
  'PASSKEY_TICKETS_VOID_SQL voids only that person''s live tickets (one whose passkey was registered keeps an email use, which it voids too, 0016), and a voided ticket registers nothing');

select * from finish();
rollback;
