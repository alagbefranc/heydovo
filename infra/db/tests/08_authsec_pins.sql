-- auth-security slice 2 (0008, D-082 items 2 and 4, D-004, D-005): pins and pin_approvals. Shape,
-- RLS (authsec.* is system only, docs/RLS_POLICIES.md), the constraints, and the exact statements
-- src/db.ts sends for the PIN (run verbatim as svc_auth_app with the context withSystemActor sets;
-- test/db.test.ts checks each text is the one in src/db.ts). Every row is added by this test (probe
-- ids below) and rolled back with it, and every assertion on rows is filtered to them, so it can run
-- on a database in use (--existing). The whole file is one transaction, so now() is the same
-- everywhere in it: expired rows are written with explicit older times.
-- Each statement casts every parameter in its text, so the helper below passes them all as text.
-- The outbox insert (packages/sdk postgresOutbox) is covered by 03_outbox_and_processed_events.sql.
\ir helpers.psql
select plan(51);

\set probe_user 00000000-0000-4000-8000-00000000d001
\set probe_user2 00000000-0000-4000-8000-00000000d002
\set probe_user3 00000000-0000-4000-8000-00000000d003
\set probe_link 00000000-0000-7000-8000-00000000d010
\set probe_link2 00000000-0000-7000-8000-00000000d011
\set probe_link_old 00000000-0000-7000-8000-00000000d012
\set probe_link_x 00000000-0000-7000-8000-00000000d013
\set probe_ref 00000000-0000-7000-8000-00000000d020
\set probe_approval 00000000-0000-7000-8000-00000000d030
\set probe_approval_old 00000000-0000-7000-8000-00000000d031
\set probe_approval_x 00000000-0000-7000-8000-00000000d032
\set probe_block 00000000-0000-7000-8000-00000000d040
\set phc '$argon2id$v=19$m=19456,t=2,p=1$MDEyMzQ1Njc4OWFiY2RlZg$BQwcjWFzRAI1Q14ODj55S/QQaZZqb6L7ldKisiD2HVI'
\set phc2 '$argon2id$v=19$m=19456,t=2,p=1$ZmVkY2JhOTg3NjU0MzIxMA$BQwcjWFzRAI1Q14ODj55S/QQaZZqb6L7ldKisiD2HVI'
\set hash_a 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
\set hash_b 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
\set hash_c 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'
\set summary 'abababababababababababababababababababababababababababababababab'

create temp table slice2 (name text primary key);
insert into slice2 values ('pins'), ('pin_approvals');

-- Runs `p_sql` as svc_auth_app with actor kind `p_kind` (as withSystemActor does) and returns its
-- rows as a JSON array, or the SQLSTATE as a JSON string. Wrapped in a CTE, so INSERT, UPDATE and
-- SELECT ... FOR UPDATE work alike; parameters go with EXECUTE ... USING as text (each statement
-- casts its own), so the statement's text is used as it is. Unused parameters are ignored.
create function pg_temp.pin_rows(p_sql text, p_kind text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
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

-- Shape -----------------------------------------------------------------------------------------
select is(
  (select count(*)::int from slice2
   join pg_class c on c.oid = to_regclass(format('authsec.%I', slice2.name))
   where pg_get_userbyid(c.relowner) = 'svc_auth_owner' and c.relrowsecurity and c.relforcerowsecurity),
  2, 'pins and pin_approvals exist in authsec, owned by svc_auth_owner, RLS enabled and forced');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = 'authsec.pins'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('user_id', 'uuid', true), ('pin_hash', 'text', true), ('pepper_version', 'smallint', true),
            ('set_at', 'timestamp with time zone', true), ('failed_attempts', 'integer', true),
            ('locked_at', 'timestamp with time zone', false),
            ('reset_required_at', 'timestamp with time zone', false),
            ('reset_at', 'timestamp with time zone', false),
            ('last_verified_at', 'timestamp with time zone', false),
            ('last_spend_at', 'timestamp with time zone', false) $$,
  'pins: the hash, its pepper version, the tries, the lock marks and the times; no PIN, no pepper');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = 'authsec.pin_approvals'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('id', 'uuid', true), ('approval_hash', 'text', true), ('link_id', 'uuid', true),
            ('user_id', 'uuid', true), ('ref_type', 'text', true), ('ref_id', 'uuid', true),
            ('amount_cents', 'integer', true), ('summary_hash', 'text', true),
            ('created_at', 'timestamp with time zone', true),
            ('expires_at', 'timestamp with time zone', true),
            ('redeemed_at', 'timestamp with time zone', false),
            ('voided_at', 'timestamp with time zone', false), ('redeem_key', 'text', false),
            -- Added by 0036 (D-156): the points and the saved card, bound with the approval.
            ('points_used', 'smallint', true), ('saved_card_id', 'uuid', false) $$,
  'pin_approvals: the approval id''s hash (never the id), the bound fields, expiry, voiding and redemption');

