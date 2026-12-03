-- auth-security slice 3 (0009): link creation, one-time codes, freezes and lifts. Shape, RLS
-- (authsec.* is system only, docs/RLS_POLICIES.md), the constraints, and the exact statements
-- src/db.ts sends for slice 3 (run verbatim as svc_auth_app with the context withSystemActor sets;
-- test/db.test.ts checks each text is the one in src/db.ts). Every row is added by this test (probe
-- ids and a fictional 555-01xx number below) and rolled back with it, and every assertion on rows
-- is filtered to them, so it can run on a database in use (--existing). The whole file is one
-- transaction, so now() is the same everywhere in it: older rows are written with explicit times.
\ir helpers.psql
select plan(48);

\set probe_user 00000000-0000-4000-8000-00000000e001
\set probe_user2 00000000-0000-4000-8000-00000000e002
\set probe_staff 00000000-0000-4000-8000-00000000e003
\set link1 00000000-0000-7000-8000-00000000e010
\set link2 00000000-0000-7000-8000-00000000e011
\set link_old 00000000-0000-7000-8000-00000000e012
\set link_x 00000000-0000-7000-8000-00000000e013
\set probe_ref 00000000-0000-7000-8000-00000000e020
\set otp1 00000000-0000-7000-8000-00000000e030
\set otp2 00000000-0000-7000-8000-00000000e031
\set otp_old 00000000-0000-7000-8000-00000000e032
\set otp4 00000000-0000-7000-8000-00000000e033
\set otp5 00000000-0000-7000-8000-00000000e034
\set otp_x 00000000-0000-7000-8000-00000000e035
\set block1 00000000-0000-7000-8000-00000000e040
\set block2 00000000-0000-7000-8000-00000000e041
\set block_old 00000000-0000-7000-8000-00000000e042
\set event1 00000000-0000-7000-8000-00000000e050
\set phone '+16135550142'
\set hash_a 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
\set hash_b 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
\set summary 'abababababababababababababababababababababababababababababababab'

create temp table slice3 (name text primary key);
insert into slice3 values ('otp_challenges'), ('security_events');

-- Runs `p_sql` as svc_auth_app with actor kind `p_kind` (as withSystemActor does) and returns its
-- rows as a JSON array, or the SQLSTATE as a JSON string (08's helper, with 11 parameters).
create function pg_temp.rows3(p_sql text, p_kind text, p text[]) returns jsonb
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
  (select count(*)::int from slice3
   join pg_class c on c.oid = to_regclass(format('authsec.%I', slice3.name))
   where pg_get_userbyid(c.relowner) = 'svc_auth_owner' and c.relrowsecurity and c.relforcerowsecurity),
  2, 'otp_challenges and security_events exist in authsec, owned by svc_auth_owner, RLS enabled and forced');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = 'authsec.otp_challenges'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('id', 'uuid', true), ('phone_e164', 'text', true), ('user_id', 'uuid', false),
            ('link_id', 'uuid', false), ('purpose', 'text', true), ('code_hash', 'text', true),
            ('idempotency_key', 'text', true), ('created_at', 'timestamp with time zone', true),
            ('expires_at', 'timestamp with time zone', true), ('attempts', 'integer', true),
            ('consumed_at', 'timestamp with time zone', false),
            -- 0020 (D-106): wrong holder PINs typed with this code.
            ('holder_pin_failures', 'integer', true) $$,
  'otp_challenges: the code''s keyed hash (never the code), its number, link, purpose, tries and life');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = 'authsec.security_events'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('id', 'uuid', true), ('subject_type', 'text', true), ('subject_id', 'text', true),
            ('kind', 'text', true), ('detail', 'jsonb', true),
            ('at', 'timestamp with time zone', true) $$,
  'security_events: subject, kind, detail and time');

select is(
  (select array_agg(attname::text || ':' || format_type(atttypid, atttypmod) order by attname)
   from pg_attribute
   where not attisdropped and ((attrelid = 'authsec.secure_links'::regclass
       and attname in ('issued_by', 'idempotency_key', 'voided_at'))
     or (attrelid = 'authsec.blocks'::regclass and attname in ('cause', 'lift_key')))),
  array['cause:text', 'idempotency_key:text', 'issued_by:text', 'lift_key:text',
        'voided_at:timestamp with time zone'],
  'secure_links gains issued_by, idempotency_key and voided_at; blocks gains cause and lift_key');

-- Indexes, read by position (indkey is an int2vector, subscripts from 0).
select ok(
  (select coalesce(bool_or(true), false)
   from pg_index i
   join pg_attribute a0 on a0.attrelid = i.indrelid and a0.attnum = i.indkey[0]
   join pg_attribute a1 on a1.attrelid = i.indrelid and a1.attnum = i.indkey[1]
   where i.indrelid = 'authsec.secure_links'::regclass and i.indisunique and i.indnatts = 2
     and a0.attname = 'issued_by' and a1.attname = 'idempotency_key' and i.indpred is not null),
  'secure_links: one link per issuer and idempotency key');

