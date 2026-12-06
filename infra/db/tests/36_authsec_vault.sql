-- auth-security-service: the Vault (migration 0036; D-156 items 1, 3, 6, 9 to 13; D-089 item 5;
-- services/auth-security-service/CLAUDE.md "D-156"). The `vault` purpose and its 15 minutes; the
-- wrong PINs kept on a vault link (`wrong_pins`), counted by a right PIN until the link expires and
-- cleared by a reset; the Dovo Points and the saved card bound to an approval; and `vault_passes`:
-- shape, RLS (system only, docs/RLS_POLICIES.md), rights, constraints, and the exact statements
-- src/db.ts sends (run verbatim as svc_auth_app with the context withSystemActor sets;
-- test/db.test.ts checks each text is the one in src/db.ts). Every row is added by this test (probe
-- ids below) and rolled back with it, and every assertion on rows is filtered to them, so it can run
-- on a database in use (--existing). The whole file is one transaction, so now() is the same
-- everywhere in it: expired rows are written with explicit older times.
-- Each statement casts every parameter in its text, so the helper passes them all as text.
\ir helpers.psql

select plan(36);

-- u1 the Vault's owner; u2 another person; u3 LOCKED; u4 RESET_REQUIRED; u5 Frozen; u6 under a
-- SIM-change block; u7 in the 24 hours after a reset; u8 with a lifted freeze and an ended SIM-change
-- block; u9 with no PIN; u10 whose long-inactive reset waits for support (`inactive_reset`).
\set u1 00000000-0000-4000-8000-0000000036a1
\set u2 00000000-0000-4000-8000-0000000036a2
\set u3 00000000-0000-4000-8000-0000000036a3
\set u4 00000000-0000-4000-8000-0000000036a4
\set u5 00000000-0000-4000-8000-0000000036a5
\set u6 00000000-0000-4000-8000-0000000036a6
\set u7 00000000-0000-4000-8000-0000000036a7
\set u8 00000000-0000-4000-8000-0000000036a8
\set u9 00000000-0000-4000-8000-0000000036a9
\set u10 00000000-0000-4000-8000-0000000036aa
-- Vault links: l1 u1 live, l2 u1 expired, l3 u1 live, l4 u2 live; lx u1's unfreeze link.
\set l1 00000000-0000-7000-8000-0000000036b1
\set l2 00000000-0000-7000-8000-0000000036b2
\set l3 00000000-0000-7000-8000-0000000036b3
\set l4 00000000-0000-7000-8000-0000000036b4
\set lx 00000000-0000-7000-8000-0000000036b9
-- Passes.
\set p1 00000000-0000-7000-8000-0000000036c1
\set p2 00000000-0000-7000-8000-0000000036c2
\set p3 00000000-0000-7000-8000-0000000036c3
\set p4 00000000-0000-7000-8000-0000000036c4
\set p7 00000000-0000-7000-8000-0000000036c7
\set p8 00000000-0000-7000-8000-0000000036c8
\set h1 '6666666666666666666666666666666666666666666666666666666666666661'
\set h2 '6666666666666666666666666666666666666666666666666666666666666662'
\set h3 '6666666666666666666666666666666666666666666666666666666666666663'
\set h4 '6666666666666666666666666666666666666666666666666666666666666664'
\set h7 '6666666666666666666666666666666666666666666666666666666666666667'
\set h8 '6666666666666666666666666666666666666666666666666666666666666668'
-- Cards (the Vault's ids, never Stripe's), an order, approvals and their links.
\set card1 00000000-0000-7000-8000-0000000036d1
\set card2 00000000-0000-7000-8000-0000000036d2
\set ref1 00000000-0000-7000-8000-0000000036e1
\set a1 00000000-0000-7000-8000-0000000036f1
\set a2 00000000-0000-7000-8000-0000000036f2
\set a3 00000000-0000-7000-8000-0000000036f3
\set la1 00000000-0000-7000-8000-0000000036f5
\set la2 00000000-0000-7000-8000-0000000036f6
\set la3 00000000-0000-7000-8000-0000000036f7
\set ha1 '7777777777777777777777777777777777777777777777777777777777777771'
\set ha2 '7777777777777777777777777777777777777777777777777777777777777772'
\set ha3 '7777777777777777777777777777777777777777777777777777777777777773'
\set summary 'abababababababababababababababababababababababababababababababab'
\set phc '$argon2id$v=19$m=19456,t=2,p=1$MDEyMzQ1Njc4OWFiY2RlZg$BQwcjWFzRAI1Q14ODj55S/QQaZZqb6L7ldKisiD2HVI'

-- Runs `p_sql` as svc_auth_app with actor kind system (as withSystemActor does) and returns its rows
-- as a JSON array, or the SQLSTATE as a JSON string. Wrapped in a CTE, so INSERT, UPDATE and SELECT
-- work alike; parameters go with EXECUTE ... USING as text (each statement casts its own), so the
-- statement's text is used as it is. Unused parameters are ignored.
create function pg_temp.rows36(p_sql text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], p[9], p[10], p[11];
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- The ids a statement answered, sorted.
create function pg_temp.ids36(p_rows jsonb) returns text
language sql as $$
  select coalesce(string_agg(x ->> 'id', ',' order by x ->> 'id'), '')
  from jsonb_array_elements(case when jsonb_typeof(p_rows) = 'array' then p_rows else '[]' end) x
$$;

