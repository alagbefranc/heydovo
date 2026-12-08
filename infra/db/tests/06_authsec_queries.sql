-- The exact statements auth-security's data module sends (services/auth-security-service/src/db.ts),
-- run against the migrated schema as svc_auth_app with the context withSystemActor sets. A test in
-- the service (test/db.test.ts) checks that each statement below is, character for character, the
-- one in src/db.ts. Every row is added by this test (ids below) and rolled back with it, and every
-- assertion is filtered to those rows, so it can run on a database in use (--existing).
\ir helpers.psql
select plan(17);

\set probe_link 00000000-0000-7000-8000-00000000b001
\set probe_user 00000000-0000-7000-8000-00000000b002
\set probe_sim 00000000-0000-7000-8000-00000000b003
\set probe_frozen 00000000-0000-7000-8000-00000000b004
\set probe_cap 00000000-0000-7000-8000-00000000b005
\set probe_staff 00000000-0000-4000-8000-00000000b006
\set probe_vendor 00000000-0000-7000-8000-00000000b007
\set probe_vendor_staff 00000000-0000-7000-8000-00000000b008
\set probe_location 00000000-0000-7000-8000-00000000b009

-- Runs `p_sql` as svc_auth_app with actor kind `p_kind` (as withSystemActor does) and returns its
-- rows as a JSON array, or the SQLSTATE as a JSON string. Parameters are passed with EXECUTE ...
-- USING, so the statement's text is used as it is; one helper per parameter list.
create function pg_temp.auth_rows_text(p_sql text, p_kind text, a text) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute format('select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from (%s) q', p_sql)
      into out using a;
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

create function pg_temp.auth_rows_uuid(p_sql text, p_kind text, a uuid) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute format('select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from (%s) q', p_sql)
      into out using a;
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

create function pg_temp.auth_rows_blocks(p_sql text, p_kind text, a text, b text, n int)
returns jsonb language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute format('select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from (%s) q', p_sql)
      into out using a, b, n;
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

create function pg_temp.auth_rows_kinds(p_sql text, p_kind text, a text, b text, k text[], n int)
returns jsonb language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute format('select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from (%s) q', p_sql)
      into out using a, b, k, n;
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- Probe rows, written as the service writes them (system).
select pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
  $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, ref_type, ref_id,
        amount_cents, summary_hash, otp_required, expires_at)
      values (%L, repeat('f', 64), %L, 'pin_approve', 'order', %L, 4250, repeat('e', 64), true,
        now() + interval '10 minutes') $q$,
  :'probe_link', :'probe_user', :'probe_link'));
select pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
  $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until) values
      (%L, 'user', %L, 'sim_change', now() - interval '4 days', now() - interval '1 day'),
      (%L, 'user', %L, 'frozen', now() - interval '1 hour', null),
      (%L, 'user', %L, 'post_reset_cap', now() - interval '2 days', now() - interval '1 day') $q$,
  :'probe_sim', :'probe_user', :'probe_frozen', :'probe_user', :'probe_cap', :'probe_user'));
-- staff_roles is written by the staff-records workflow's role (svc_auth_owner, 0007), never the service.
select pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
  $q$ insert into authsec.staff_roles (auth_user_id, role, email)
      values (%L, 'finance', 'probe.queries@heydovo.test') $q$, :'probe_staff'));
select pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
  $q$ insert into authsec.vendor_staff_index (auth_user_id, vendor_id, staff_id, role, location_ids)
      values (%L, %L, %L, 'owner', array[%L]::uuid[]) $q$,
  :'probe_staff', :'probe_vendor', :'probe_vendor_staff', :'probe_location'));

-- LINK_SQL ------------------------------------------------------------------------------------------
select is(
  (select jsonb_build_object('n', jsonb_array_length(r), 'id', r -> 0 ->> 'id',
     'otp', r -> 0 -> 'otp_required', 'cents', r -> 0 -> 'amount_cents',
     'keys', (select jsonb_agg(k order by k collate "C") from jsonb_object_keys(r -> 0) k))
   from (select pg_temp.auth_rows_text($sql$select id, user_id, purpose, ref_type, ref_id, amount_cents, summary_hash, expires_at,
  used_at, otp_required, otp_verified_at from authsec.secure_links where token_hash = $1$sql$,
     'system', repeat('f', 64)) r) t),
  jsonb_build_object('n', 1, 'id', :'probe_link', 'otp', true, 'cents', 4250,
    'keys', '["amount_cents", "expires_at", "id", "otp_required", "otp_verified_at", "purpose", "ref_id", "ref_type", "summary_hash", "used_at", "user_id"]'::jsonb),
  'LINK_SQL finds the link by its token hash, with the columns src/db.ts reads');