select ok(
  (select coalesce(bool_or(true), false)
   from pg_index i
   join pg_attribute a0 on a0.attrelid = i.indrelid and a0.attnum = i.indkey[0]
   join pg_attribute a1 on a1.attrelid = i.indrelid and a1.attnum = i.indkey[1]
   join pg_attribute a2 on a2.attrelid = i.indrelid and a2.attnum = i.indkey[2]
   where i.indrelid = 'authsec.secure_links'::regclass and not i.indisunique and i.indnatts = 3
     and a0.attname = 'user_id' and a1.attname = 'purpose' and a2.attname = 'created_at'),
  'secure_links is indexed by (user_id, purpose, created_at) for the link cap');

select is(
  (select array_agg(a0.attname::text || '+' || a1.attname::text || ':' || i.indisunique::text
     order by a1.attname)
   from pg_index i
   join pg_attribute a0 on a0.attrelid = i.indrelid and a0.attnum = i.indkey[0]
   join pg_attribute a1 on a1.attrelid = i.indrelid and a1.attnum = i.indkey[1]
   where i.indrelid = 'authsec.otp_challenges'::regclass and i.indnatts = 2
     and a0.attname = 'phone_e164'),
  array['phone_e164+created_at:false', 'phone_e164+idempotency_key:true'],
  'otp_challenges: unique per number and key; indexed by number and time for the send limit');

select ok(
  (select coalesce(bool_or(true), false) from pg_constraint c
   where c.conrelid = 'authsec.otp_challenges'::regclass and c.contype = 'f'
     and c.confrelid = 'authsec.secure_links'::regclass),
  'otp_challenges.link_id references secure_links');

-- Policies and privileges -------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec' and p.tablename in ('otp_challenges', 'security_events')
     and p.cmd = 'ALL' and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
     and p.qual like '%actor_kind()%''system''%' and p.with_check like '%actor_kind()%''system''%'),
  2, 'otp_challenges and security_events: one policy each, svc_auth_app as system');

select is(
  (select count(*)::int from pg_policies p join slice3 on p.tablename = slice3.name
   where p.schemaname = 'authsec'),
  2, 'no other policy on these tables');

select is(
  array(select t || ':' || p from unnest(array['otp_challenges', 'security_events']) t,
        unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p
        where has_table_privilege('svc_auth_app', format('authsec.%I', t), p) order by 1),
  array['otp_challenges:insert', 'otp_challenges:select', 'otp_challenges:update',
        'security_events:insert', 'security_events:select'],
  'svc_auth_app never deletes a code, and only adds to and reads security_events');

-- Links: written with LINK_INSERT_SQL, plus one created two hours ago (written directly) ----------
select is(
  array[
    pg_temp.rows3($sql$insert into authsec.secure_links (id, token_hash, user_id, purpose,
  ref_type, ref_id, amount_cents, summary_hash, expires_at, issued_by, idempotency_key)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::text, $11::text)
  on conflict (issued_by, idempotency_key) where idempotency_key is not null do nothing
  returning expires_at$sql$, 'system', array[:'link1', :'hash_a', :'probe_user',
      'setup', null, null, null, null, '30', 'agent-orchestrator', 'link:key-0001']),
    pg_temp.rows3($sql$insert into authsec.secure_links (id, token_hash, user_id, purpose,
  ref_type, ref_id, amount_cents, summary_hash, expires_at, issued_by, idempotency_key)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::text, $11::text)
  on conflict (issued_by, idempotency_key) where idempotency_key is not null do nothing
  returning expires_at$sql$, 'system', array[:'link2', repeat('2', 64), :'probe_user',
      'pin_approve', 'order', :'probe_ref', '4250', :'summary', '10', 'order-booking-service', 'link:key-0002'])],
  array[jsonb_build_array(jsonb_build_object('expires_at', now() + interval '30 minutes')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '10 minutes'))],
  'LINK_INSERT_SQL adds a link with its issuer, key and life');

select is(
  array[
    pg_temp.rows3($sql$insert into authsec.secure_links (id, token_hash, user_id, purpose,
  ref_type, ref_id, amount_cents, summary_hash, expires_at, issued_by, idempotency_key)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::text, $11::text)
  on conflict (issued_by, idempotency_key) where idempotency_key is not null do nothing
  returning expires_at$sql$, 'system', array[:'link_x', repeat('3', 64), :'probe_user',
      'setup', null, null, null, null, '30', 'agent-orchestrator', 'link:key-0001']),
    pg_temp.rows3($sql$insert into authsec.secure_links (id, token_hash, user_id, purpose,
  ref_type, ref_id, amount_cents, summary_hash, expires_at, issued_by, idempotency_key)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::text, $11::text)
  on conflict (issued_by, idempotency_key) where idempotency_key is not null do nothing
  returning expires_at$sql$, 'system', array[:'link_x', repeat('3', 64), :'probe_user',
      'setup', null, null, null, null, '30', 'user-service', 'link:key-0003'])],
  array['[]'::jsonb, to_jsonb('23514'::text)],
  'LINK_INSERT_SQL: a second link under an issuer''s key adds nothing (no row); only the contract''s issuers');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, issued_by,
            idempotency_key, created_at, expires_at)
          values (%L, repeat('4', 64), %L, 'setup', 'agent-orchestrator', 'link:key-0009',
            now() - interval '2 hours', now() - interval '90 minutes') $q$,
      :'link_old', :'probe_user')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, issued_by, expires_at)
          values (%L, repeat('5', 64), %L, 'setup', 'agent-orchestrator', now() + interval '1 hour') $q$,
      :'link_x', :'probe_user')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, voided_at, expires_at)
          values (%L, repeat('5', 64), %L, 'setup', now(), now() + interval '1 hour') $q$,
      :'link_x', :'probe_user'))],
  array['ok:1', '23514', '23514'],
  'an older probe link written; an issuer without a key, and voided without used, are refused');