-- Indexes, read by position (indkey is an int2vector, subscripts from 0).
select is(
  (select count(*)::int
   from (values ('authsec.pins'::regclass, 'user_id'),
                ('authsec.pin_approvals'::regclass, 'id')) t(rel, col)
   where exists (
     select 1 from pg_index i
     join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
     where i.indrelid = t.rel and i.indisprimary and i.indnatts = 1 and a.attname = t.col)),
  2, 'primary keys: pins.user_id and pin_approvals.id, one column each');

select is(
  (select array_agg(a.attname::text order by a.attname)
   from pg_index i
   join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
   where i.indrelid = 'authsec.pin_approvals'::regclass and i.indisunique and not i.indisprimary
     and i.indnatts = 1),
  array['approval_hash', 'link_id'],
  'pin_approvals: the approval hash and the link are each unique (one approval per link)');

select ok(
  (select coalesce(bool_or(true), false)
   from pg_index i
   join pg_attribute a0 on a0.attrelid = i.indrelid and a0.attnum = i.indkey[0]
   join pg_attribute a1 on a1.attrelid = i.indrelid and a1.attnum = i.indkey[1]
   where i.indrelid = 'authsec.pin_approvals'::regclass and not i.indisunique and i.indnatts = 2
     and a0.attname = 'user_id' and a1.attname = 'created_at'),
  'pin_approvals is indexed by (user_id, created_at) for the post-reset cap');

-- Policies and privileges -------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec' and p.tablename in ('pins', 'pin_approvals')
     and p.cmd = 'ALL' and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
     and p.qual like '%actor_kind()%''system''%' and p.with_check like '%actor_kind()%''system''%'),
  2, 'pins and pin_approvals: one policy each, svc_auth_app as system');

select is(
  (select count(*)::int from pg_policies p join slice2 on p.tablename = slice2.name
   where p.schemaname = 'authsec'),
  2, 'no other policy on these tables');

select is(
  array(select t || ':' || p from unnest(array['pins', 'pin_approvals']) t,
        unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p
        where has_table_privilege('svc_auth_app', format('authsec.%I', t), p) order by 1),
  array['pin_approvals:insert', 'pin_approvals:select',
        'pins:insert', 'pins:select', 'pins:update'],
  'svc_auth_app selects, inserts and updates pins, selects and inserts approvals (since 0036 it updates only their redemption and voiding, pgTAP 36), and never deletes or truncates');

-- Constraints (as svc_auth_app, system) ----------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version) values (%L, 'plain-pin-482913', 1) $q$,
      :'probe_user3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version) values (%L, %L, 0) $q$,
      :'probe_user3', :'phc')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version, failed_attempts)
          values (%L, %L, 1, 6) $q$, :'probe_user3', :'phc')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version, locked_at)
          values (%L, %L, 1, now()) $q$, :'probe_user3', :'phc')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version, failed_attempts)
          values (%L, %L, 1, 5) $q$, :'probe_user3', :'phc')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version, last_spend_at)
          values (%L, %L, 1, now()) $q$, :'probe_user3', :'phc'))],
  array['23514', '23514', '23514', '23514', '23514', '23514'],
  'pins refuses a non-PHC hash, a pepper version outside 1-9, more than 5 tries, LOCKED without 5 tries and 5 tries without LOCKED, and a spend without a check');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pin_approvals (id, approval_hash, link_id, user_id, ref_type, ref_id,
            amount_cents, summary_hash, expires_at)
          values (%L, %L, %L, %L, 'order', %L, 100, %L, now() + interval '11 minutes') $q$,
      :'probe_approval_x', :'hash_b', :'probe_link_x', :'probe_user3', :'probe_ref', :'summary')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pin_approvals (id, approval_hash, link_id, user_id, ref_type, ref_id,
            amount_cents, summary_hash, expires_at, redeem_key)
          values (%L, %L, %L, %L, 'order', %L, 100, %L, now() + interval '5 minutes', 'hold:key-1') $q$,
      :'probe_approval_x', :'hash_b', :'probe_link_x', :'probe_user3', :'probe_ref', :'summary')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pin_approvals (id, approval_hash, link_id, user_id, ref_type, ref_id,
            amount_cents, summary_hash, expires_at)
          values (%L, 'NOT-A-HASH', %L, %L, 'order', %L, 100, %L, now() + interval '5 minutes') $q$,
      :'probe_approval_x', :'probe_link_x', :'probe_user3', :'probe_ref', :'summary')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.pin_approvals (id, approval_hash, link_id, user_id, ref_type, ref_id,
            amount_cents, summary_hash, expires_at)
          values (%L, %L, %L, %L, 'order', %L, 0, %L, now() + interval '5 minutes') $q$,
      :'probe_approval_x', :'hash_b', :'probe_link_x', :'probe_user3', :'probe_ref', :'summary'))],
  array['23514', '23514', '23514', '23514'],
  'pin_approvals refuses a life over 10 minutes, a redeem key without a redemption, a bad hash and a zero amount');