-- Shape, RLS and rights ------------------------------------------------------------------------------
select is(
  (select jsonb_agg(jsonb_build_array(a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull)
     order by a.attnum)
   from pg_attribute a
   where a.attrelid = 'authsec.vault_passes'::regclass and a.attnum > 0 and not a.attisdropped),
  '[["id", "uuid", true], ["pass_hash", "text", true], ["link_id", "uuid", true],
    ["user_id", "uuid", true], ["action", "text", true], ["card_id", "uuid", false],
    ["created_at", "timestamp with time zone", true], ["expires_at", "timestamp with time zone", true],
    ["redeemed_at", "timestamp with time zone", false], ["redeem_key", "text", false],
    ["voided_at", "timestamp with time zone", false]]'::jsonb,
  'vault_passes has exactly these columns');

select is(
  (select jsonb_agg(c.table_name || '.' || c.column_name || ':' || c.data_type || ':' || c.is_nullable
     || ':' || coalesce(c.column_default, '') order by c.table_name, c.column_name)
   from information_schema.columns c
   where c.table_schema = 'authsec' and (c.table_name, c.column_name) in
     (('secure_links', 'wrong_pins'), ('pin_approvals', 'points_used'), ('pin_approvals', 'saved_card_id'))),
  '["pin_approvals.points_used:smallint:NO:0", "pin_approvals.saved_card_id:uuid:YES:",
    "secure_links.wrong_pins:smallint:NO:0"]'::jsonb,
  'secure_links.wrong_pins and pin_approvals.points_used are required, 0 by default; saved_card_id may be null (the default card)');

select is(
  (select jsonb_build_object('rls', c.relrowsecurity, 'forced', c.relforcerowsecurity)
   from pg_class c where c.oid = 'authsec.vault_passes'::regclass),
  '{"rls": true, "forced": true}'::jsonb, 'vault_passes: row level security on and forced');

select is(
  array[
    (select count(*)::int from pg_policies p
     where p.schemaname = 'authsec' and p.tablename = 'vault_passes' and p.policyname = 'vault_passes_system'
       and p.cmd = 'ALL' and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
       and p.qual like '%actor_kind()%''system''%' and p.with_check like '%actor_kind()%''system''%'),
    (select count(*)::int from pg_policies p where p.schemaname = 'authsec' and p.tablename = 'vault_passes')],
  array[1, 1], 'vault_passes: one policy, svc_auth_app as system, and no other');

select is(
  array[
    has_table_privilege('svc_auth_app', 'authsec.vault_passes', 'select'),
    has_table_privilege('svc_auth_app', 'authsec.vault_passes', 'insert'),
    has_table_privilege('svc_auth_app', 'authsec.vault_passes', 'update'),
    has_table_privilege('svc_auth_app', 'authsec.vault_passes', 'delete'),
    has_table_privilege('svc_auth_app', 'authsec.vault_passes', 'truncate'),
    has_column_privilege('svc_auth_app', 'authsec.vault_passes', 'redeemed_at', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.vault_passes', 'redeem_key', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.vault_passes', 'voided_at', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.vault_passes', 'id', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.vault_passes', 'pass_hash', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.vault_passes', 'link_id', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.vault_passes', 'user_id', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.vault_passes', 'action', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.vault_passes', 'card_id', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.vault_passes', 'created_at', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.vault_passes', 'expires_at', 'update'),
    has_table_privilege('svc_wallet_app', 'authsec.vault_passes', 'select')],
  array[true, true, false, false, false, true, true, true,
        false, false, false, false, false, false, false, false, false],
  'svc_auth_app selects and inserts passes and updates only their redemption and voiding, never what a pass is bound to; it never deletes; the wallet''s role reads nothing');

-- Rows to work with ----------------------------------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version, failed_attempts) values
          (%L, %L, 1, 3), (%L, %L, 1, 0), (%L, %L, 1, 0), (%L, %L, 1, 0), (%L, %L, 1, 2), (%L, %L, 1, 0) $q$,
      :'u1', :'phc', :'u2', :'phc', :'u5', :'phc', :'u6', :'phc', :'u7', :'phc', :'u8', :'phc')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version, failed_attempts, locked_at)
          values (%L, %L, 1, 5, now()) $q$, :'u3', :'phc')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version, reset_required_at)
          values (%L, %L, 1, now()) $q$, :'u4', :'phc')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, created_at, expires_at, wrong_pins) values
          (%L, repeat('36', 31) || 'b2', %L, 'vault', now() - interval '20 minutes', now() - interval '10 minutes', 3),
          (%L, repeat('36', 31) || 'b3', %L, 'vault', now(), now() + interval '15 minutes', 0),
          (%L, repeat('36', 31) || 'b4', %L, 'vault', now(), now() + interval '15 minutes', 2),
          (%L, repeat('36', 31) || 'b9', %L, 'unfreeze', now(), now() + interval '15 minutes', 0) $q$,
      :'l2', :'u1', :'l3', :'u1', :'l4', :'u2', :'lx', :'u1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, cause, set_at, until, lifted_at) values
          (gen_random_uuid(), 'user', %L, 'frozen', 'not_me', now(), null, null),
          (gen_random_uuid(), 'user', %L, 'sim_change', null, now(), now() + interval '72 hours', null),
          (gen_random_uuid(), 'user', %L, 'post_reset_cap', null, now(), now() + interval '24 hours', null),
          (gen_random_uuid(), 'user', %L, 'frozen', 'not_me', now() - interval '1 hour', null, now()),
          (gen_random_uuid(), 'user', %L, 'sim_change', null, now() - interval '80 hours', now() - interval '8 hours', null) $q$,
      :'u5', :'u6', :'u7', :'u8', :'u8'))],
  array['ok:6', 'ok:1', 'ok:1', 'ok:4', 'ok:5'],
  'probe PINs, links and blocks written');