select is(
  array[
    pg_temp.rows3($sql$select id, user_id, purpose, ref_type, ref_id, amount_cents, summary_hash
  from authsec.secure_links where issued_by = $1::text and idempotency_key = $2::text$sql$, 'system', array['agent-orchestrator', 'link:key-0001']),
    pg_temp.rows3($sql$select id, user_id, purpose, ref_type, ref_id, amount_cents, summary_hash
  from authsec.secure_links where issued_by = $1::text and idempotency_key = $2::text$sql$, 'system', array['notification-service', 'link:key-0001'])],
  array[jsonb_build_array(jsonb_build_object('id', :'link1', 'user_id', :'probe_user', 'purpose', 'setup',
          'ref_type', null, 'ref_id', null, 'amount_cents', null, 'summary_hash', null)),
        '[]'::jsonb],
  'LINK_ISSUED_SQL finds a link by its issuer and key only');

select is(
  pg_temp.rows3($sql$update authsec.secure_links set token_hash = $2::text
  where id = $1::uuid and used_at is null and otp_verified_at is null and expires_at > now()
  returning expires_at$sql$, 'system', array[:'link1', :'hash_b']),
  jsonb_build_array(jsonb_build_object('expires_at', now() + interval '30 minutes')),
  'LINK_REKEY_SQL gives a live, unused, unconfirmed link a new token hash, same expiry');

select is(
  (select token_hash from authsec.secure_links where id = :'link1'), :'hash_b',
  'after LINK_REKEY_SQL only the new hash finds the link');

select is(
  array[
    pg_temp.rows3($sql$select count(*)::int as n from authsec.secure_links
  where user_id = $1::uuid and purpose = any($2::text[]) and issued_by = $3::text
    and created_at > now() - make_interval(mins => $4::int)$sql$, 'system', array[:'probe_user', '{setup}', 'agent-orchestrator', '60']),
    pg_temp.rows3($sql$select count(*)::int as n from authsec.secure_links
  where user_id = $1::uuid and purpose = any($2::text[]) and issued_by = $3::text
    and created_at > now() - make_interval(mins => $4::int)$sql$, 'system', array[:'probe_user', '{setup,unfreeze}', 'agent-orchestrator', '1440']),
    pg_temp.rows3($sql$select count(*)::int as n from authsec.secure_links
  where user_id = $1::uuid and purpose = any($2::text[]) and issued_by = $3::text
    and created_at > now() - make_interval(mins => $4::int)$sql$, 'system', array[:'probe_user', '{setup}', 'notification-service', '1440']),
    pg_temp.rows3($sql$select count(*)::int as n from authsec.secure_links
  where user_id = $1::uuid and purpose = any($2::text[]) and issued_by = $3::text
    and created_at > now() - make_interval(mins => $4::int)$sql$, 'system', array[:'probe_user', '{pin_approve}', 'order-booking-service', '60'])],
  array['[{"n": 1}]', '[{"n": 2}]', '[{"n": 0}]', '[{"n": 1}]']::jsonb[],
  'LINK_COUNT_SQL counts a user''s links by purpose and issuer within the window');

select is(
  array[
    pg_temp.rows3($sql$select exists (select 1 from authsec.secure_links
  where user_id = $1::uuid and purpose = $2::text and used_at is null and expires_at > now()) as live$sql$, 'system', array[:'probe_user', 'setup']),
    pg_temp.rows3($sql$select exists (select 1 from authsec.secure_links
  where user_id = $1::uuid and purpose = $2::text and used_at is null and expires_at > now()) as live$sql$, 'system', array[:'probe_user', 'unfreeze'])],
  array['[{"live": true}]', '[{"live": false}]']::jsonb[],
  'LINK_LIVE_SQL says whether a live link of the purpose exists');

select is(
  pg_temp.rows3($sql$select true as locked from pg_advisory_xact_lock(hashtextextended($1::text, 0))$sql$, 'system', array['authsec.links:' || :'probe_user']),
  '[{"locked": true}]'::jsonb, 'SUBJECT_LOCK_SQL takes the transaction''s advisory lock');