-- RLS without the system context ----------------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{}', format(
      $q$ insert into authsec.pins (user_id, pin_hash, pepper_version) values (%L, %L, 1) $q$,
      :'probe_user3', :'phc')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ insert into authsec.pin_approvals (id, approval_hash, link_id, user_id, ref_type, ref_id,
            amount_cents, summary_hash, expires_at)
          values (%L, %L, %L, %L, 'order', %L, 100, %L, now() + interval '5 minutes') $q$,
      :'probe_approval_x', :'hash_b', :'probe_link_x', :'probe_user3', :'probe_ref', :'summary'))],
  array['42501', '42501'],
  'without actor kind system svc_auth_app adds nothing to either table');

-- The statements of src/db.ts, verbatim -----------------------------------------------------------
select is(
  pg_temp.pin_rows($sql$insert into authsec.pins (user_id, pin_hash, pepper_version)
  values ($1::uuid, $2::text, $3::int)
  on conflict (user_id) do nothing returning user_id$sql$, 'system', array[:'probe_user', :'phc', '1']),
  jsonb_build_array(jsonb_build_object('user_id', :'probe_user')),
  'PIN_INSERT_SQL adds a PIN');

select is(
  pg_temp.pin_rows($sql$insert into authsec.pins (user_id, pin_hash, pepper_version)
  values ($1::uuid, $2::text, $3::int)
  on conflict (user_id) do nothing returning user_id$sql$, 'system', array[:'probe_user', :'phc2', '1']),
  '[]'::jsonb, 'PIN_INSERT_SQL never replaces an existing PIN (no row)');

select is(
  (pg_temp.pin_rows($sql$select user_id, pin_hash, pepper_version, set_at, failed_attempts, locked_at,
  reset_required_at, reset_at, last_verified_at, last_spend_at from authsec.pins where user_id = $1::uuid$sql$, 'system', array[:'probe_user']) -> 0)
    - 'set_at',
  jsonb_build_object('user_id', :'probe_user', 'pin_hash', :'phc', 'pepper_version', 1,
    'failed_attempts', 0, 'locked_at', null, 'reset_required_at', null, 'reset_at', null,
    'last_verified_at', null, 'last_spend_at', null),
  'PIN_SQL reads the row, the first hash kept');

select is(
  jsonb_array_length(pg_temp.pin_rows($sql$select user_id, pin_hash, pepper_version, set_at, failed_attempts, locked_at,
  reset_required_at, reset_at, last_verified_at, last_spend_at from authsec.pins where user_id = $1::uuid for update$sql$, 'system', array[:'probe_user'])),
  1, 'PIN_FOR_UPDATE_SQL reads and locks the row');

select is(
  array[
    pg_temp.pin_rows($sql$update authsec.pins set failed_attempts = failed_attempts + 1,
  locked_at = case when failed_attempts + 1 >= $2::int then now() else null end
  where user_id = $1::uuid and locked_at is null
  returning failed_attempts, locked_at is not null as locked$sql$, 'system', array[:'probe_user', '5']),
    pg_temp.pin_rows($sql$update authsec.pins set failed_attempts = failed_attempts + 1,
  locked_at = case when failed_attempts + 1 >= $2::int then now() else null end
  where user_id = $1::uuid and locked_at is null
  returning failed_attempts, locked_at is not null as locked$sql$, 'system', array[:'probe_user', '5']),
    pg_temp.pin_rows($sql$update authsec.pins set failed_attempts = failed_attempts + 1,
  locked_at = case when failed_attempts + 1 >= $2::int then now() else null end
  where user_id = $1::uuid and locked_at is null
  returning failed_attempts, locked_at is not null as locked$sql$, 'system', array[:'probe_user', '5']),
    pg_temp.pin_rows($sql$update authsec.pins set failed_attempts = failed_attempts + 1,
  locked_at = case when failed_attempts + 1 >= $2::int then now() else null end
  where user_id = $1::uuid and locked_at is null
  returning failed_attempts, locked_at is not null as locked$sql$, 'system', array[:'probe_user', '5']),
    pg_temp.pin_rows($sql$update authsec.pins set failed_attempts = failed_attempts + 1,
  locked_at = case when failed_attempts + 1 >= $2::int then now() else null end
  where user_id = $1::uuid and locked_at is null
  returning failed_attempts, locked_at is not null as locked$sql$, 'system', array[:'probe_user', '5']),
    pg_temp.pin_rows($sql$update authsec.pins set failed_attempts = failed_attempts + 1,
  locked_at = case when failed_attempts + 1 >= $2::int then now() else null end
  where user_id = $1::uuid and locked_at is null
  returning failed_attempts, locked_at is not null as locked$sql$, 'system', array[:'probe_user', '5'])],
  array['[{"failed_attempts": 1, "locked": false}]', '[{"failed_attempts": 2, "locked": false}]',
        '[{"failed_attempts": 3, "locked": false}]', '[{"failed_attempts": 4, "locked": false}]',
        '[{"failed_attempts": 5, "locked": true}]', '[]']::jsonb[],
  'PIN_FAILED_SQL counts each wrong try, locks at the fifth, and never counts a locked PIN');