-- The vault link: its purpose, its 15 minutes, its wrong PINs ------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
          values (%L, repeat('36', 31) || 'b1', %L, 'vault', now() + interval '15 minutes') $q$, :'l1', :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
          values (gen_random_uuid(), repeat('36', 31) || 'ba', %L, 'vault', now() + interval '16 minutes') $q$, :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at, wrong_pins)
          values (gen_random_uuid(), repeat('36', 31) || 'bb', %L, 'unfreeze', now() + interval '15 minutes', 1) $q$, :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at, wrong_pins)
          values (gen_random_uuid(), repeat('36', 31) || 'bc', %L, 'vault', now() + interval '15 minutes', 6) $q$, :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at, wrong_pins)
          values (gen_random_uuid(), repeat('36', 31) || 'bd', %L, 'vault', now() + interval '15 minutes', -1) $q$, :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.secure_links set wrong_pins = 1 where id = %L $q$, :'lx'))],
  array['ok:1', '23514', '23514', '23514', '23514', '23514'],
  'a vault link lives 15 minutes at most; wrong PINs from 0 to 5, and only on a vault link');

select is(
  array[
    pg_temp.rows36($sql$update authsec.secure_links set wrong_pins = least(wrong_pins + 1, 5)
  where id = $1::uuid and purpose = 'vault' returning id$sql$, array[:'l1']),
    pg_temp.rows36($sql$update authsec.secure_links set wrong_pins = least(wrong_pins + 1, 5)
  where id = $1::uuid and purpose = 'vault' returning id$sql$, array[:'l1']),
    pg_temp.rows36($sql$update authsec.secure_links set wrong_pins = least(wrong_pins + 1, 5)
  where id = $1::uuid and purpose = 'vault' returning id$sql$, array[:'lx']),
    pg_temp.rows36($sql$update authsec.secure_links set wrong_pins = least(wrong_pins + 1, 5)
  where id = $1::uuid and purpose = 'vault' returning id$sql$, array[gen_random_uuid()::text])],
  array[jsonb_build_array(jsonb_build_object('id', :'l1')), jsonb_build_array(jsonb_build_object('id', :'l1')),
        '[]'::jsonb, '[]'::jsonb],
  'VAULT_WRONG_PIN_SQL counts a wrong PIN on a vault link, and on no other link (no row, so the try''s transaction fails)');