select is(
  array[
    pg_temp.rows3($sql$update authsec.secure_links set used_at = now(), voided_at = now()
  where user_id = $1::uuid and purpose = any($2::text[]) and used_at is null and expires_at > now()
    and ($3::text is null or issued_by = $3::text)
  returning id$sql$, 'system', array[:'probe_user', '{setup}', 'notification-service']),
    pg_temp.rows3($sql$update authsec.secure_links set used_at = now(), voided_at = now()
  where user_id = $1::uuid and purpose = any($2::text[]) and used_at is null and expires_at > now()
    and ($3::text is null or issued_by = $3::text)
  returning id$sql$, 'system', array[:'probe_user', '{setup}', null]),
    pg_temp.rows3($sql$update authsec.secure_links set used_at = now(), voided_at = now()
  where user_id = $1::uuid and purpose = any($2::text[]) and used_at is null and expires_at > now()
    and ($3::text is null or issued_by = $3::text)
  returning id$sql$, 'system', array[:'probe_user', '{setup}', null])],
  array['[]'::jsonb, jsonb_build_array(jsonb_build_object('id', :'link1')), '[]'::jsonb],
  'LINKS_VOID_SQL voids live links of the purposes (by issuer when named), once; never an expired one');

select is(
  (select jsonb_build_object('used', used_at is not null, 'voided', voided_at is not null)
   from authsec.secure_links where id = :'link1'),
  '{"used": true, "voided": true}'::jsonb, 'a voided link is also used, so no single-use check takes it');

select is(
  array[
    pg_temp.rows3($sql$update authsec.secure_links set token_hash = $2::text
  where id = $1::uuid and used_at is null and otp_verified_at is null and expires_at > now()
  returning expires_at$sql$, 'system', array[:'link1', :'hash_a']),
    pg_temp.rows3($sql$select exists (select 1 from authsec.secure_links
  where user_id = $1::uuid and purpose = $2::text and used_at is null and expires_at > now()) as live$sql$, 'system', array[:'probe_user', 'setup'])],
  array['[]'::jsonb, '[{"live": false}]'::jsonb],
  'a voided link is never re-keyed and no longer live');

select is(
  array[
    pg_temp.rows3($sql$update authsec.secure_links set otp_verified_at = now()
  where id = $1::uuid and used_at is null and expires_at > now() returning id$sql$, 'system', array[:'link2']),
    pg_temp.rows3($sql$update authsec.secure_links set otp_verified_at = now()
  where id = $1::uuid and used_at is null and expires_at > now() returning id$sql$, 'system', array[:'link1']),
    pg_temp.rows3($sql$update authsec.secure_links set token_hash = $2::text
  where id = $1::uuid and used_at is null and otp_verified_at is null and expires_at > now()
  returning expires_at$sql$, 'system', array[:'link2', :'hash_a'])],
  array[jsonb_build_array(jsonb_build_object('id', :'link2')), '[]'::jsonb, '[]'::jsonb],
  'LINK_OTP_VERIFIED_SQL confirms a live unused link only; a confirmed link is never re-keyed');

-- One-time codes --------------------------------------------------------------------------------
select is(
  array[
    pg_temp.rows3($sql$insert into authsec.otp_challenges (id, phone_e164, user_id, link_id,
  purpose, code_hash, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text, $7::text,
    now() + make_interval(mins => $8::int))
  returning expires_at$sql$, 'system', array[:'otp1', :'phone', :'probe_user', :'link2',
      'reverify', :'hash_a', 'otp:key-0001', '5']),
    pg_temp.rows3($sql$insert into authsec.otp_challenges (id, phone_e164, user_id, link_id,
  purpose, code_hash, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text, $7::text,
    now() + make_interval(mins => $8::int))
  returning expires_at$sql$, 'system', array[:'otp2', :'phone', null, null,
      'vendor_staff_phone', :'hash_b', 'otp:key-0002', '5'])],
  array[jsonb_build_array(jsonb_build_object('expires_at', now() + interval '5 minutes')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '5 minutes'))],
  'OTP_INSERT_SQL adds a page''s code bound to its link, and vendor-service''s with none');