select is(
  pg_temp.pin_rows($sql$update authsec.pins set pin_hash = $2::text, pepper_version = $3::int,
  reset_at = now(), failed_attempts = 0, locked_at = null, reset_required_at = null
  where user_id = $1::uuid returning user_id$sql$, 'system', array[:'probe_user', :'phc2', '2']),
  jsonb_build_array(jsonb_build_object('user_id', :'probe_user')),
  'PIN_REPLACE_SQL replaces the hash on a reset');

select is(
  (select jsonb_build_object('hash', pin_hash = :'phc2', 'version', pepper_version,
     'tries', failed_attempts, 'locked', locked_at is not null, 'reset', reset_at is not null)
   from authsec.pins where user_id = :'probe_user'),
  '{"hash": true, "version": 2, "tries": 0, "locked": false, "reset": true}'::jsonb,
  'after PIN_REPLACE_SQL: the new hash and version, the tries and the lock cleared, the reset time set');

select is(
  array[
    pg_temp.pin_rows($sql$update authsec.pins set pin_hash = $2::text, pepper_version = $3::int
  where user_id = $1::uuid and pepper_version = $4::int returning user_id$sql$, 'system', array[:'probe_user', :'phc', '3', '1']),
    pg_temp.pin_rows($sql$update authsec.pins set pin_hash = $2::text, pepper_version = $3::int
  where user_id = $1::uuid and pepper_version = $4::int returning user_id$sql$, 'system', array[:'probe_user', :'phc', '3', '2'])],
  array['[]'::jsonb, jsonb_build_array(jsonb_build_object('user_id', :'probe_user'))],
  'PIN_REHASH_SQL re-hashes only while the row still has the version it was checked with');

select is(
  array[
    pg_temp.pin_rows($sql$update authsec.pins set failed_attempts = least(4,
    (select coalesce(sum(l.wrong_pins), 0)::int from authsec.secure_links l
      where l.user_id = $1::uuid and l.purpose = 'vault' and l.expires_at > now())),
  last_verified_at = now(),
  last_spend_at = case when $2::boolean then now() else last_spend_at end
  where user_id = $1::uuid returning user_id$sql$, 'system', array[:'probe_user', 'false']),
    pg_temp.pin_rows($sql$update authsec.pins set failed_attempts = least(4,
    (select coalesce(sum(l.wrong_pins), 0)::int from authsec.secure_links l
      where l.user_id = $1::uuid and l.purpose = 'vault' and l.expires_at > now())),
  last_verified_at = now(),
  last_spend_at = case when $2::boolean then now() else last_spend_at end
  where user_id = $1::uuid returning user_id$sql$, 'system', array[:'probe_user', 'true'])],
  array[jsonb_build_array(jsonb_build_object('user_id', :'probe_user')),
        jsonb_build_array(jsonb_build_object('user_id', :'probe_user'))],
  'PIN_VERIFIED_SQL records a right PIN');

select is(
  (select jsonb_build_object('verified', last_verified_at is not null, 'spend', last_spend_at is not null)
   from authsec.pins where user_id = :'probe_user'),
  '{"verified": true, "spend": true}'::jsonb, 'a spend is recorded only when asked');

-- Links: two live pin_approve links and one past its expiry, written as the service would.
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, ref_type, ref_id,
            amount_cents, summary_hash, expires_at)
          values (%L, repeat('1', 64), %L, 'pin_approve', 'order', %L, 4250, %L, now() + interval '10 minutes') $q$,
      :'probe_link', :'probe_user', :'probe_ref', :'summary')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, ref_type, ref_id,
            amount_cents, summary_hash, expires_at)
          values (%L, repeat('2', 64), %L, 'pin_approve', 'order', %L, 750, %L, now() + interval '10 minutes') $q$,
      :'probe_link2', :'probe_user', :'probe_ref', :'summary')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, ref_type, ref_id,
            amount_cents, summary_hash, created_at, expires_at)
          values (%L, repeat('3', 64), %L, 'pin_approve', 'order', %L, 100, %L,
            now() - interval '20 minutes', now() - interval '10 minutes') $q$,
      :'probe_link_old', :'probe_user', :'probe_ref', :'summary'))],
  array['ok:1', 'ok:1', 'ok:1'], 'probe links written');