select is(
  pg_temp.auth_rows_text($sql$select id, user_id, purpose, ref_type, ref_id, amount_cents, summary_hash, expires_at,
  used_at, otp_required, otp_verified_at from authsec.secure_links where token_hash = $1$sql$,
    null, repeat('f', 64)),
  '[]'::jsonb, 'LINK_SQL without the system context finds nothing');

select is(
  pg_temp.auth_rows_text($sql$select id, user_id, purpose, ref_type, ref_id, amount_cents, summary_hash, expires_at,
  used_at, otp_required, otp_verified_at from authsec.secure_links where token_hash = $1$sql$,
    'user', repeat('f', 64)),
  '[]'::jsonb, 'LINK_SQL as a user actor finds nothing');

-- BLOCKS_SQL ----------------------------------------------------------------------------------------
select is(
  (select jsonb_agg(row ->> 'id')
   from jsonb_array_elements(pg_temp.auth_rows_blocks($sql$select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks where subject_type = $1 and subject_id = $2
  order by set_at desc, id desc limit $3$sql$, 'system', 'user', :'probe_user', 50)) row),
  jsonb_build_array(:'probe_frozen', :'probe_cap', :'probe_sim'),
  'BLOCKS_SQL lists the subject''s blocks newest first');

select is(
  jsonb_array_length(pg_temp.auth_rows_blocks($sql$select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks where subject_type = $1 and subject_id = $2
  order by set_at desc, id desc limit $3$sql$, 'system', 'user', :'probe_user', 2)),
  2, 'BLOCKS_SQL keeps to its limit');

select is(
  pg_temp.auth_rows_blocks($sql$select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks where subject_type = $1 and subject_id = $2
  order by set_at desc, id desc limit $3$sql$, 'staff', 'user', :'probe_user', 50),
  '[]'::jsonb, 'BLOCKS_SQL as a staff actor finds nothing');

-- BLOCKS_OF_KINDS_SQL -------------------------------------------------------------------------------
select is(
  (select jsonb_agg(row ->> 'id')
   from jsonb_array_elements(pg_temp.auth_rows_kinds($sql$select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks where subject_type = $1 and subject_id = $2 and kind = any($3::text[])
  order by set_at desc, id desc limit $4$sql$, 'system', 'user', :'probe_user',
     array['inactive_reset', 'post_reset_cap', 'sim_change'], 50)) row),
  jsonb_build_array(:'probe_cap', :'probe_sim'),
  'BLOCKS_OF_KINDS_SQL lists only the asked-for kinds, newest first (the frozen block is left out)');

-- STAFF_SQL -----------------------------------------------------------------------------------------
select is(
  pg_temp.auth_rows_uuid($sql$select auth_user_id, role, email from authsec.staff_roles where auth_user_id = $1$sql$,
    'system', :'probe_staff'),
  jsonb_build_array(jsonb_build_object('auth_user_id', :'probe_staff', 'role', 'finance',
    'email', 'probe.queries@heydovo.test')),
  'STAFF_SQL reads the role and the invite''s email');

select is(
  pg_temp.auth_rows_uuid($sql$select auth_user_id, role, email from authsec.staff_roles where auth_user_id = $1$sql$,
    null, :'probe_staff'),
  '[]'::jsonb, 'STAFF_SQL without context finds nothing');

-- VENDOR_STAFF_SQL ------------------------------------------------------------------------------------
select is(
  pg_temp.auth_rows_uuid($sql$select auth_user_id, vendor_id, staff_id, role,
  array_to_json(location_ids) as location_ids
  from authsec.vendor_staff_index where auth_user_id = $1 order by vendor_id$sql$,
    'system', :'probe_staff'),
  jsonb_build_array(jsonb_build_object('auth_user_id', :'probe_staff', 'vendor_id', :'probe_vendor',
    'staff_id', :'probe_vendor_staff', 'role', 'owner',
    'location_ids', jsonb_build_array(:'probe_location'))),
  'VENDOR_STAFF_SQL reads the membership, the locations as a JSON array');