select is(
  array[
    pg_temp.rows3($sql$insert into authsec.otp_challenges (id, phone_e164, user_id, link_id,
  purpose, code_hash, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text, $7::text,
    now() + make_interval(mins => $8::int))
  returning expires_at$sql$, 'system', array[:'otp_x', :'phone', :'probe_user', :'link2',
      'reverify', :'hash_a', 'otp:key-0001', '5']),
    pg_temp.rows3($sql$insert into authsec.otp_challenges (id, phone_e164, user_id, link_id,
  purpose, code_hash, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text, $7::text,
    now() + make_interval(mins => $8::int))
  returning expires_at$sql$, 'system', array[:'otp_x', :'phone', :'probe_user', :'link2',
      'reverify', :'hash_a', 'otp:key-0003', '20']),
    pg_temp.rows3($sql$insert into authsec.otp_challenges (id, phone_e164, user_id, link_id,
  purpose, code_hash, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text, $7::text,
    now() + make_interval(mins => $8::int))
  returning expires_at$sql$, 'system', array[:'otp_x', :'phone', :'probe_user', :'link2',
      'vendor_staff_phone', :'hash_a', 'otp:key-0003', '5']),
    pg_temp.rows3($sql$insert into authsec.otp_challenges (id, phone_e164, user_id, link_id,
  purpose, code_hash, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text, $7::text,
    now() + make_interval(mins => $8::int))
  returning expires_at$sql$, 'system', array[:'otp_x', :'phone', null, null,
      'setup', :'hash_a', 'otp:key-0003', '5']),
    pg_temp.rows3($sql$insert into authsec.otp_challenges (id, phone_e164, user_id, link_id,
  purpose, code_hash, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text, $7::text,
    now() + make_interval(mins => $8::int))
  returning expires_at$sql$, 'system', array[:'otp_x', :'phone', :'probe_user', :'link2',
      'reverify', '123456', 'otp:key-0003', '5'])],
  array[to_jsonb('23505'::text), to_jsonb('23514'::text), to_jsonb('23514'::text),
        to_jsonb('23514'::text), to_jsonb('23514'::text)],
  'otp_challenges refuses a repeated key, a life over 15 minutes, a link on a vendor code, a page code without one, and a code that is not a hash');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.otp_challenges (id, phone_e164, purpose, code_hash, idempotency_key,
          created_at, expires_at)
        values (%L, %L, 'vendor_staff_phone', %L, 'otp:key-0009', now() - interval '20 minutes',
          now() - interval '15 minutes') $q$, :'otp_old', :'phone', :'hash_a')),
  'ok:1', 'an older probe code written');

select is(
  array[
    pg_temp.rows3($sql$select count(*)::int as n from authsec.otp_challenges
  where phone_e164 = $1::text and created_at > now() - make_interval(mins => $2::int)$sql$, 'system', array[:'phone', '15']),
    pg_temp.rows3($sql$select count(*)::int as n from authsec.otp_challenges
  where phone_e164 = $1::text and created_at > now() - make_interval(mins => $2::int)$sql$, 'system', array[:'phone', '60'])],
  array['[{"n": 2}]', '[{"n": 3}]']::jsonb[],
  'OTP_COUNT_SQL counts a number''s codes within the window');

select is(
  (pg_temp.rows3($sql$select id, phone_e164, user_id, link_id, purpose, code_hash, created_at, expires_at,
  attempts, consumed_at from authsec.otp_challenges
  where phone_e164 = $1::text and idempotency_key = $2::text$sql$, 'system', array[:'phone', 'otp:key-0001']) -> 0)
    - 'created_at' - 'expires_at',
  jsonb_build_object('id', :'otp1', 'phone_e164', :'phone', 'user_id', :'probe_user', 'link_id', :'link2',
    'purpose', 'reverify', 'code_hash', :'hash_a', 'attempts', 0, 'consumed_at', null),
  'OTP_BY_KEY_SQL finds a code by its number and key');

select is(
  jsonb_array_length(pg_temp.rows3($sql$select id, phone_e164, user_id, link_id, purpose, code_hash, created_at, expires_at,
  attempts, consumed_at from authsec.otp_challenges where id = $1::uuid for update$sql$, 'system', array[:'otp1'])),
  1, 'OTP_FOR_UPDATE_SQL reads and locks the challenge');

select is(
  array[
    pg_temp.rows3($sql$update authsec.otp_challenges set attempts = attempts + 1,
  consumed_at = case when attempts + 1 >= $2::int then now() else null end
  where id = $1::uuid and consumed_at is null
  returning attempts, consumed_at is not null as spent$sql$, 'system', array[:'otp1', '2']),
    pg_temp.rows3($sql$update authsec.otp_challenges set attempts = attempts + 1,
  consumed_at = case when attempts + 1 >= $2::int then now() else null end
  where id = $1::uuid and consumed_at is null
  returning attempts, consumed_at is not null as spent$sql$, 'system', array[:'otp1', '2']),
    pg_temp.rows3($sql$update authsec.otp_challenges set attempts = attempts + 1,
  consumed_at = case when attempts + 1 >= $2::int then now() else null end
  where id = $1::uuid and consumed_at is null
  returning attempts, consumed_at is not null as spent$sql$, 'system', array[:'otp1', '2']),
    pg_temp.rows3($sql$update authsec.otp_challenges set consumed_at = now()
  where id = $1::uuid and consumed_at is null and expires_at > now() returning id$sql$, 'system', array[:'otp1'])],
  array['[{"spent": false, "attempts": 1}]', '[{"spent": true, "attempts": 2}]', '[]', '[]']::jsonb[],
  'OTP_FAIL_SQL counts each wrong try and spends the challenge at the last; a spent one is never counted or used');