select is(
  pg_temp.pin_rows($sql$update authsec.secure_links set used_at = now()
  where id = $1::uuid and used_at is null and expires_at > now()
  returning id, user_id, ref_type, ref_id, amount_cents, summary_hash$sql$, 'system', array[:'probe_link']),
  jsonb_build_array(jsonb_build_object('id', :'probe_link', 'user_id', :'probe_user',
    'ref_type', 'order', 'ref_id', :'probe_ref', 'amount_cents', 4250, 'summary_hash', :'summary')),
  'LINK_USE_SQL uses a live link once and returns what an approval is bound to');

select is(
  array[
    pg_temp.pin_rows($sql$update authsec.secure_links set used_at = now()
  where id = $1::uuid and used_at is null and expires_at > now()
  returning id, user_id, ref_type, ref_id, amount_cents, summary_hash$sql$, 'system', array[:'probe_link']),
    pg_temp.pin_rows($sql$update authsec.secure_links set used_at = now()
  where id = $1::uuid and used_at is null and expires_at > now()
  returning id, user_id, ref_type, ref_id, amount_cents, summary_hash$sql$, 'system', array[:'probe_link_old'])],
  array['[]'::jsonb, '[]'::jsonb],
  'LINK_USE_SQL never uses a link twice, nor one past its expiry');

select is(
  pg_temp.pin_rows($sql$insert into authsec.pin_approvals (id, approval_hash, link_id,
  user_id, ref_type, ref_id, amount_cents, summary_hash, expires_at, points_used, saved_card_id)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::int, $11::uuid)
  returning expires_at$sql$, 'system', array[:'probe_approval', :'hash_a',
    :'probe_link', :'probe_user', 'order', :'probe_ref', '4250', :'summary', '10', '0']),
  jsonb_build_array(jsonb_build_object('expires_at', now() + interval '10 minutes')),
  'APPROVAL_INSERT_SQL records the approval for 10 minutes');

select is(
  pg_temp.pin_rows($sql$insert into authsec.pin_approvals (id, approval_hash, link_id,
  user_id, ref_type, ref_id, amount_cents, summary_hash, expires_at, points_used, saved_card_id)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::int, $11::uuid)
  returning expires_at$sql$, 'system', array[:'probe_approval_x', :'hash_b',
    :'probe_link', :'probe_user', 'order', :'probe_ref', '100', :'summary', '10', '0']),
  to_jsonb('23505'::text), 'APPROVAL_INSERT_SQL: one approval per link');

-- An approval that expired unredeemed (written directly, with older times).
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.pin_approvals (id, approval_hash, link_id, user_id, ref_type, ref_id,
          amount_cents, summary_hash, created_at, expires_at)
        values (%L, %L, %L, %L, 'order', %L, 900, %L, now() - interval '20 minutes',
          now() - interval '10 minutes') $q$,
    :'probe_approval_old', :'hash_b', :'probe_link_old', :'probe_user', :'probe_ref', :'summary')),
  'ok:1', 'an expired probe approval written');

select is(
  pg_temp.pin_rows($sql$select coalesce(sum(amount_cents), 0)::int as spent
  from authsec.pin_approvals
  where user_id = $1::uuid and created_at >= $2::timestamptz
    and voided_at is null and (redeemed_at is not null or expires_at > now())$sql$, 'system',
    array[:'probe_user', (now() - interval '1 hour')::text]),
  '[{"spent": 4250}]'::jsonb,
  'APPROVAL_SPENT_SQL counts a live approval, not one that expired unredeemed');

-- A voided approval, still within its time: given back too (a freeze voids it).
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.pin_approvals (id, approval_hash, link_id, user_id, ref_type, ref_id,
          amount_cents, summary_hash, expires_at, voided_at)
        values (gen_random_uuid(), repeat('7', 64), gen_random_uuid(), %L, 'order', %L, 700, %L,
          now() + interval '5 minutes', now()) $q$,
    :'probe_user', :'probe_ref', :'summary')),
  'ok:1', 'a voided probe approval written');

select is(
  pg_temp.pin_rows($sql$select coalesce(sum(amount_cents), 0)::int as spent
  from authsec.pin_approvals
  where user_id = $1::uuid and created_at >= $2::timestamptz
    and voided_at is null and (redeemed_at is not null or expires_at > now())$sql$, 'system',
    array[:'probe_user', (now() - interval '1 hour')::text]),
  '[{"spent": 4250}]'::jsonb,
  'APPROVAL_SPENT_SQL does not count a voided approval');