-- (Each read of what a statement changed is its own statement: a read in the same statement as the
-- helper's call sees the rows as they were when that statement began.)
select is(
  (select jsonb_object_agg(id, wrong_pins) from authsec.secure_links where id in (:'l1', :'lx')),
  jsonb_build_object(:'l1', 2, :'lx', 0), 'two wrong PINs counted on the vault link, none on the other');

select is(
  array[
    pg_temp.ids36(pg_temp.rows36($sql$update authsec.secure_links set wrong_pins = least(wrong_pins + 1, 5)
  where id = $1::uuid and purpose = 'vault' returning id$sql$, array[:'l4'])),
    pg_temp.ids36(pg_temp.rows36($sql$update authsec.secure_links set wrong_pins = least(wrong_pins + 1, 5)
  where id = $1::uuid and purpose = 'vault' returning id$sql$, array[:'l4'])),
    pg_temp.ids36(pg_temp.rows36($sql$update authsec.secure_links set wrong_pins = least(wrong_pins + 1, 5)
  where id = $1::uuid and purpose = 'vault' returning id$sql$, array[:'l4'])),
    pg_temp.ids36(pg_temp.rows36($sql$update authsec.secure_links set wrong_pins = least(wrong_pins + 1, 5)
  where id = $1::uuid and purpose = 'vault' returning id$sql$, array[:'l4']))],
  array[:'l4', :'l4', :'l4', :'l4'],
  'VAULT_WRONG_PIN_SQL answers each try on a link already at its limit');

select is(
  (select wrong_pins from authsec.secure_links where id = :'l4'), 5::smallint,
  'VAULT_WRONG_PIN_SQL never counts past 5 on one link (the lock is at 5, docs/ALGORITHMS.md §7)');

-- A right PIN keeps the wrong PINs of live vault links (D-156 item 10) -------------------------------
select is(
  array[
    pg_temp.rows36($sql$update authsec.pins set failed_attempts = least(4,
    (select coalesce(sum(l.wrong_pins), 0)::int from authsec.secure_links l
      where l.user_id = $1::uuid and l.purpose = 'vault' and l.expires_at > now())),
  last_verified_at = now(),
  last_spend_at = case when $2::boolean then now() else last_spend_at end
  where user_id = $1::uuid returning user_id$sql$, array[:'u1', 'false']),
    pg_temp.rows36($sql$update authsec.pins set failed_attempts = least(4,
    (select coalesce(sum(l.wrong_pins), 0)::int from authsec.secure_links l
      where l.user_id = $1::uuid and l.purpose = 'vault' and l.expires_at > now())),
  last_verified_at = now(),
  last_spend_at = case when $2::boolean then now() else last_spend_at end
  where user_id = $1::uuid returning user_id$sql$, array[:'u2', 'false']),
    pg_temp.rows36($sql$update authsec.pins set failed_attempts = least(4,
    (select coalesce(sum(l.wrong_pins), 0)::int from authsec.secure_links l
      where l.user_id = $1::uuid and l.purpose = 'vault' and l.expires_at > now())),
  last_verified_at = now(),
  last_spend_at = case when $2::boolean then now() else last_spend_at end
  where user_id = $1::uuid returning user_id$sql$, array[:'u7', 'false'])],
  array[jsonb_build_array(jsonb_build_object('user_id', :'u1')),
        jsonb_build_array(jsonb_build_object('user_id', :'u2')),
        jsonb_build_array(jsonb_build_object('user_id', :'u7'))],
  'PIN_VERIFIED_SQL records a right PIN');

select is(
  (select jsonb_object_agg(user_id, jsonb_build_object('tries', failed_attempts,
     'verified', last_verified_at is not null, 'spend', last_spend_at is not null))
   from authsec.pins where user_id in (:'u1', :'u2', :'u7')),
  jsonb_build_object(
    :'u1', jsonb_build_object('tries', 2, 'verified', true, 'spend', false),
    :'u2', jsonb_build_object('tries', 4, 'verified', true, 'spend', false),
    :'u7', jsonb_build_object('tries', 0, 'verified', true, 'spend', false)),
  'after a right PIN the count is the wrong PINs on the person''s live vault links (an expired link''s no longer count), 4 at most so one more wrong PIN locks, and 0 without any');

-- A PIN reset clears them (D-156 item 13) ------------------------------------------------------------
select is(
  array[
    pg_temp.ids36(pg_temp.rows36($sql$update authsec.secure_links set wrong_pins = 0
  where user_id = $1::uuid and purpose = 'vault' and wrong_pins > 0 returning id$sql$, array[:'u1'])),
    pg_temp.ids36(pg_temp.rows36($sql$update authsec.secure_links set wrong_pins = 0
  where user_id = $1::uuid and purpose = 'vault' and wrong_pins > 0 returning id$sql$, array[:'u1']))],
  array[:'l1' || ',' || :'l2', ''],
  'VAULT_WRONG_PINS_CLEAR_SQL answers the person''s vault links that had wrong PINs, expired ones too, then none');

select is(
  (select string_agg(wrong_pins::text, ',' order by id) from authsec.secure_links
   where id in (:'l1', :'l2', :'l3', :'l4')),
  '0,0,0,5', 'VAULT_WRONG_PINS_CLEAR_SQL sets them back to 0, and no one else''s');

-- Passes: what each is bound to -------------------------------------------------------------------------
select is(
  array[
    pg_temp.rows36($sql$insert into authsec.vault_passes (id, pass_hash, link_id,
  user_id, action, card_id, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid,
    now() + make_interval(mins => $7::int))
  returning expires_at$sql$, array[:'p1', :'h1', :'l3', :'u1', 'open', null, '5']),
    pg_temp.rows36($sql$insert into authsec.vault_passes (id, pass_hash, link_id,
  user_id, action, card_id, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid,
    now() + make_interval(mins => $7::int))
  returning expires_at$sql$, array[:'p2', :'h2', :'l3', :'u1', 'set_default', :'card1', '5']),
    pg_temp.rows36($sql$insert into authsec.vault_passes (id, pass_hash, link_id,
  user_id, action, card_id, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid,
    now() + make_interval(mins => $7::int))
  returning expires_at$sql$, array[:'p3', :'h3', :'l3', :'u1', 'remove_card', :'card2', '5']),
    pg_temp.rows36($sql$insert into authsec.vault_passes (id, pass_hash, link_id,
  user_id, action, card_id, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid,
    now() + make_interval(mins => $7::int))
  returning expires_at$sql$, array[:'p4', :'h4', :'l3', :'u1', 'add_card', null, '5']),
    pg_temp.rows36($sql$insert into authsec.vault_passes (id, pass_hash, link_id,
  user_id, action, card_id, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid,
    now() + make_interval(mins => $7::int))
  returning expires_at$sql$, array[:'p8', :'h8', :'l4', :'u2', 'open', null, '5']),
    pg_temp.rows36($sql$insert into authsec.vault_passes (id, pass_hash, link_id,
  user_id, action, card_id, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid,
    now() + make_interval(mins => $7::int))
  returning expires_at$sql$, array[gen_random_uuid()::text, repeat('6', 62) || 'a1', :'l3', :'u1', 'open', null, '6'])],
  array[jsonb_build_array(jsonb_build_object('expires_at', now() + interval '5 minutes')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '5 minutes')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '5 minutes')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '5 minutes')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '5 minutes')),
        to_jsonb('23514'::text)],
  'VAULT_PASS_INSERT_SQL records a pass for 5 minutes, and never longer');

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, card_id, expires_at)
          values (gen_random_uuid(), repeat('6', 62) || 'a2', %L, %L, 'open', %L, now() + interval '5 minutes') $q$,
      :'l3', :'u1', :'card1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, card_id, expires_at)
          values (gen_random_uuid(), repeat('6', 62) || 'a3', %L, %L, 'add_card', %L, now() + interval '5 minutes') $q$,
      :'l3', :'u1', :'card1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, expires_at)
          values (gen_random_uuid(), repeat('6', 62) || 'a4', %L, %L, 'remove_card', now() + interval '5 minutes') $q$,
      :'l3', :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, expires_at)
          values (gen_random_uuid(), repeat('6', 62) || 'a5', %L, %L, 'set_default', now() + interval '5 minutes') $q$,
      :'l3', :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, expires_at)
          values (gen_random_uuid(), repeat('6', 62) || 'a6', %L, %L, 'close_wallet', now() + interval '5 minutes') $q$,
      :'l3', :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, created_at, expires_at)
          values (gen_random_uuid(), repeat('6', 62) || 'a7', %L, %L, 'open', now(), now()) $q$,
      :'l3', :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, expires_at)
          values (gen_random_uuid(), repeat('6', 62) || 'A8', %L, %L, 'open', now() + interval '5 minutes') $q$,
      :'l3', :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, expires_at, redeemed_at)
          values (gen_random_uuid(), repeat('6', 62) || 'a9', %L, %L, 'open', now() + interval '5 minutes', now()) $q$,
      :'l3', :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, expires_at, redeem_key)
          values (gen_random_uuid(), repeat('6', 62) || 'aa', %L, %L, 'open', now() + interval '5 minutes', 'vault:key-0099') $q$,
      :'l3', :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, expires_at, redeemed_at, redeem_key)
          values (gen_random_uuid(), repeat('6', 62) || 'ab', %L, %L, 'open', now() + interval '5 minutes', now(), 'short') $q$,
      :'l3', :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, expires_at)
          values (gen_random_uuid(), %L, %L, %L, 'open', now() + interval '5 minutes') $q$,
      :'h1', :'l3', :'u1'))],
  array['23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23505'],
  'a card exactly for set_default and remove_card; one of the four actions; a live span; a SHA-256 in hex, used once; redeemed together with its key, and a key of the right shape');