select is(
  array[
    pg_temp.rows3($sql$update authsec.otp_challenges set consumed_at = now()
  where id = $1::uuid and consumed_at is null and expires_at > now() returning id$sql$, 'system', array[:'otp2']),
    pg_temp.rows3($sql$update authsec.otp_challenges set consumed_at = now()
  where id = $1::uuid and consumed_at is null and expires_at > now() returning id$sql$, 'system', array[:'otp2']),
    pg_temp.rows3($sql$update authsec.otp_challenges set consumed_at = now()
  where id = $1::uuid and consumed_at is null and expires_at > now() returning id$sql$, 'system', array[:'otp_old'])],
  array[jsonb_build_array(jsonb_build_object('id', :'otp2')), '[]'::jsonb, '[]'::jsonb],
  'OTP_CONSUME_SQL uses a live code once, never an expired one');

select is(
  array[
    pg_temp.rows3($sql$insert into authsec.otp_challenges (id, phone_e164, user_id, link_id,
  purpose, code_hash, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text, $7::text,
    now() + make_interval(mins => $8::int))
  returning expires_at$sql$, 'system', array[:'otp4', :'phone', :'probe_user', :'link2',
      'reverify', :'hash_a', 'otp:key-0004', '5']),
    pg_temp.rows3($sql$insert into authsec.otp_challenges (id, phone_e164, user_id, link_id,
  purpose, code_hash, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text, $7::text,
    now() + make_interval(mins => $8::int))
  returning expires_at$sql$, 'system', array[:'otp5', :'phone', null, null,
      'vendor_staff_phone', :'hash_b', 'otp:key-0005', '5'])],
  array[jsonb_build_array(jsonb_build_object('expires_at', now() + interval '5 minutes')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '5 minutes'))],
  'two more open probe codes');

select is(
  array[
    pg_temp.rows3($sql$update authsec.otp_challenges set consumed_at = now()
  where phone_e164 = $1::text and purpose = $2::text and link_id is not distinct from $3::uuid
    and consumed_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'phone', 'reverify', :'link2']),
    pg_temp.rows3($sql$update authsec.otp_challenges set consumed_at = now()
  where phone_e164 = $1::text and purpose = $2::text and link_id is not distinct from $3::uuid
    and consumed_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'phone', 'vendor_staff_phone', null]),
    pg_temp.rows3($sql$update authsec.otp_challenges set consumed_at = now()
  where phone_e164 = $1::text and purpose = $2::text and link_id is not distinct from $3::uuid
    and consumed_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'phone', 'reverify', :'link2'])],
  array[jsonb_build_array(jsonb_build_object('id', :'otp4')),
        jsonb_build_array(jsonb_build_object('id', :'otp5')), '[]'::jsonb],
  'OTP_CANCEL_OPEN_SQL ends the open codes of that number, purpose and link (none for vendor codes)');

-- Freezes and lifts -----------------------------------------------------------------------------
select is(
  pg_temp.rows3($sql$insert into authsec.blocks (id, subject_type, subject_id, kind, cause)
  values ($1::uuid, 'user', $2::text, 'frozen', $3::text) returning id$sql$, 'system', array[:'block1', :'probe_user', 'not_me']),
  jsonb_build_array(jsonb_build_object('id', :'block1')),
  'FREEZE_INSERT_SQL sets the owner''s own freeze');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind) values (%L, 'user', %L, 'frozen') $q$,
      :'block2', :'probe_user')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until)
          values (%L, 'user', %L, 'inactive_reset', now() - interval '2 hours', now() - interval '1 hour') $q$,
      :'block_old', :'probe_user2')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, cause) values (%L, 'user', %L, 'locked', 'not_me') $q$,
      gen_random_uuid(), :'probe_user2')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, cause) values (%L, 'user', %L, 'frozen', 'staff') $q$,
      gen_random_uuid(), :'probe_user2')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, lift_key) values (%L, 'user', %L, 'frozen', 'lift:key-0009') $q$,
      gen_random_uuid(), :'probe_user2'))],
  array['ok:1', 'ok:1', '23514', '23514', '23514'],
  'a freeze of another cause and an ended block written; a cause only on a freeze and only a known one; a lift key only with a lifter');

select is(
  pg_temp.rows3($sql$select id, cause, set_at from authsec.blocks
  where subject_type = 'user' and subject_id = $1::text and kind = 'frozen'
    and lifted_at is null and (until is null or until > now())
  order by set_at, id for update$sql$, 'system', array[:'probe_user']),
  jsonb_build_array(jsonb_build_object('id', :'block1', 'cause', 'not_me', 'set_at', now()),
    jsonb_build_object('id', :'block2', 'cause', null, 'set_at', now())),
  'FREEZES_ACTIVE_SQL lists the user''s active freezes with their cause and when each was set');