select is(
  array[
    pg_temp.pin_rows($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, 'system',
      array[:'hash_a', :'probe_user', 'order', :'probe_ref', '4251', 'hold:key-1', '0']),
    pg_temp.pin_rows($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, 'system',
      array[:'hash_a', :'probe_user', 'booking', :'probe_ref', '4250', 'hold:key-1', '0']),
    pg_temp.pin_rows($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, 'system',
      array[:'hash_a', :'probe_user2', 'order', :'probe_ref', '4250', 'hold:key-1', '0']),
    pg_temp.pin_rows($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, 'system',
      array[:'hash_b', :'probe_user', 'order', :'probe_ref', '900', 'hold:key-1', '0'])],
  array['[]', '[]', '[]', '[]']::jsonb[],
  'APPROVAL_REDEEM_SQL refuses a wrong amount, ref type or user, and an expired approval');

-- The service redeems with APPROVAL_REDEEM_SQL and, when that returns no row, asks
-- APPROVAL_RETRY_SQL (src/db.ts), both verbatim here: the first redemption returns the row, a
-- retry with the same key gets the same answer from the retry statement, and another key gets
-- nothing from either.
select is(
  array[
    pg_temp.pin_rows($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, 'system',
      array[:'hash_a', :'probe_user', 'order', :'probe_ref', '4250', 'hold:key-1', '0']),
    pg_temp.pin_rows($sql$select id from authsec.pin_approvals
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int and redeem_key = $6::text
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and voided_at is null and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))$sql$, 'system',
      array[:'hash_a', :'probe_user', 'order', :'probe_ref', '4250', 'hold:key-1', '0']),
    pg_temp.pin_rows($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, 'system',
      array[:'hash_a', :'probe_user', 'order', :'probe_ref', '4250', 'hold:key-2', '0']),
    pg_temp.pin_rows($sql$select id from authsec.pin_approvals
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int and redeem_key = $6::text
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and voided_at is null and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))$sql$, 'system',
      array[:'hash_a', :'probe_user', 'order', :'probe_ref', '4250', 'hold:key-2', '0'])],
  array[jsonb_build_array(jsonb_build_object('id', :'probe_approval')),
        jsonb_build_array(jsonb_build_object('id', :'probe_approval')), '[]'::jsonb, '[]'::jsonb],
  'APPROVAL_REDEEM_SQL redeems once (one row); APPROVAL_RETRY_SQL answers a retry with the same key; another key gets nothing');

select is(
  pg_temp.pin_rows($sql$select coalesce(sum(amount_cents), 0)::int as spent
  from authsec.pin_approvals
  where user_id = $1::uuid and created_at >= $2::timestamptz
    and voided_at is null and (redeemed_at is not null or expires_at > now())$sql$, 'system',
    array[:'probe_user', (now() - interval '1 hour')::text]),
  '[{"spent": 4250}]'::jsonb, 'APPROVAL_SPENT_SQL still counts it once redeemed');

select is(
  array[
    pg_temp.pin_rows($sql$insert into authsec.blocks (id, subject_type, subject_id, kind, until)
  values ($1::uuid, 'user', $2::text, $3::text, $4::timestamptz) returning id$sql$, 'system',
      array[:'probe_block', :'probe_user', 'locked', null]),
    pg_temp.pin_rows($sql$insert into authsec.blocks (id, subject_type, subject_id, kind, until)
  values ($1::uuid, 'user', $2::text, $3::text, $4::timestamptz) returning id$sql$, 'system',
      array[:'probe_block', :'probe_user', 'locked', null])],
  array[jsonb_build_array(jsonb_build_object('id', :'probe_block')), to_jsonb('23505'::text)],
  'BLOCK_INSERT_SQL adds a block on a user; the same id twice is refused by the key');

select is(
  pg_temp.pin_rows(replace($sql$insert into authsec.blocks (id, subject_type, subject_id, kind, until)
  values ($1::uuid, 'user', $2::text, $3::text, $4::timestamptz) returning id$sql$, '$1::uuid', 'gen_random_uuid()'), 'system',
    array[null, :'probe_user2', 'step_up', null]),
  to_jsonb('23514'::text), 'a user block of a staff-phone kind is refused by the table');

select is(
  array[
    pg_temp.pin_rows($sql$update authsec.blocks set lifted_at = now()
  where subject_type = 'user' and subject_id = $1::text and kind = any($2::text[])
    and lifted_at is null and (until is null or until > now())
  returning kind$sql$, 'system', array[:'probe_user', '{locked,reset_required}']),
    pg_temp.pin_rows($sql$update authsec.blocks set lifted_at = now()
  where subject_type = 'user' and subject_id = $1::text and kind = any($2::text[])
    and lifted_at is null and (until is null or until > now())
  returning kind$sql$, 'system', array[:'probe_user', '{locked,reset_required}'])],
  array['[{"kind": "locked"}]', '[]']::jsonb[],
  'BLOCKS_LIFT_SQL lifts the active blocks of those kinds once');