-- Redeeming a pass (the wallet's), and a retry -------------------------------------------------------
select is(
  array[
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[:'h2', :'u1', 'remove_card', :'card1', 'vault:key-0001']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[:'h2', :'u1', 'set_default', :'card2', 'vault:key-0001']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[:'h2', :'u1', 'set_default', null, 'vault:key-0001']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[:'h2', :'u2', 'set_default', :'card1', 'vault:key-0001']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[:'h2', :'u1', 'set_default', :'card1', 'vault:key-0001']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[:'h2', :'u1', 'set_default', :'card1', 'vault:key-0002']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[:'h1', :'u1', 'open', :'card1', 'vault:key-0003']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[:'h1', :'u1', 'open', null, 'vault:key-0003'])],
  array['[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb,
        jsonb_build_array(jsonb_build_object('id', :'p2')), '[]'::jsonb,
        '[]'::jsonb, jsonb_build_array(jsonb_build_object('id', :'p1'))],
  'VAULT_PASS_REDEEM_SQL answers yes once, only for the action, card and person the pass is bound to (no card only for a pass with none)');

-- p7: redeemed, then expired.
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, created_at, expires_at,
          redeemed_at, redeem_key)
        values (%L, %L, %L, %L, 'open', now() - interval '10 minutes', now() - interval '6 minutes',
          now() - interval '8 minutes', 'vault:key-0007') $q$,
    :'p7', :'h7', :'l2', :'u1')),
  'ok:1', 'a pass redeemed and since expired written');

select is(
  array[
    pg_temp.rows36($sql$select id from authsec.vault_passes
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid and redeem_key = $5::text
    and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))$sql$, array[:'h2', :'u1', 'set_default', :'card1', 'vault:key-0001']),
    pg_temp.rows36($sql$select id from authsec.vault_passes
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid and redeem_key = $5::text
    and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))$sql$, array[:'h2', :'u1', 'set_default', :'card1', 'vault:key-0002']),
    pg_temp.rows36($sql$select id from authsec.vault_passes
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid and redeem_key = $5::text
    and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))$sql$, array[:'h2', :'u1', 'set_default', :'card2', 'vault:key-0001']),
    pg_temp.rows36($sql$select id from authsec.vault_passes
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid and redeem_key = $5::text
    and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))$sql$, array[:'h3', :'u1', 'remove_card', :'card2', 'vault:key-0001']),
    pg_temp.rows36($sql$select id from authsec.vault_passes
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid and redeem_key = $5::text
    and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))$sql$, array[:'h7', :'u1', 'open', null, 'vault:key-0007'])],
  array[jsonb_build_array(jsonb_build_object('id', :'p2')), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb],
  'VAULT_PASS_RETRY_SQL answers yes again for the same key and binding, and never after the pass expired');

-- Closed during a PIN lock or while a reset is required (D-156 item 6), and with no PIN ----------------
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, expires_at, redeemed_at, redeem_key) values
        (gen_random_uuid(), repeat('6', 62) || 'b3', %L, %L, 'open', now() + interval '5 minutes', null, null),
        (gen_random_uuid(), repeat('6', 62) || 'b4', %L, %L, 'open', now() + interval '5 minutes', null, null),
        (gen_random_uuid(), repeat('6', 62) || 'b9', %L, %L, 'open', now() + interval '5 minutes', null, null),
        (gen_random_uuid(), repeat('6', 62) || 'c3', %L, %L, 'open', now() + interval '5 minutes', now(), 'vault:key-0033') $q$,
    :'l3', :'u3', :'l3', :'u4', :'l3', :'u9', :'l3', :'u3')),
  'ok:4', 'passes of a locked person, one awaiting a reset and one with no PIN written');