select is(
  array[
    pg_temp.rows3($sql$update authsec.blocks set lifted_at = now()
  where subject_type = 'user' and subject_id = $1::text and kind = 'frozen' and cause = 'not_me'
    and lifted_at is null and (until is null or until > now())
  returning id$sql$, 'system', array[:'probe_user']),
    pg_temp.rows3($sql$select id, cause, set_at from authsec.blocks
  where subject_type = 'user' and subject_id = $1::text and kind = 'frozen'
    and lifted_at is null and (until is null or until > now())
  order by set_at, id for update$sql$, 'system', array[:'probe_user'])],
  array[jsonb_build_array(jsonb_build_object('id', :'block1')),
        jsonb_build_array(jsonb_build_object('id', :'block2', 'cause', null, 'set_at', now()))],
  'FREEZES_LIFT_OWN_SQL lifts only the owner''s own freeze');

-- SIM-change blocks for the owner's unfreeze: one ended but never lifted by staff (it counts when
-- it was still running at the freeze), one lifted by staff (never), one set before the last reset
-- (not since that reset).
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until)
          values (gen_random_uuid(), 'user', %L, 'sim_change', now() - interval '90 hours',
            now() - interval '18 hours') $q$, :'probe_user2')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until, lifted_at, lifted_by)
          values (gen_random_uuid(), 'user', %L, 'sim_change', now() - interval '80 hours',
            now() - interval '8 hours', now() - interval '70 hours', %L) $q$, :'probe_user2', :'probe_staff')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until)
          values (gen_random_uuid(), 'user', %L, 'sim_change', now() - interval '200 hours',
            now() - interval '128 hours') $q$, :'probe_user2'))],
  array['ok:1', 'ok:1', 'ok:1'], 'three probe SIM-change blocks written');

select is(
  array[
    pg_temp.rows3($sql$select count(*)::int as n from authsec.blocks
  where subject_type = 'user' and subject_id = $1::text and kind = 'sim_change'
    and lifted_by is null and ($2::timestamptz is null or set_at >= $2::timestamptz)
    and (until is null or until > $3::timestamptz)$sql$, 'system', array[:'probe_user2',
      (now() - interval '100 hours')::text, (now() - interval '20 hours')::text]),
    pg_temp.rows3($sql$select count(*)::int as n from authsec.blocks
  where subject_type = 'user' and subject_id = $1::text and kind = 'sim_change'
    and lifted_by is null and ($2::timestamptz is null or set_at >= $2::timestamptz)
    and (until is null or until > $3::timestamptz)$sql$, 'system', array[:'probe_user2', null,
      (now() - interval '20 hours')::text]),
    pg_temp.rows3($sql$select count(*)::int as n from authsec.blocks
  where subject_type = 'user' and subject_id = $1::text and kind = 'sim_change'
    and lifted_by is null and ($2::timestamptz is null or set_at >= $2::timestamptz)
    and (until is null or until > $3::timestamptz)$sql$, 'system', array[:'probe_user2',
      (now() - interval '100 hours')::text, (now() - interval '10 hours')::text]),
    pg_temp.rows3($sql$select count(*)::int as n from authsec.blocks
  where subject_type = 'user' and subject_id = $1::text and kind = 'sim_change'
    and lifted_by is null and ($2::timestamptz is null or set_at >= $2::timestamptz)
    and (until is null or until > $3::timestamptz)$sql$, 'system', array[:'probe_user', null, now()::text])],
  array['[{"n": 1}]', '[{"n": 1}]', '[{"n": 0}]', '[{"n": 0}]']::jsonb[],
  'SIM_UNLIFTED_SQL counts SIM-change blocks staff never lifted, since the last reset, still running at the freeze');

select is(
  (pg_temp.rows3($sql$select id, subject_type, subject_id, kind, set_at, until, lifted_at,
  lifted_by, cause, lift_key from authsec.blocks where id = $1::uuid for update$sql$, 'system', array[:'block2']) -> 0) - 'set_at',
  jsonb_build_object('id', :'block2', 'subject_type', 'user', 'subject_id', :'probe_user', 'kind', 'frozen',
    'until', null, 'lifted_at', null, 'lifted_by', null, 'cause', null, 'lift_key', null),
  'BLOCK_FOR_UPDATE_SQL reads and locks a block with its lift fields');

select is(
  array[
    pg_temp.rows3($sql$update authsec.blocks set lifted_at = now(), lifted_by = $2::uuid,
  reason = $3::text, lift_key = $4::text
  where id = $1::uuid and lifted_at is null and (until is null or until > now())
  returning id$sql$, 'system', array[:'block2', :'probe_staff', 'Checked by phone', 'lift:key-0001']),
    pg_temp.rows3($sql$update authsec.blocks set lifted_at = now(), lifted_by = $2::uuid,
  reason = $3::text, lift_key = $4::text
  where id = $1::uuid and lifted_at is null and (until is null or until > now())
  returning id$sql$, 'system', array[:'block2', :'probe_staff', 'Again', 'lift:key-0002']),
    pg_temp.rows3($sql$update authsec.blocks set lifted_at = now(), lifted_by = $2::uuid,
  reason = $3::text, lift_key = $4::text
  where id = $1::uuid and lifted_at is null and (until is null or until > now())
  returning id$sql$, 'system', array[:'block_old', :'probe_staff', 'Ended', 'lift:key-0003'])],
  array[jsonb_build_array(jsonb_build_object('id', :'block2')), '[]'::jsonb, '[]'::jsonb],
  'BLOCK_LIFT_SQL lifts an active block once, never an ended one');