-- Active blocks only, and redemption refused when voided, locked, reset-required or frozen -------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until)
          values (gen_random_uuid(), 'user', %L, 'sim_change', now() - interval '4 days',
            now() - interval '1 day') $q$, :'probe_user2')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, lifted_at)
          values (gen_random_uuid(), 'user', %L, 'frozen', now() - interval '2 hours',
            now() - interval '1 hour') $q$, :'probe_user2')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, until)
          values (gen_random_uuid(), 'user', %L, 'post_reset_cap', now() + interval '1 day') $q$,
      :'probe_user2'))],
  array['ok:1', 'ok:1', 'ok:1'], 'probe blocks: an ended, a lifted and an active one');

select is(
  (select jsonb_agg(r ->> 'kind') from jsonb_array_elements(
     pg_temp.pin_rows($sql$select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks
  where subject_type = 'user' and subject_id = $1::text and kind = any($2::text[])
    and lifted_at is null and (until is null or until > now())
  order by set_at desc, id desc$sql$, 'system',
       array[:'probe_user2', '{frozen,sim_change,post_reset_cap,inactive_reset}'])) r),
  '["post_reset_cap"]'::jsonb,
  'ACTIVE_BLOCKS_SQL returns only blocks not lifted and not past their until');

select is(
  pg_temp.pin_rows($sql$select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks
  where subject_type = 'user' and subject_id = $1::text and kind = any($2::text[])
    and lifted_at is null and (until is null or until > now())
  order by set_at desc, id desc$sql$, null, array[:'probe_user2', '{post_reset_cap}']),
  '[]'::jsonb, 'ACTIVE_BLOCKS_SQL without the system context reads nothing');

select is(
  array[
    pg_temp.pin_rows($sql$insert into authsec.pin_approvals (id, approval_hash, link_id,
  user_id, ref_type, ref_id, amount_cents, summary_hash, expires_at, points_used, saved_card_id)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::int, $11::uuid)
  returning expires_at$sql$, 'system', array[:'probe_approval_x', :'hash_c',
      :'probe_link2', :'probe_user', 'order', :'probe_ref', '750', :'summary', '10', '0']) -> 0 ? 'expires_at',
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      'update authsec.pins set reset_required_at = now() where user_id = %L', :'probe_user'))
      = 'ok:1'],
  array[true, true], 'a second live approval, and the user''s PIN now reset-required');

select is(
  array[
    pg_temp.pin_rows($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, 'system',
      array[:'hash_c', :'probe_user', 'order', :'probe_ref', '750', 'hold:key-3', '0']),
    pg_temp.pin_rows($sql$select id from authsec.pin_approvals
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int and redeem_key = $6::text
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and voided_at is null and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))$sql$, 'system',
      array[:'hash_a', :'probe_user', 'order', :'probe_ref', '4250', 'hold:key-1', '0'])],
  array['[]', '[]']::jsonb[],
  'while RESET_REQUIRED neither a redemption nor a retry is answered');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      'update authsec.pins set reset_required_at = null where user_id = %L', :'probe_user')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind)
          values (gen_random_uuid(), 'user', %L, 'frozen') $q$, :'probe_user'))],
  array['ok:1', 'ok:1'], 'the PIN usable again, and the account frozen');

select is(
  pg_temp.pin_rows($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, 'system',
    array[:'hash_c', :'probe_user', 'order', :'probe_ref', '750', 'hold:key-3', '0']),
  '[]'::jsonb, 'while Frozen no approval is redeemed');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.blocks set lifted_at = now() where subject_type = 'user'
          and subject_id = %L and kind = 'frozen' $q$, :'probe_user')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      'update authsec.pin_approvals set voided_at = now() where id = %L', :'probe_approval_x'))],
  array['ok:1', 'ok:1'], 'the freeze lifted, and the approval voided');

select is(
  pg_temp.pin_rows($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, 'system',
    array[:'hash_c', :'probe_user', 'order', :'probe_ref', '750', 'hold:key-3', '0']),
  '[]'::jsonb, 'a voided approval is never redeemed');

select is(
  pg_temp.pin_rows($sql$select id from authsec.pin_approvals
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int and redeem_key = $6::text
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and voided_at is null and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))$sql$, 'system',
    array[:'hash_a', :'probe_user', 'order', :'probe_ref', '4250', 'hold:key-1', '0']),
  jsonb_build_array(jsonb_build_object('id', :'probe_approval')),
  'with the PIN usable and no freeze, the earlier redemption''s retry is answered again');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    'delete from authsec.pin_approvals where id = %L', :'probe_approval')),
  '42501', 'svc_auth_app cannot delete an approval');