select is(
  array[
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'b3', :'u3', 'open', null, 'vault:key-0031']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'b4', :'u4', 'open', null, 'vault:key-0041']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'b9', :'u9', 'open', null, 'vault:key-0091']),
    pg_temp.rows36($sql$select id from authsec.vault_passes
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid and redeem_key = $5::text
    and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))$sql$, array[repeat('6', 62) || 'c3', :'u3', 'open', null, 'vault:key-0033'])],
  array['[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb],
  'a pass, even to open the Vault, is not redeemed (nor retried) while the PIN is locked or needs a reset, nor for a person with no PIN');

-- Read-only during a freeze, a SIM-change block, a long-inactive reset awaiting support and the 24 hours
-- after a reset (D-089 readings, D-156 item 14); closed, opening included, during the SIM-change block
-- and the long-inactive reset (D-156 item 15) ------------------------------------------------------------
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, card_id, expires_at, redeemed_at, redeem_key) values
        (gen_random_uuid(), repeat('6', 62) || 'd5', %L, %L, 'add_card', null, now() + interval '5 minutes', null, null),
        (gen_random_uuid(), repeat('6', 62) || 'e5', %L, %L, 'set_default', %L, now() + interval '5 minutes', null, null),
        (gen_random_uuid(), repeat('6', 62) || 'f5', %L, %L, 'open', null, now() + interval '5 minutes', null, null),
        (gen_random_uuid(), repeat('6', 62) || 'd6', %L, %L, 'remove_card', %L, now() + interval '5 minutes', null, null),
        (gen_random_uuid(), repeat('6', 62) || 'f6', %L, %L, 'open', null, now() + interval '5 minutes', null, null),
        (gen_random_uuid(), repeat('6', 62) || 'e6', %L, %L, 'open', null, now() + interval '5 minutes', null, null),
        (gen_random_uuid(), repeat('6', 62) || 'c6', %L, %L, 'add_card', null, now() + interval '5 minutes', now(), 'vault:key-0066'),
        (gen_random_uuid(), repeat('6', 62) || 'd7', %L, %L, 'add_card', null, now() + interval '5 minutes', null, null),
        (gen_random_uuid(), repeat('6', 62) || 'f7', %L, %L, 'open', null, now() + interval '5 minutes', null, null),
        (gen_random_uuid(), repeat('6', 62) || 'd8', %L, %L, 'add_card', null, now() + interval '5 minutes', null, null) $q$,
    :'l3', :'u5', :'l3', :'u5', :'card1', :'l3', :'u5',
    :'l3', :'u6', :'card1', :'l3', :'u6', :'l3', :'u6', :'l3', :'u6',
    :'l3', :'u7', :'l3', :'u7', :'l3', :'u8')),
  'ok:10', 'passes of people under a freeze, a SIM-change block, the post-reset cap and an ended block written');

select is(
  array[
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'd5', :'u5', 'add_card', null, 'vault:key-0051']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'e5', :'u5', 'set_default', :'card1', 'vault:key-0052']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'd6', :'u6', 'remove_card', :'card1', 'vault:key-0061']),
    pg_temp.rows36($sql$select id from authsec.vault_passes
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid and redeem_key = $5::text
    and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))$sql$, array[repeat('6', 62) || 'c6', :'u6', 'add_card', null, 'vault:key-0066']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'd7', :'u7', 'add_card', null, 'vault:key-0071']),
    to_jsonb(pg_temp.ids36(pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'f5', :'u5', 'open', null, 'vault:key-0053']))),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'f6', :'u6', 'open', null, 'vault:key-0062']),
    to_jsonb(pg_temp.ids36(pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'f7', :'u7', 'open', null, 'vault:key-0072']))),
    to_jsonb(pg_temp.ids36(pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'd8', :'u8', 'add_card', null, 'vault:key-0081'])))],
  array['[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb,
        to_jsonb((select id::text from authsec.vault_passes where pass_hash = repeat('6', 62) || 'f5')),
        '[]'::jsonb,
        to_jsonb((select id::text from authsec.vault_passes where pass_hash = repeat('6', 62) || 'f7')),
        to_jsonb((select id::text from authsec.vault_passes where pass_hash = repeat('6', 62) || 'd8'))],
  'a change (adding, removing, the default) is refused, and not retried, under a freeze, a SIM-change block or the post-reset cap; opening the Vault still redeems under a freeze or the cap, never under a SIM-change block; a lifted freeze and an ended block refuse nothing');

select is(
  array[
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'd5', upper(:'u5'), 'add_card', null, 'vault:key-0054']),
    pg_temp.rows36($sql$select id from authsec.vault_passes
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid and redeem_key = $5::text
    and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))$sql$, array[repeat('6', 62) || 'c6', upper(:'u6'), 'add_card', null, 'vault:key-0066']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'e6', upper(:'u6'), 'open', null, 'vault:key-0063'])],
  array['[]'::jsonb, '[]'::jsonb, '[]'::jsonb],
  'the read-only check reads the blocks of the uuid itself, so an upper-case user id is refused the same way');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version) values (%L, %L, 1) $q$, :'u10', :'phc')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until)
          values (gen_random_uuid(), 'user', %L, 'inactive_reset', now() - interval '30 hours', null) $q$, :'u10')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, expires_at) values
          (gen_random_uuid(), repeat('6', 62) || 'da', %L, %L, 'add_card', now() + interval '5 minutes'),
          (gen_random_uuid(), repeat('6', 62) || 'fa', %L, %L, 'open', now() + interval '5 minutes') $q$,
      :'l3', :'u10', :'l3', :'u10'))],
  array['ok:1', 'ok:1', 'ok:2'],
  'a person whose long-inactive reset waits for support, past its 24-hour cap: PIN, block and passes written');