select is(
  (select jsonb_build_object('by', lifted_by, 'reason', reason, 'key', lift_key, 'lifted', lifted_at is not null)
   from authsec.blocks where id = :'block2'),
  jsonb_build_object('by', :'probe_staff', 'reason', 'Checked by phone', 'key', 'lift:key-0001', 'lifted', true),
  'the lift records who, why and its key');

select is(
  array[
    pg_temp.rows3($sql$insert into authsec.security_events (id, subject_type, subject_id, kind, detail)
  values ($1::uuid, $2::text, $3::text, $4::text, $5::jsonb) returning id$sql$, 'system', array[:'event1', 'user', :'probe_user', 'frozen',
      jsonb_build_object('blockId', :'block1', 'by', 'owner')::text]),
    pg_temp.rows3($sql$insert into authsec.security_events (id, subject_type, subject_id, kind, detail)
  values ($1::uuid, $2::text, $3::text, $4::text, $5::jsonb) returning id$sql$, 'system', array[gen_random_uuid()::text, 'user', :'probe_user',
      'frozen', '["not an object"]']),
    pg_temp.rows3($sql$insert into authsec.security_events (id, subject_type, subject_id, kind, detail)
  values ($1::uuid, $2::text, $3::text, $4::text, $5::jsonb) returning id$sql$, 'system', array[gen_random_uuid()::text, 'user', :'probe_user',
      'deleted', '{}'])],
  array[jsonb_build_array(jsonb_build_object('id', :'event1')), to_jsonb('23514'::text), to_jsonb('23514'::text)],
  'SECURITY_EVENT_SQL records a freeze; only an object as detail and only the known kinds');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.security_events set kind = 'unfrozen' where id = %L $q$, :'event1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ delete from authsec.security_events where id = %L $q$, :'event1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ delete from authsec.otp_challenges where id = %L $q$, :'otp1'))],
  array['42501', '42501', '42501'],
  'svc_auth_app cannot change or delete a security event, nor delete a code');

-- The triggers: as the table's owner with every grant back, they still refuse.
select is(
  (select array_agg(t.tgname::text || ':' || (t.tgtype & 1)::text order by t.tgname)
   from pg_trigger t
   where t.tgrelid in ('authsec.otp_challenges'::regclass, 'authsec.security_events'::regclass)
     and not t.tgisinternal and t.tgenabled = 'O' and (t.tgtype & 2) = 2),
  array['otp_challenges_consumed_final:1', 'security_events_append_only:0'],
  'a BEFORE row trigger keeps a consumed code final; a BEFORE statement trigger keeps security_events append-only');

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.otp_challenges set attempts = 0 where id = %L $q$, :'otp1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.otp_challenges set attempts = 0 where id = %L $q$, :'otp5')),
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ delete from authsec.security_events where false $q$),
    pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
      $q$ truncate authsec.security_events $q$)],
  array['P0001', 'P0001', 'P0001', 'P0001'],
  'the runtime role cannot change a consumed code; even the owner role cannot change, delete (even no row) or truncate security_events');

-- RLS without the system context ----------------------------------------------------------------
select is(
  array[
    pg_temp.rows3($sql$select count(*)::int as n from authsec.otp_challenges
  where phone_e164 = $1::text and created_at > now() - make_interval(mins => $2::int)$sql$, 'user', array[:'phone', '60']),
    pg_temp.rows3($sql$insert into authsec.otp_challenges (id, phone_e164, user_id, link_id,
  purpose, code_hash, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text, $7::text,
    now() + make_interval(mins => $8::int))
  returning expires_at$sql$, 'user', array[:'otp_x', :'phone', null, null,
      'vendor_staff_phone', :'hash_a', 'otp:key-0010', '5']),
    pg_temp.rows3($sql$insert into authsec.security_events (id, subject_type, subject_id, kind, detail)
  values ($1::uuid, $2::text, $3::text, $4::text, $5::jsonb) returning id$sql$, '', array[gen_random_uuid()::text, 'user', :'probe_user',
      'frozen', '{}']),
    pg_temp.rows3($sql$select count(*)::int as n from authsec.secure_links
  where user_id = $1::uuid and purpose = any($2::text[]) and issued_by = $3::text
    and created_at > now() - make_interval(mins => $4::int)$sql$, '', array[:'probe_user', '{setup}', 'agent-orchestrator', '1440'])],
  array['[{"n": 0}]'::jsonb, to_jsonb('42501'::text), to_jsonb('42501'::text), '[{"n": 0}]'::jsonb],
  'without actor kind system svc_auth_app sees no code or link and adds nothing');

select * from finish();
rollback;