select is(
  pg_temp.auth_rows_uuid($sql$select auth_user_id, vendor_id, staff_id, role,
  array_to_json(location_ids) as location_ids
  from authsec.vendor_staff_index where auth_user_id = $1 order by vendor_id$sql$,
    'vendor', :'probe_staff'),
  '[]'::jsonb, 'VENDOR_STAFF_SQL as a vendor actor finds nothing');

-- CONSUMPTION_SQL and CONSUMPTION_INSERT_SQL (0042; D-172 items 6 to 8) ------------------------------
-- consumeSecureLinks keeps its key with a plain insert; a second insert of the key is 23505 on
-- `link_consumptions_key`, the constraint src/db.ts `isConsumptionKeyTaken` names.
create function pg_temp.auth_exec6(p_sql text, p_kind text, p text[]) returns text
language plpgsql as $$
declare
  out text;
  v_constraint text;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute p_sql using p[1], p[2], p[3], p[4], p[5], p[6];
    out := 'ok';
  exception when others then
    get stacked diagnostics v_constraint = constraint_name;
    out := sqlstate || coalesce(':' || nullif(v_constraint, ''), '');
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

create function pg_temp.auth_rows6(p_sql text, p_kind text, a text, b text) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute format('select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from (%s) q', p_sql)
      into out using a, b;
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

select is(
  pg_temp.auth_exec6($sql$insert into authsec.link_consumptions
    (user_id, idempotency_key, purpose, ref_type, ref_id, consumed)
  values ($1::uuid, $2::text, $3::text, $4::text, $5::uuid, $6::integer)$sql$, 'system',
    array[:'probe_user', 'consume:probe:1', 'final_price', 'booking', :'probe_link', '1']),
  'ok', 'CONSUMPTION_INSERT_SQL keeps a consume''s key and answer as system');

select is(
  pg_temp.auth_rows6($sql$select ref_id, consumed from authsec.link_consumptions
  where user_id = $1::uuid and idempotency_key = $2::text$sql$, 'system',
    :'probe_user', 'consume:probe:1'),
  jsonb_build_array(jsonb_build_object('ref_id', :'probe_link', 'consumed', 1)),
  'CONSUMPTION_SQL reads the kept answer by user and key');

select is(
  pg_temp.auth_exec6($sql$insert into authsec.link_consumptions
    (user_id, idempotency_key, purpose, ref_type, ref_id, consumed)
  values ($1::uuid, $2::text, $3::text, $4::text, $5::uuid, $6::integer)$sql$, 'system',
    array[:'probe_user', 'consume:probe:1', 'final_price', 'booking', :'probe_location', '0']),
  '23505:link_consumptions_key',
  'CONSUMPTION_INSERT_SQL with a taken key is 23505 on link_consumptions_key (a racing call rolls back)');

select is(
  pg_temp.auth_rows6($sql$select ref_id, consumed from authsec.link_consumptions
  where user_id = $1::uuid and idempotency_key = $2::text$sql$, null,
    :'probe_user', 'consume:probe:1'),
  '[]'::jsonb, 'CONSUMPTION_SQL without the system context finds nothing');

select is(
  pg_temp.auth_exec6($sql$insert into authsec.link_consumptions
    (user_id, idempotency_key, purpose, ref_type, ref_id, consumed)
  values ($1::uuid, $2::text, $3::text, $4::text, $5::uuid, $6::integer)$sql$, 'user',
    array[:'probe_user', 'consume:probe:2', 'final_price', 'booking', :'probe_link', '0']),
  '42501', 'CONSUMPTION_INSERT_SQL as a user actor is refused');

-- Another service's runtime role cannot run them at all.
select is(
  pg_temp.as_actor('svc_vendor_app', '{"actor_kind": "system"}',
    'select auth_user_id from authsec.vendor_staff_index'),
  '42501', 'another service''s role is refused the schema');

select * from finish();
rollback;