select is(
  array[
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'da', :'u10', 'add_card', null, 'vault:key-0101']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[repeat('6', 62) || 'fa', :'u10', 'open', null, 'vault:key-0102'])],
  array['[]'::jsonb, '[]'::jsonb],
  'while a long-inactive reset waits for support, with no end, the Vault is closed: neither a change nor opening redeems');

-- A PIN reset or change voids live passes, redeemed or not (D-156 item 11) ---------------------------
select is(
  array[
    pg_temp.ids36(pg_temp.rows36($sql$update authsec.vault_passes set voided_at = now()
  where user_id = $1::uuid and voided_at is null and expires_at > now()
  returning id$sql$, array[:'u1'])),
    pg_temp.ids36(pg_temp.rows36($sql$update authsec.vault_passes set voided_at = now()
  where user_id = $1::uuid and voided_at is null and expires_at > now()
  returning id$sql$, array[:'u1']))],
  array[:'p1' || ',' || :'p2' || ',' || :'p3' || ',' || :'p4', ''],
  'VAULT_PASSES_VOID_SQL answers the person''s passes still within their 5 minutes, redeemed or not, once');

select is(
  (select string_agg(id::text || ':' || (voided_at is not null)::text, ',' order by id)
   from authsec.vault_passes where id in (:'p1', :'p2', :'p3', :'p4', :'p7', :'p8')),
  :'p1' || ':true,' || :'p2' || ':true,' || :'p3' || ':true,' || :'p4' || ':true,' || :'p7' || ':false,' || :'p8' || ':false',
  'VAULT_PASSES_VOID_SQL voids them, never one already expired or anyone else''s');

select is(
  array[
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[:'h3', :'u1', 'remove_card', :'card2', 'vault:key-0004']),
    pg_temp.rows36($sql$update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))
  returning id$sql$, array[:'h4', :'u1', 'add_card', null, 'vault:key-0005']),
    pg_temp.rows36($sql$select id from authsec.vault_passes
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid and redeem_key = $5::text
    and voided_at is null and expires_at > now()
    and exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))$sql$, array[:'h2', :'u1', 'set_default', :'card1', 'vault:key-0001'])],
  array['[]'::jsonb, '[]'::jsonb, '[]'::jsonb],
  'a voided pass is never redeemed, and a redeemed one voided by the reset answers no to its same-key retry');

-- What a pass is bound to never changes; nothing is deleted; another actor kind sees nothing ------------
select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.vault_passes set card_id = %L where id = %L $q$, :'card2', :'p2')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.vault_passes set action = 'open' where id = %L $q$, :'p3')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.vault_passes set expires_at = now() + interval '1 minute' where id = %L $q$, :'p8')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.vault_passes set user_id = %L where id = %L $q$, :'u2', :'p8')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ delete from authsec.vault_passes where id = %L $q$, :'p8')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.vault_passes set voided_at = now() where id = %L $q$, :'p8')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ select id from authsec.vault_passes where user_id = %L $q$, :'u1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ insert into authsec.vault_passes (id, pass_hash, link_id, user_id, action, expires_at)
          values (gen_random_uuid(), repeat('6', 62) || 'ff', %L, %L, 'open', now() + interval '5 minutes') $q$,
      :'l3', :'u1'))],
  array['42501', '42501', '42501', '42501', '42501', 'ok:1', 'ok:0', '42501'],
  'svc_auth_app changes only a pass''s redemption and voiding, deletes none, and sees and writes nothing without the system context');

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.vault_passes set voided_at = null where id = %L $q$, :'p1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.vault_passes set voided_at = now() - interval '1 minute' where id = %L $q$, :'p3')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
      $q$ update authsec.vault_passes set redeemed_at = null, redeem_key = null where pass_hash = repeat('6', 62) || 'f5' $q$),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
      $q$ update authsec.vault_passes set redeem_key = 'vault:key-9999' where pass_hash = repeat('6', 62) || 'f5' $q$),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
      $q$ update authsec.vault_passes set voided_at = now() where pass_hash = repeat('6', 62) || 'f5' $q$)],
  array['P0001', 'P0001', 'P0001', 'P0001', 'ok:1'],
  'a voided pass is final and a redemption stays as made, for the runtime role too (trigger); a redeemed pass can still be voided');

-- Approvals bind the Dovo Points and the saved card (D-156 item 1, D-089 item 5) ------------------------
select is(
  array[
    pg_temp.rows36($sql$insert into authsec.pin_approvals (id, approval_hash, link_id,
  user_id, ref_type, ref_id, amount_cents, summary_hash, expires_at, points_used, saved_card_id)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::int, $11::uuid)
  returning expires_at$sql$, array[:'a1', :'ha1', :'la1', :'u1', 'order', :'ref1', '4050',
      :'summary', '10', '2', :'card1']),
    pg_temp.rows36($sql$insert into authsec.pin_approvals (id, approval_hash, link_id,
  user_id, ref_type, ref_id, amount_cents, summary_hash, expires_at, points_used, saved_card_id)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::int, $11::uuid)
  returning expires_at$sql$, array[:'a3', :'ha3', :'la3', :'u1', 'order', :'ref1', '4350',
      :'summary', '10', '0', null]),
    pg_temp.rows36($sql$insert into authsec.pin_approvals (id, approval_hash, link_id,
  user_id, ref_type, ref_id, amount_cents, summary_hash, expires_at, points_used, saved_card_id)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::int, $11::uuid)
  returning expires_at$sql$, array[:'a2', :'ha2', :'la2', :'u1', 'order', :'ref1', '4050',
      :'summary', '10', '4', :'card1']),
    pg_temp.rows36($sql$insert into authsec.pin_approvals (id, approval_hash, link_id,
  user_id, ref_type, ref_id, amount_cents, summary_hash, expires_at, points_used, saved_card_id)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::int, $11::uuid)
  returning expires_at$sql$, array[:'a2', :'ha2', :'la2', :'u1', 'order', :'ref1', '4050',
      :'summary', '10', '-1', :'card1'])],
  array[jsonb_build_array(jsonb_build_object('expires_at', now() + interval '10 minutes')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '10 minutes')),
        to_jsonb('23514'::text), to_jsonb('23514'::text)],
  'APPROVAL_INSERT_SQL records the points (0 to 3) and the card (or none, the default) with the approval');