select is(
  array[
    pg_temp.pin_rows($sql$update authsec.pin_approvals set voided_at = now()
  where user_id = $1::uuid and redeemed_at is null and voided_at is null
  returning id$sql$, null, array[:'probe_user']),
    pg_temp.pin_rows($sql$update authsec.pin_approvals set voided_at = now()
  where user_id = $1::uuid and redeemed_at is null and voided_at is null
  returning id$sql$, 'system', array[:'probe_user']),
    pg_temp.pin_rows($sql$update authsec.pin_approvals set voided_at = now()
  where user_id = $1::uuid and redeemed_at is null and voided_at is null
  returning id$sql$, 'system', array[:'probe_user'])],
  array['[]'::jsonb, jsonb_build_array(jsonb_build_object('id', :'probe_approval_old')), '[]'::jsonb],
  'APPROVALS_VOID_SQL voids only the unredeemed, unvoided approvals, once, and only as system');

-- Without the system context ---------------------------------------------------------------------
select is(
  array[
    pg_temp.pin_rows($sql$select user_id, pin_hash, pepper_version, set_at, failed_attempts, locked_at,
  reset_required_at, reset_at, last_verified_at, last_spend_at from authsec.pins where user_id = $1::uuid$sql$, null, array[:'probe_user']),
    pg_temp.pin_rows($sql$select user_id, pin_hash, pepper_version, set_at, failed_attempts, locked_at,
  reset_required_at, reset_at, last_verified_at, last_spend_at from authsec.pins where user_id = $1::uuid for update$sql$, 'user', array[:'probe_user']),
    pg_temp.pin_rows($sql$update authsec.pins set failed_attempts = failed_attempts + 1,
  locked_at = case when failed_attempts + 1 >= $2::int then now() else null end
  where user_id = $1::uuid and locked_at is null
  returning failed_attempts, locked_at is not null as locked$sql$, null, array[:'probe_user', '5']),
    pg_temp.pin_rows($sql$update authsec.pins set pin_hash = $2::text, pepper_version = $3::int,
  reset_at = now(), failed_attempts = 0, locked_at = null, reset_required_at = null
  where user_id = $1::uuid returning user_id$sql$, 'staff', array[:'probe_user', :'phc', '1']),
    pg_temp.pin_rows($sql$update authsec.secure_links set used_at = now()
  where id = $1::uuid and used_at is null and expires_at > now()
  returning id, user_id, ref_type, ref_id, amount_cents, summary_hash$sql$, null, array[:'probe_link2']),
    pg_temp.pin_rows($sql$select coalesce(sum(amount_cents), 0)::int as spent
  from authsec.pin_approvals
  where user_id = $1::uuid and created_at >= $2::timestamptz
    and voided_at is null and (redeemed_at is not null or expires_at > now())$sql$, null,
      array[:'probe_user', (now() - interval '1 hour')::text]),
    pg_temp.pin_rows($sql$update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))
  returning id$sql$, null,
      array[:'hash_a', :'probe_user', 'order', :'probe_ref', '4250', 'hold:key-1', '0']),
    pg_temp.pin_rows($sql$update authsec.blocks set lifted_at = now()
  where subject_type = 'user' and subject_id = $1::text and kind = any($2::text[])
    and lifted_at is null and (until is null or until > now())
  returning kind$sql$, null, array[:'probe_user', '{locked}'])],
  array['[]', '[]', '[]', '[]', '[]', '[{"spent": 0}]', '[]', '[]']::jsonb[],
  'without actor kind system the statements read, change and redeem nothing');

select is(
  array[
    pg_temp.pin_rows($sql$insert into authsec.pins (user_id, pin_hash, pepper_version)
  values ($1::uuid, $2::text, $3::int)
  on conflict (user_id) do nothing returning user_id$sql$, null, array[:'probe_user2', :'phc', '1']),
    pg_temp.pin_rows($sql$insert into authsec.pin_approvals (id, approval_hash, link_id,
  user_id, ref_type, ref_id, amount_cents, summary_hash, expires_at, points_used, saved_card_id)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::int, $11::uuid)
  returning expires_at$sql$, 'user', array[:'probe_approval_x', :'hash_b',
      :'probe_link2', :'probe_user', 'order', :'probe_ref', '750', :'summary', '10', '0']),
    pg_temp.pin_rows($sql$insert into authsec.blocks (id, subject_type, subject_id, kind, until)
  values ($1::uuid, 'user', $2::text, $3::text, $4::timestamptz) returning id$sql$, null,
      array[:'probe_approval_x', :'probe_user', 'locked', null])],
  array[to_jsonb('42501'::text), to_jsonb('42501'::text), to_jsonb('42501'::text)],
  'without actor kind system the inserts are refused');

select * from finish();
rollback;