select is(
  array[
    to_jsonb(has_table_privilege('svc_auth_app', 'authsec.pin_approvals', 'update')),
    to_jsonb(has_column_privilege('svc_auth_app', 'authsec.pin_approvals', 'redeemed_at', 'update')),
    to_jsonb(has_column_privilege('svc_auth_app', 'authsec.pin_approvals', 'redeem_key', 'update')),
    to_jsonb(has_column_privilege('svc_auth_app', 'authsec.pin_approvals', 'voided_at', 'update')),
    to_jsonb(has_column_privilege('svc_auth_app', 'authsec.pin_approvals', 'points_used', 'update')),
    to_jsonb(has_column_privilege('svc_auth_app', 'authsec.pin_approvals', 'saved_card_id', 'update')),
    to_jsonb(has_column_privilege('svc_auth_app', 'authsec.pin_approvals', 'amount_cents', 'update')),
    to_jsonb(has_column_privilege('svc_auth_app', 'authsec.pin_approvals', 'summary_hash', 'update')),
    to_jsonb(has_column_privilege('svc_auth_app', 'authsec.pin_approvals', 'ref_id', 'update')),
    to_jsonb(has_column_privilege('svc_auth_app', 'authsec.pin_approvals', 'user_id', 'update')),
    to_jsonb(has_column_privilege('svc_auth_app', 'authsec.pin_approvals', 'expires_at', 'update')),
    to_jsonb(pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.pin_approvals set points_used = 0 where id = %L $q$, :'a1')))],
  array['false', 'true', 'true', 'true', 'false', 'false', 'false', 'false', 'false', 'false', 'false',
        '"42501"']::jsonb[],
  'svc_auth_app updates only an approval''s redemption and voiding, never what the PIN approved (the points and the card included)');

select is(
  array[
    pg_temp.rows36($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, array[:'ha1', :'u1', 'order', :'ref1', '4050', 'wallet:key-0001', '1', :'card1']),
    pg_temp.rows36($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, array[:'ha1', :'u1', 'order', :'ref1', '4050', 'wallet:key-0001', '2', null]),
    pg_temp.rows36($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, array[:'ha1', :'u1', 'order', :'ref1', '4050', 'wallet:key-0001', '2', :'card2']),
    pg_temp.rows36($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, array[:'ha1', :'u1', 'order', :'ref1', '4050', 'wallet:key-0001', '2', :'card1']),
    pg_temp.rows36($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, array[:'ha3', :'u1', 'order', :'ref1', '4350', 'wallet:key-0003', '0', :'card1']),
    pg_temp.rows36($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, array[:'ha3', :'u1', 'order', :'ref1', '4350', 'wallet:key-0003', '0', null])],
  array['[]'::jsonb, '[]'::jsonb, '[]'::jsonb, jsonb_build_array(jsonb_build_object('id', :'a1')),
        '[]'::jsonb, jsonb_build_array(jsonb_build_object('id', :'a3'))],
  'APPROVAL_REDEEM_SQL answers yes only for the exact points and card, both ways: no card for a bound card, nor a card for an approval with none');

select is(
  array[
    pg_temp.rows36($sql$select id from authsec.pin_approvals
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int and redeem_key = $6::text
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and voided_at is null and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))$sql$, array[:'ha1', :'u1', 'order', :'ref1', '4050', 'wallet:key-0001', '2', :'card1']),
    pg_temp.rows36($sql$select id from authsec.pin_approvals
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int and redeem_key = $6::text
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and voided_at is null and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))$sql$, array[:'ha1', :'u1', 'order', :'ref1', '4050', 'wallet:key-0001', '0', :'card1']),
    pg_temp.rows36($sql$select id from authsec.pin_approvals
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int and redeem_key = $6::text
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and voided_at is null and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))$sql$, array[:'ha1', :'u1', 'order', :'ref1', '4050', 'wallet:key-0001', '2', null]),
    pg_temp.rows36($sql$select id from authsec.pin_approvals
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int and redeem_key = $6::text
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and voided_at is null and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))$sql$, array[:'ha3', :'u1', 'order', :'ref1', '4350', 'wallet:key-0003', '0', null])],
  array[jsonb_build_array(jsonb_build_object('id', :'a1')), '[]'::jsonb, '[]'::jsonb,
        jsonb_build_array(jsonb_build_object('id', :'a3'))],
  'APPROVAL_RETRY_SQL answers the same key again only with the same points and card');

select * from finish();
