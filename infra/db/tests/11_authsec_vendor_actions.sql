-- auth-security slice 5 (0011): vendor action links, action records, command signals and the
-- step-up hour (docs/ALGORITHMS.md §8, §14, §17, §18; D-074, D-081 A1, A2, C7, C10, C11, D-082
-- 3.9). Shape, RLS (authsec.* is system only, docs/RLS_POLICIES.md), the constraints, the runtime
-- role's narrow rights and the trigger, the `coded_lock` kind gone from `blocks`, and the exact
-- statements src/db.ts sends for slice 5 (run verbatim as svc_auth_app with the context
-- withSystemActor sets; test/db.test.ts checks each text is the one in src/db.ts). Every row is
-- added by this test (probe ids and probe phones below) and rolled back with it, and every
-- assertion on rows is filtered to them, so it can run on a database in use (--existing). The
-- whole file is one transaction, so now() is the same everywhere in it: older rows are written
-- with explicit times. Since 0012 (D-090) a link also carries its page's display text (the order's
-- short ref, the store name, the language) and the statements here pass it; infra/db/tests/12
-- asserts what 0012 adds.
\ir helpers.psql
select plan(54);

\set v_vendor 00000000-0000-4000-8000-00000000e001
\set v_location 00000000-0000-4000-8000-00000000e002
\set v_location2 00000000-0000-4000-8000-00000000e003
\set v_staff 00000000-0000-4000-8000-00000000e004
\set v_auth 00000000-0000-4000-8000-00000000e005
\set v_order 00000000-0000-4000-8000-00000000e006
\set v_order2 00000000-0000-4000-8000-00000000e007
\set v_staff2 00000000-0000-4000-8000-00000000e008
\set vl1 00000000-0000-7000-8000-00000000e010
\set vl2 00000000-0000-7000-8000-00000000e011
\set vl3 00000000-0000-7000-8000-00000000e012
\set vl4 00000000-0000-7000-8000-00000000e013
\set vl5 00000000-0000-7000-8000-00000000e014
\set vl_x 00000000-0000-7000-8000-00000000e015
\set vl_old 00000000-0000-7000-8000-00000000e016
\set ar1 00000000-0000-7000-8000-00000000e020
\set ar2 00000000-0000-7000-8000-00000000e021
\set ar3 00000000-0000-7000-8000-00000000e022
\set ar4 00000000-0000-7000-8000-00000000e023
\set ar_x 00000000-0000-7000-8000-00000000e024
\set ar5 00000000-0000-7000-8000-00000000e025
\set s1 00000000-0000-7000-8000-00000000e030
\set s2 00000000-0000-7000-8000-00000000e031
\set s3 00000000-0000-7000-8000-00000000e032
\set s4 00000000-0000-7000-8000-00000000e033
\set s5 00000000-0000-7000-8000-00000000e034
\set s6 00000000-0000-7000-8000-00000000e035
\set s7 00000000-0000-7000-8000-00000000e036
\set s_x 00000000-0000-7000-8000-00000000e037
\set s8 00000000-0000-7000-8000-00000000e038
\set s9 00000000-0000-7000-8000-00000000e039
\set s10 00000000-0000-7000-8000-00000000e03a
\set so1 00000000-0000-7000-8000-00000000e03b
\set so2 00000000-0000-7000-8000-00000000e03c
\set so3 00000000-0000-7000-8000-00000000e03d
\set s_young 00000000-0000-7000-8000-00000000e03e
\set su1 00000000-0000-7000-8000-00000000e040
\set p1 '+19995550101'
\set p2 '+19995550102'
\set p3 '+19995550103'
\set p4 '+19995550104'
\set p5 '+19995550105'
\set h1 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1'
\set h1b 'b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1'
\set h2 'a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2'
\set h3 'a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3'
\set h4 'a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4a4'
\set h5 'a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5'
\set r1 'c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1'
\set r1b 'd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1'
\set r2 'c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2'
\set r3 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3'
\set r4 'c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4'
\set r5 'c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5c5'

-- Runs `p_sql` as svc_auth_app with actor kind `p_kind` (as withSystemActor does) and returns its
-- rows as a JSON array, or the SQLSTATE as a JSON string (10's helper, with room for 14 values).
create function pg_temp.rows5(p_sql text, p_kind text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], p[9], p[10], p[11], p[12], p[13], p[14];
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
  (select count(*)::int from pg_class c
   where c.oid in (to_regclass('authsec.vendor_action_links'), to_regclass('authsec.action_records'),
                   to_regclass('authsec.command_signals'))
     and pg_get_userbyid(c.relowner) = 'svc_auth_owner' and c.relrowsecurity and c.relforcerowsecurity),
  3, 'vendor_action_links, action_records and command_signals exist in authsec, owned by svc_auth_owner, RLS enabled and forced');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = 'authsec.vendor_action_links'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('id', 'uuid', true), ('token_hash', 'text', true), ('action', 'text', true),
            ('staff_id', 'uuid', true), ('vendor_id', 'uuid', true), ('location_id', 'uuid', true),
            ('phone_e164', 'text', true), ('order_id', 'uuid', false), ('issued_by', 'text', true),
            ('idempotency_key', 'text', true), ('created_at', 'timestamp with time zone', true),
            ('expires_at', 'timestamp with time zone', true),
            ('used_at', 'timestamp with time zone', false),
            ('voided_at', 'timestamp with time zone', false), ('order_ref', 'text', false),
            ('store_name', 'text', true), ('locale', 'text', true) $$,
  'vendor_action_links: the token''s hash (never the token), the staff member, phone, vendor, location, order and action, the issuer and key, life, use and voiding, and the page''s display text (0012, D-090)');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = 'authsec.action_records'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('id', 'uuid', true), ('button_token_hash', 'text', true), ('phone_e164', 'text', true),
            ('staff_id', 'uuid', true), ('actions', 'text[]', true), ('ref_type', 'text', false), ('ref_id', 'uuid', false),
            ('issued_by', 'text', true), ('idempotency_key', 'text', true),
            ('created_at', 'timestamp with time zone', true),
            ('expires_at', 'timestamp with time zone', true),
            ('used_at', 'timestamp with time zone', false),
            ('voided_at', 'timestamp with time zone', false) $$,
  'action_records: the button token''s hash, never a code (D-081 A2), the phone, the staff member, the actions it answers and its ref');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = 'authsec.command_signals'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('id', 'uuid', true), ('phone_e164', 'text', true), ('kind', 'text', true),
            ('idempotency_key', 'text', true), ('at', 'timestamp with time zone', true) $$,
  'command_signals: the number, the kind and the caller''s key; no code or wrong-code count (D-081 C7)');

-- Indexes, read by position (indkey is an int2vector, subscripts from 0).
create function pg_temp.indexes_of(p_table regclass) returns text[]
language sql as $$
  select array_agg(x order by x) from (
    select a0.attname::text || coalesce('+' || a1.attname::text, '') || coalesce('+' || a2.attname::text, '')
      || ':' || i.indisunique::text as x
    from pg_index i
    join pg_attribute a0 on a0.attrelid = i.indrelid and a0.attnum = i.indkey[0]
    left join pg_attribute a1 on a1.attrelid = i.indrelid and i.indnatts >= 2 and a1.attnum = i.indkey[1]
    left join pg_attribute a2 on a2.attrelid = i.indrelid and i.indnatts >= 3 and a2.attnum = i.indkey[2]
    where i.indrelid = p_table and not i.indisprimary) q
$$;

select is(
  pg_temp.indexes_of('authsec.vendor_action_links'),
  array['issued_by+idempotency_key:true', 'order_id:false', 'phone_e164+created_at:false',
        'token_hash:true', 'vendor_id+staff_id:false'],
  'vendor_action_links: the token hash unique, one link per issuer and key, indexed by phone, order and staff member for the voiding');

select is(
  pg_temp.indexes_of('authsec.action_records'),
  array['button_token_hash:true', 'issued_by+idempotency_key:true', 'phone_e164+created_at:false',
        'ref_type+ref_id:false', 'staff_id:false'],
  'action_records: the token hash unique, one record per issuer and key, indexed by phone, ref and staff member for the voiding');

select is(
  pg_temp.indexes_of('authsec.command_signals'),
  array['phone_e164+idempotency_key:true', 'phone_e164+kind+at:false'],
  'command_signals: one signal per number and key, indexed for the thresholds');

select is(
  (select array_agg(c.relname::text || ':' || a0.attname::text order by c.relname)
   from pg_index i join pg_class c on c.oid = i.indrelid
   join pg_attribute a0 on a0.attrelid = i.indrelid and a0.attnum = i.indkey[0]
   where i.indisprimary and i.indnatts = 1
     and i.indrelid in ('authsec.vendor_action_links'::regclass, 'authsec.action_records'::regclass,
                        'authsec.command_signals'::regclass)),
  array['action_records:id', 'command_signals:id', 'vendor_action_links:id'],
  'each primary key is id alone');

-- Policies, privileges and the trigger -------------------------------------------------------------
select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec'
     and p.tablename in ('vendor_action_links', 'action_records')
     and p.cmd = 'ALL' and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
     and p.qual like '%actor_kind()%''system''%' and p.with_check like '%actor_kind()%''system''%'),
  2, 'one policy on the links and on the records, svc_auth_app as system');

select is(
  (select array_agg(p.cmd::text order by p.cmd)
   from pg_policies p
   where p.schemaname = 'authsec' and p.tablename = 'command_signals'
     and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
     and case p.cmd
           when 'SELECT' then p.qual like '%actor_kind()%''system''%' and p.with_check is null
           when 'INSERT' then p.qual is null and p.with_check like '%actor_kind()%''system''%'
           when 'DELETE' then p.qual like '%actor_kind()%''system''%'
                          and p.qual like '%at < (now() - ''01:00:00''::interval)%'
                          and p.with_check is null
         end),
  array['DELETE', 'INSERT', 'SELECT'],
  'command_signals: read and add as system; delete only rows older than the longest window (60 minutes), for retention');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec'
     and p.tablename in ('vendor_action_links', 'action_records', 'command_signals')),
  5, 'no other policy on the new tables');

select is(
  array(select t || ':' || p
        from unnest(array['vendor_action_links', 'action_records', 'command_signals']) t,
             unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p
        where has_table_privilege('svc_auth_app', 'authsec.' || t, p) order by 1),
  array['action_records:insert', 'action_records:select', 'command_signals:delete',
        'command_signals:insert', 'command_signals:select', 'vendor_action_links:insert',
        'vendor_action_links:select'],
  'svc_auth_app reads and adds rows, deletes only signals (as the policy allows), and has no table-wide update');

select is(
  array(select attrelid::regclass::text || '.' || attname::text from pg_attribute
        where attrelid in ('authsec.vendor_action_links'::regclass, 'authsec.action_records'::regclass,
                           'authsec.command_signals'::regclass)
          and attnum > 0 and not attisdropped
          and has_column_privilege('svc_auth_app', attrelid, attname, 'update')
        order by 1),
  array['authsec.action_records.button_token_hash', 'authsec.action_records.used_at',
        'authsec.action_records.voided_at', 'authsec.vendor_action_links.token_hash',
        'authsec.vendor_action_links.used_at', 'authsec.vendor_action_links.voided_at'],
  'svc_auth_app updates only the token hash (a retry''s re-key), the use and the voiding; never a signal');

select is(
  (select array_agg(t.tgname::text || ':' || (t.tgtype & 1)::text || ':' || (t.tgtype & 16)::text
                    order by t.tgname)
   from pg_trigger t
   where t.tgrelid in ('authsec.vendor_action_links'::regclass, 'authsec.action_records'::regclass)
     and not t.tgisinternal and t.tgenabled = 'O' and (t.tgtype & 2) = 2),
  array['action_records_used_final:1:16', 'vendor_action_links_used_final:1:16'],
  'a BEFORE row trigger on UPDATE keeps a used or voided link or record final');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "vendor"}',
      'select 1 from authsec.vendor_action_links'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}',
      'select 1 from authsec.action_records'),
    pg_temp.as_actor('svc_auth_app', '{}', 'select 1 from authsec.command_signals'),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "vendor"}', format(
      $q$ insert into authsec.command_signals (id, phone_e164, kind, idempotency_key)
          values (%L, %L, 'plain_decline', 'signal:key-9999') $q$, :'s_x', :'p1'))],
  array['ok:0', 'ok:0', 'ok:0', '42501'],
  'without actor kind system the runtime role sees and writes nothing');

-- D-081 C7: the coded-command lock's block kind is gone ---------------------------------------------
select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind)
          values (gen_random_uuid(), 'user', %L, 'coded_lock') $q$, :'v_auth')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, until)
          values (gen_random_uuid(), 'staff_phone', %L, 'step_up', now() + interval '1 hour') $q$,
      :'p1'))],
  array['23514', 'ok:1'],
  'blocks: `coded_lock` is refused (D-081 C7); a step-up hour on a staff phone still goes in');

-- Probe staff row (as slice 1's tests write it) --------------------------------------------------
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.vendor_staff_index (auth_user_id, vendor_id, staff_id, role, location_ids)
        values (%L, %L, %L, 'manager', array[%L]::uuid[]) $q$,
    :'v_auth', :'v_vendor', :'v_staff', :'v_location')),
  'ok:1', 'a probe staff member at a probe vendor and location');

-- VENDOR_STAFF_ONE_SQL
select is(
  array[
    pg_temp.rows5($sql$select auth_user_id, vendor_id, staff_id, role, location_ids
  from authsec.vendor_staff_index where vendor_id = $1::uuid and staff_id = $2::uuid$sql$, 'system', array[:'v_vendor', :'v_staff']),
    pg_temp.rows5($sql$select auth_user_id, vendor_id, staff_id, role, location_ids
  from authsec.vendor_staff_index where vendor_id = $1::uuid and staff_id = $2::uuid$sql$, 'system', array[:'v_vendor', :'v_auth'])],
  array[jsonb_build_array(jsonb_build_object('auth_user_id', :'v_auth', 'vendor_id', :'v_vendor',
          'staff_id', :'v_staff', 'role', 'manager', 'location_ids', jsonb_build_array(:'v_location'))),
        '[]'::jsonb],
  'VENDOR_STAFF_ONE_SQL reads one staff member at one vendor, by the staff id');

-- VENDOR_LINK_INSERT_SQL ------------------------------------------------------------------------
select is(
  array[
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl1', :'h1', 'ready', :'v_staff', :'v_vendor',
      :'v_location', :'p1', :'v_order', 'D4821', 'Main St', 'en', 'order-booking-service', 'vendor:key-0001', '720']),
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl2', :'h2', 'pause', :'v_staff', :'v_vendor',
      :'v_location', :'p1', null, null, 'Main St', 'en', 'vendor-service', 'vendor:key-0002', '10'])],
  array[jsonb_build_array(jsonb_build_object('expires_at', now() + interval '12 hours')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '10 minutes'))],
  'VENDOR_LINK_INSERT_SQL adds a ready link (12 hours at most) and a pause link (10 minutes)');

select is(
  array[
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl_x', repeat('e', 64), 'ready', :'v_staff', :'v_vendor',
      :'v_location', :'p1', :'v_order', 'D4821', 'Main St', 'en', 'order-booking-service', 'vendor:key-0001', '720']),
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl_x', repeat('e', 64), 'ready', :'v_staff', :'v_vendor',
      :'v_location', :'p1', null, null, 'Main St', 'en', 'order-booking-service', 'vendor:key-0099', '720']),
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl_x', repeat('e', 64), 'pause', :'v_staff', :'v_vendor',
      :'v_location', :'p1', null, null, 'Main St', 'en', 'vendor-service', 'vendor:key-0099', '11']),
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl_x', repeat('e', 64), 'ready', :'v_staff', :'v_vendor',
      :'v_location', :'p1', :'v_order', 'D4821', 'Main St', 'en', 'vendor-service', 'vendor:key-0099', '720']),
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl_x', repeat('e', 64), 'ready', :'v_staff', :'v_vendor',
      :'v_location', :'p1', :'v_order', 'D4821', 'Main St', 'en', 'order-booking-service', 'vendor:key-0099', '721']),
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl_x', repeat('e', 64), 'ready', :'v_staff', :'v_vendor',
      :'v_location', '4165550101', :'v_order', 'D4821', 'Main St', 'en', 'order-booking-service', 'vendor:key-0099', '720']),
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl_x', repeat('e', 64), 'accept', :'v_staff', :'v_vendor',
      :'v_location', :'p1', :'v_order', 'D4821', 'Main St', 'en', 'order-booking-service', 'vendor:key-0099', '720'])],
  array['[]'::jsonb, to_jsonb('23514'::text), to_jsonb('23514'::text), to_jsonb('23514'::text),
        to_jsonb('23514'::text), to_jsonb('23514'::text), to_jsonb('23514'::text)],
  'VENDOR_LINK_INSERT_SQL: a second link under an issuer''s key adds nothing; refused: a ready link without an order, a pause over 10 minutes, a ready link from vendor-service, a ready link over 12 hours, a number that is not E.164, another action');

-- VENDOR_LINK_BY_KEY_SQL, VENDOR_LINK_FIND_SQL, VENDOR_LINK_FOR_UPDATE_SQL
select is(
  array[
    (pg_temp.rows5($sql$select id, action, staff_id, vendor_id, location_id, phone_e164, order_id,
  order_ref, store_name, locale, issued_by, created_at, expires_at, used_at, voided_at from authsec.vendor_action_links
  where issued_by = $1::text and idempotency_key = $2::text$sql$, 'system', array['order-booking-service', 'vendor:key-0001']) -> 0)
      - 'created_at' - 'expires_at',
    pg_temp.rows5($sql$select id, action, staff_id, vendor_id, location_id, phone_e164, order_id,
  order_ref, store_name, locale, issued_by, created_at, expires_at, used_at, voided_at from authsec.vendor_action_links
  where issued_by = $1::text and idempotency_key = $2::text$sql$, 'system', array['vendor-service', 'vendor:key-0001']) -> 0],
  array[jsonb_build_object('id', :'vl1', 'action', 'ready', 'staff_id', :'v_staff', 'vendor_id', :'v_vendor',
          'location_id', :'v_location', 'phone_e164', :'p1', 'order_id', :'v_order',
          'order_ref', 'D4821', 'store_name', 'Main St', 'locale', 'en',
          'issued_by', 'order-booking-service', 'used_at', null, 'voided_at', null),
        null],
  'VENDOR_LINK_BY_KEY_SQL finds a link by its issuer''s key, never another issuer''s');

select is(
  array[
    pg_temp.rows5($sql$select id, action, staff_id, vendor_id, location_id, phone_e164, order_id,
  order_ref, store_name, locale, issued_by, created_at, expires_at, used_at, voided_at from authsec.vendor_action_links
  where token_hash = $1::text$sql$, 'system', array[:'h2']) -> 0 ->> 'id',
    pg_temp.rows5($sql$select id, action, staff_id, vendor_id, location_id, phone_e164, order_id,
  order_ref, store_name, locale, issued_by, created_at, expires_at, used_at, voided_at from authsec.vendor_action_links
  where token_hash = $1::text for update$sql$, 'system', array[:'h2']) -> 0 ->> 'id',
    pg_temp.rows5($sql$select id, action, staff_id, vendor_id, location_id, phone_e164, order_id,
  order_ref, store_name, locale, issued_by, created_at, expires_at, used_at, voided_at from authsec.vendor_action_links
  where token_hash = $1::text$sql$, 'system', array[repeat('f', 64)]) -> 0 ->> 'id'],
  array[:'vl2', :'vl2', null],
  'VENDOR_LINK_FIND_SQL and VENDOR_LINK_FOR_UPDATE_SQL find a link by its token''s hash only');

-- VENDOR_LINK_REKEY_SQL
select is(
  array[
    pg_temp.rows5($sql$update authsec.vendor_action_links set token_hash = $2::text
  where id = $1::uuid and used_at is null and expires_at > now()
  returning expires_at$sql$, 'system', array[:'vl1', :'h1b']),
    pg_temp.rows5($sql$select id, action, staff_id, vendor_id, location_id, phone_e164, order_id,
  order_ref, store_name, locale, issued_by, created_at, expires_at, used_at, voided_at from authsec.vendor_action_links
  where token_hash = $1::text$sql$, 'system', array[:'h1']),
    pg_temp.rows5($sql$select id, action, staff_id, vendor_id, location_id, phone_e164, order_id,
  order_ref, store_name, locale, issued_by, created_at, expires_at, used_at, voided_at from authsec.vendor_action_links
  where token_hash = $1::text$sql$, 'system', array[:'h1b']) -> 0 -> 'id'],
  array[jsonb_build_array(jsonb_build_object('expires_at', now() + interval '12 hours')),
        '[]'::jsonb, to_jsonb(:'vl1'::text)],
  'VENDOR_LINK_REKEY_SQL gives an open link a new token: the old one finds nothing');

-- VENDOR_LINK_USE_SQL
select is(
  array[
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now()
  where id = $1::uuid and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'vl2']),
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now()
  where id = $1::uuid and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'vl2']),
    pg_temp.rows5($sql$update authsec.vendor_action_links set token_hash = $2::text
  where id = $1::uuid and used_at is null and expires_at > now()
  returning expires_at$sql$, 'system', array[:'vl2', repeat('9', 64)])],
  array[jsonb_build_array(jsonb_build_object('id', :'vl2')), '[]'::jsonb, '[]'::jsonb],
  'VENDOR_LINK_USE_SQL uses a link once; a used link is never used or re-keyed again');

-- VENDOR_LINKS_VOID_FOR_SQL
select is(
  array[
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'p1', 'ready', :'v_order2', :'v_location']),
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'p2', 'ready', :'v_order', :'v_location']),
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'p1', 'ready', :'v_order', :'v_location']),
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'p1', 'ready', :'v_order', :'v_location'])],
  array['[]'::jsonb, '[]'::jsonb, jsonb_build_array(jsonb_build_object('id', :'vl1')), '[]'::jsonb],
  'VENDOR_LINKS_VOID_FOR_SQL voids the phone''s open link for that action and order, never another order''s or another phone''s');

select is(
  array[
    (select (used_at is not null and voided_at is not null)::text from authsec.vendor_action_links where id = :'vl1'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.vendor_action_links set used_at = now() where id = %L $q$, :'vl1'))],
  array['true', 'P0001'],
  'a voided link carries its use and its voiding, and stays final');

-- VENDOR_LINKS_RECENT_SQL (the hourly cap): a closed link from two hours ago, first.
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.vendor_action_links (id, token_hash, action, staff_id, vendor_id,
          location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
          idempotency_key, created_at, expires_at)
        values (%L, repeat('6', 64), 'ready', %L, %L, %L, %L, %L, 'D4821', 'Main St', 'en',
          'order-booking-service',
          'vendor:key-0007', now() - interval '2 hours', now() - interval '1 hour') $q$,
    :'vl_old', :'v_staff', :'v_vendor', :'v_location', :'p1', :'v_order')),
  'ok:1', 'a probe link from two hours ago');

select is(
  array[
    pg_temp.rows5($sql$select count(*)::int as n from authsec.vendor_action_links
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and created_at > now() - make_interval(mins => $5::int)$sql$, 'system', array[:'p1', 'ready', :'v_order', :'v_location', '60']),
    pg_temp.rows5($sql$select count(*)::int as n from authsec.vendor_action_links
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and created_at > now() - make_interval(mins => $5::int)$sql$, 'system', array[:'p1', 'ready', :'v_order', :'v_location', '180']),
    pg_temp.rows5($sql$select count(*)::int as n from authsec.vendor_action_links
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and created_at > now() - make_interval(mins => $5::int)$sql$, 'system', array[:'p1', 'pause', null, :'v_location', '60']),
    pg_temp.rows5($sql$select count(*)::int as n from authsec.vendor_action_links
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and created_at > now() - make_interval(mins => $5::int)$sql$, 'system', array[:'p1', 'pause', null, :'v_location2', '60']),
    pg_temp.rows5($sql$select count(*)::int as n from authsec.vendor_action_links
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and created_at > now() - make_interval(mins => $5::int)$sql$, 'system', array[:'p1', 'ready', :'v_order2', :'v_location', '60']),
    pg_temp.rows5($sql$select count(*)::int as n from authsec.vendor_action_links
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and created_at > now() - make_interval(mins => $5::int)$sql$, 'system', array[:'p2', 'ready', :'v_order', :'v_location', '60'])],
  array['[{"n": 1}]'::jsonb, '[{"n": 2}]'::jsonb, '[{"n": 1}]'::jsonb, '[{"n": 0}]'::jsonb,
        '[{"n": 0}]'::jsonb, '[{"n": 0}]'::jsonb],
  'VENDOR_LINKS_RECENT_SQL counts the phone''s links for one action and target (the order, or the location of a pause) within the window, used or voided; never another target''s or phone''s');

-- More probe links for the voiding statements: another order, another phone, a third phone.
select is(
  array[
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl3', :'h3', 'ready', :'v_staff', :'v_vendor',
      :'v_location', :'p1', :'v_order2', 'D4821', 'Main St', 'en', 'order-booking-service', 'vendor:key-0003', '720']) -> 0 ? 'expires_at',
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl4', :'h4', 'ready', :'v_staff', :'v_vendor',
      :'v_location', :'p2', :'v_order', 'D4821', 'Main St', 'en', 'order-booking-service', 'vendor:key-0004', '720']) -> 0 ? 'expires_at',
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl5', :'h5', 'pause', :'v_staff', :'v_vendor',
      :'v_location2', :'p3', null, null, 'Main St', 'en', 'vendor-service', 'vendor:key-0005', '10']) -> 0 ? 'expires_at'],
  array[true, true, true], 'three more probe links');

-- REF_LINKS_VOID_SQL
select is(
  array[
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where $1::text = 'order' and order_id = $2::uuid and created_at <= $3::timestamptz
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array['order', :'v_order2', (now() - interval '1 minute')::text]),
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where $1::text = 'order' and order_id = $2::uuid and created_at <= $3::timestamptz
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array['booking', :'v_order2', now()::text]),
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where $1::text = 'order' and order_id = $2::uuid and created_at <= $3::timestamptz
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array['order', :'v_order2', now()::text])],
  array['[]'::jsonb, '[]'::jsonb, jsonb_build_array(jsonb_build_object('id', :'vl3'))],
  'REF_LINKS_VOID_SQL voids an order''s open links issued at or before the event, and only for an order');

-- STAFF_LINKS_VOID_SQL
select is(
  array[
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where vendor_id = $1::uuid and staff_id = $2::uuid and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'v_vendor', :'v_auth']),
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where vendor_id = $1::uuid and staff_id = $2::uuid and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'v_order', :'v_staff']),
    (select jsonb_agg(e ->> 'id' order by e ->> 'id')
     from jsonb_array_elements(pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where vendor_id = $1::uuid and staff_id = $2::uuid and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'v_vendor', :'v_staff'])) e)],
  array['[]'::jsonb, '[]'::jsonb, jsonb_build_array(:'vl4', :'vl5')],
  'STAFF_LINKS_VOID_SQL voids every open link of that staff member at that vendor');

-- PHONE_LINKS_VOID_SQL (a fresh link first, so there is one to void)
select is(
  array[
    pg_temp.rows5($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'vl_x', repeat('e', 64), 'ready', :'v_staff', :'v_vendor',
      :'v_location', :'p3', :'v_order', 'D4821', 'Main St', 'en', 'order-booking-service', 'vendor:key-0006', '720']) -> 0 ? 'expires_at',
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where phone_e164 = $1::text and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'p3']) = jsonb_build_array(jsonb_build_object('id', :'vl_x')),
    pg_temp.rows5($sql$update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where phone_e164 = $1::text and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'p3']) = '[]'::jsonb],
  array[true, true, true],
  'PHONE_LINKS_VOID_SQL voids every open link texted to that number (a step-up hour starting)');

-- ACTION_RECORD_INSERT_SQL ----------------------------------------------------------------------
select is(
  array[
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar1', :'r1', :'p1', :'v_staff', '{accept,decline}',
      'order', :'v_order', 'agent-orchestrator', 'record:key-0001', '720']),
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar2', :'r2', :'p2', :'v_staff', '{pause}',
      'location', :'v_location', 'notification-service', 'record:key-0002', '720'])],
  array[jsonb_build_array(jsonb_build_object('expires_at', now() + interval '12 hours')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '12 hours'))],
  'ACTION_RECORD_INSERT_SQL adds a record per phone with its button token''s hash, the staff member, the actions and the ref');

select is(
  array[
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar_x', repeat('e', 64), :'p1', :'v_staff', '{accept}',
      'order', :'v_order', 'agent-orchestrator', 'record:key-0001', '720']),
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar_x', repeat('e', 64), :'p1', :'v_staff', '{refund}',
      'order', :'v_order', 'agent-orchestrator', 'record:key-0099', '720']),
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar_x', repeat('e', 64), :'p1', :'v_staff', '{accept,decline,ready}',
      'order', :'v_order', 'agent-orchestrator', 'record:key-0099', '720']),
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar_x', repeat('e', 64), :'p1', :'v_staff', '{not_me}',
      'alert', :'v_order', 'agent-orchestrator', 'record:key-0099', '720']),
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar_x', repeat('e', 64), :'p1', :'v_staff', '{accept}',
      'order', null, 'agent-orchestrator', 'record:key-0099', '720']),
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar_x', repeat('e', 64), :'p1', :'v_staff', '{accept}',
      'order', :'v_order', 'agent-orchestrator', 'record:key-0099', '721']),
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar_x', repeat('e', 64), :'p1', :'v_staff', '{accept}',
      'order', :'v_order', 'order-booking-service', 'record:key-0099', '720']),
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar_x', repeat('e', 64), :'p1', null, '{accept}',
      'order', :'v_order', 'agent-orchestrator', 'record:key-0099', '720'])],
  array['[]'::jsonb, to_jsonb('23514'::text), to_jsonb('23514'::text), to_jsonb('23514'::text),
        to_jsonb('23514'::text), to_jsonb('23514'::text), to_jsonb('23514'::text), to_jsonb('23502'::text)],
  'ACTION_RECORD_INSERT_SQL: a second record under an issuer''s key adds nothing; refused: an action the contract does not have, three actions, the `alert` ref (D-081 A2), a ref type without its id, over 12 hours, another issuer, no staff member');

-- ACTION_RECORD_BY_KEY_SQL, ACTION_RECORD_FOR_UPDATE_SQL, ACTION_RECORD_REKEY_SQL
select is(
  array[
    (pg_temp.rows5($sql$select id, phone_e164, staff_id, actions, ref_type, ref_id, issued_by,
  created_at, expires_at, used_at, voided_at from authsec.action_records
  where issued_by = $1::text and idempotency_key = $2::text$sql$, 'system', array['agent-orchestrator', 'record:key-0001']) -> 0)
      - 'created_at' - 'expires_at',
    pg_temp.rows5($sql$select id, phone_e164, staff_id, actions, ref_type, ref_id, issued_by,
  created_at, expires_at, used_at, voided_at from authsec.action_records
  where issued_by = $1::text and idempotency_key = $2::text$sql$, 'system', array['notification-service', 'record:key-0001']) -> 0,
    pg_temp.rows5($sql$select id, phone_e164, staff_id, actions, ref_type, ref_id, issued_by,
  created_at, expires_at, used_at, voided_at from authsec.action_records
  where button_token_hash = $1::text for update$sql$, 'system', array[:'r2']) -> 0 -> 'actions'],
  array[jsonb_build_object('id', :'ar1', 'phone_e164', :'p1', 'staff_id', :'v_staff',
          'actions', jsonb_build_array('accept', 'decline'),
          'ref_type', 'order', 'ref_id', :'v_order', 'issued_by', 'agent-orchestrator',
          'used_at', null, 'voided_at', null),
        null, jsonb_build_array('pause')],
  'ACTION_RECORD_BY_KEY_SQL finds a record by its issuer''s key; ACTION_RECORD_FOR_UPDATE_SQL by its token''s hash');

select is(
  array[
    pg_temp.rows5($sql$update authsec.action_records set button_token_hash = $2::text
  where id = $1::uuid and used_at is null and expires_at > now()
  returning expires_at$sql$, 'system', array[:'ar1', :'r1b']),
    pg_temp.rows5($sql$select id, phone_e164, staff_id, actions, ref_type, ref_id, issued_by,
  created_at, expires_at, used_at, voided_at from authsec.action_records
  where button_token_hash = $1::text for update$sql$, 'system', array[:'r1']),
    pg_temp.rows5($sql$select id, phone_e164, staff_id, actions, ref_type, ref_id, issued_by,
  created_at, expires_at, used_at, voided_at from authsec.action_records
  where button_token_hash = $1::text for update$sql$, 'system', array[:'r1b']) -> 0 -> 'id'],
  array[jsonb_build_array(jsonb_build_object('expires_at', now() + interval '12 hours')),
        '[]'::jsonb, to_jsonb(:'ar1'::text)],
  'ACTION_RECORD_REKEY_SQL gives an open record a new token: the old one finds nothing');

-- ACTION_RECORD_USE_SQL
select is(
  array[
    pg_temp.rows5($sql$update authsec.action_records set used_at = now()
  where id = $1::uuid and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'ar1']),
    pg_temp.rows5($sql$update authsec.action_records set used_at = now()
  where id = $1::uuid and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'ar1']),
    to_jsonb(pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.action_records set voided_at = now() where id = %L $q$, :'ar1')))],
  array[jsonb_build_array(jsonb_build_object('id', :'ar1')), '[]'::jsonb, to_jsonb('P0001'::text)],
  'ACTION_RECORD_USE_SQL uses a record once (first action wins); a used record is final');

-- REF_RECORDS_VOID_SQL and PHONE_RECORDS_VOID_SQL
select is(
  array[
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar3', :'r3', :'p1', :'v_staff', '{accept}',
      'booking', :'v_order2', 'agent-orchestrator', 'record:key-0003', '720']) -> 0 ? 'expires_at',
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar4', :'r4', :'p3', :'v_staff', '{accept}',
      'order', :'v_order', 'agent-orchestrator', 'record:key-0004', '720']) -> 0 ? 'expires_at'],
  array[true, true], 'two more probe records');

select is(
  array[
    pg_temp.rows5($sql$update authsec.action_records set used_at = now(), voided_at = now()
  where ref_type = $1::text and ref_id = $2::uuid and created_at <= $3::timestamptz
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array['order', :'v_order2', now()::text]),
    pg_temp.rows5($sql$update authsec.action_records set used_at = now(), voided_at = now()
  where ref_type = $1::text and ref_id = $2::uuid and created_at <= $3::timestamptz
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array['booking', :'v_order2', (now() - interval '1 minute')::text]),
    pg_temp.rows5($sql$update authsec.action_records set used_at = now(), voided_at = now()
  where ref_type = $1::text and ref_id = $2::uuid and created_at <= $3::timestamptz
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array['booking', :'v_order2', now()::text])],
  array['[]'::jsonb, '[]'::jsonb, jsonb_build_array(jsonb_build_object('id', :'ar3'))],
  'REF_RECORDS_VOID_SQL voids a ref''s open records issued at or before the event, by ref type and id');

select is(
  array[
    pg_temp.rows5($sql$update authsec.action_records set used_at = now(), voided_at = now()
  where phone_e164 = $1::text and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'p3']),
    pg_temp.rows5($sql$update authsec.action_records set used_at = now(), voided_at = now()
  where phone_e164 = $1::text and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'p3']),
    pg_temp.rows5($sql$select id, phone_e164, staff_id, actions, ref_type, ref_id, issued_by,
  created_at, expires_at, used_at, voided_at from authsec.action_records
  where button_token_hash = $1::text for update$sql$, 'system', array[:'r2']) -> 0 -> 'voided_at'],
  array[jsonb_build_array(jsonb_build_object('id', :'ar4')), '[]'::jsonb, 'null'::jsonb],
  'PHONE_RECORDS_VOID_SQL voids every open record of that number (button tokens before a step-up hour, D-082 3.9) and no other number''s');

-- STAFF_RECORDS_VOID_SQL (another staff member's record first)
select is(
  array[
    pg_temp.rows5($sql$insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ar5', :'r5', :'p2', :'v_staff2', '{accept}',
      'order', :'v_order', 'agent-orchestrator', 'record:key-0005', '720']) -> 0 ? 'expires_at',
    pg_temp.rows5($sql$update authsec.action_records set used_at = now(), voided_at = now()
  where staff_id = $1::uuid and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'v_auth']) = '[]'::jsonb,
    pg_temp.rows5($sql$update authsec.action_records set used_at = now(), voided_at = now()
  where staff_id = $1::uuid and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'v_staff']) = jsonb_build_array(jsonb_build_object('id', :'ar2')),
    pg_temp.rows5($sql$update authsec.action_records set used_at = now(), voided_at = now()
  where staff_id = $1::uuid and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'v_staff']) = '[]'::jsonb,
    pg_temp.rows5($sql$select id, phone_e164, staff_id, actions, ref_type, ref_id, issued_by,
  created_at, expires_at, used_at, voided_at from authsec.action_records
  where button_token_hash = $1::text for update$sql$, 'system', array[:'r5']) -> 0 -> 'voided_at' = 'null'::jsonb],
  array[true, true, true, true, true],
  'STAFF_RECORDS_VOID_SQL voids every open record of that staff member (any staff change, §17), never another member''s');

-- SIGNAL_INSERT_SQL -------------------------------------------------------------------------------
select is(
  array[
    pg_temp.rows5($sql$insert into authsec.command_signals (id, phone_e164, kind, idempotency_key)
  values ($1::uuid, $2::text, $3::text, $4::text)
  on conflict (phone_e164, idempotency_key) do nothing
  returning id$sql$, 'system', array[:'s1', :'p1', 'plain_decline', 'signal:key-0001']),
    pg_temp.rows5($sql$insert into authsec.command_signals (id, phone_e164, kind, idempotency_key)
  values ($1::uuid, $2::text, $3::text, $4::text)
  on conflict (phone_e164, idempotency_key) do nothing
  returning id$sql$, 'system', array[:'s2', :'p1', 'plain_decline', 'signal:key-0002']),
    pg_temp.rows5($sql$insert into authsec.command_signals (id, phone_e164, kind, idempotency_key)
  values ($1::uuid, $2::text, $3::text, $4::text)
  on conflict (phone_e164, idempotency_key) do nothing
  returning id$sql$, 'system', array[:'s3', :'p1', 'plain_decline', 'signal:key-0003'])],
  array[jsonb_build_array(jsonb_build_object('id', :'s1')), jsonb_build_array(jsonb_build_object('id', :'s2')),
        jsonb_build_array(jsonb_build_object('id', :'s3'))],
  'SIGNAL_INSERT_SQL adds a signal per number and key');

select is(
  array[
    pg_temp.rows5($sql$insert into authsec.command_signals (id, phone_e164, kind, idempotency_key)
  values ($1::uuid, $2::text, $3::text, $4::text)
  on conflict (phone_e164, idempotency_key) do nothing
  returning id$sql$, 'system', array[:'s_x', :'p1', 'plain_decline', 'signal:key-0001']),
    pg_temp.rows5($sql$insert into authsec.command_signals (id, phone_e164, kind, idempotency_key)
  values ($1::uuid, $2::text, $3::text, $4::text)
  on conflict (phone_e164, idempotency_key) do nothing
  returning id$sql$, 'system', array[:'s_x', :'p1', 'rude', 'signal:key-0099']),
    pg_temp.rows5($sql$insert into authsec.command_signals (id, phone_e164, kind, idempotency_key)
  values ($1::uuid, $2::text, $3::text, $4::text)
  on conflict (phone_e164, idempotency_key) do nothing
  returning id$sql$, 'system', array[:'s_x', '0101', 'unknown_ref', 'signal:key-0099'])],
  array['[]'::jsonb, to_jsonb('23514'::text), to_jsonb('23514'::text)],
  'SIGNAL_INSERT_SQL: a retry (same number and key) adds nothing; refused: a kind the contract does not have, a number that is not E.164');

-- SIGNAL_COUNT_SQL
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.command_signals (id, phone_e164, kind, idempotency_key, at)
          values (%L, %L, 'plain_decline', 'signal:key-0004', now() - interval '40 minutes') $q$, :'s4', :'p1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.command_signals (id, phone_e164, kind, idempotency_key, at)
          values (%L, %L, 'unknown_ref', 'signal:key-0005', now() - interval '30 minutes') $q$, :'s5', :'p3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.command_signals (id, phone_e164, kind, idempotency_key, at)
          values (%L, %L, 'unknown_ref', 'signal:key-0006', now() - interval '5 minutes') $q$, :'s6', :'p3')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until)
          values (gen_random_uuid(), 'staff_phone', %L, 'step_up', now() - interval '20 minutes',
            now() + interval '40 minutes') $q$, :'p3'))],
  array['ok:1', 'ok:1', 'ok:1', 'ok:1'],
  'older signals and an earlier step-up hour, written with explicit times');

select is(
  array[
    pg_temp.rows5($sql$select count(*)::int as n from authsec.command_signals s
  where s.phone_e164 = $1::text and s.kind = $2::text
    and s.at > now() - make_interval(mins => $3::int)
    and s.at > coalesce((select max(coalesce(b.lifted_at, b.until, b.set_at)) from authsec.blocks b
      where b.subject_type = 'staff_phone' and b.subject_id = $1::text and b.kind = 'step_up'),
      '-infinity'::timestamptz)
    and ($2::text <> 'plain_decline' or s.at > coalesce((select max(a.at) from authsec.command_signals a
      where a.phone_e164 = $1::text and a.kind = 'accept'), '-infinity'::timestamptz))$sql$, 'system', array[:'p1', 'plain_decline', '30']),
    pg_temp.rows5($sql$select count(*)::int as n from authsec.command_signals s
  where s.phone_e164 = $1::text and s.kind = $2::text
    and s.at > now() - make_interval(mins => $3::int)
    and s.at > coalesce((select max(coalesce(b.lifted_at, b.until, b.set_at)) from authsec.blocks b
      where b.subject_type = 'staff_phone' and b.subject_id = $1::text and b.kind = 'step_up'),
      '-infinity'::timestamptz)
    and ($2::text <> 'plain_decline' or s.at > coalesce((select max(a.at) from authsec.command_signals a
      where a.phone_e164 = $1::text and a.kind = 'accept'), '-infinity'::timestamptz))$sql$, 'system', array[:'p1', 'plain_decline', '60']),
    pg_temp.rows5($sql$select count(*)::int as n from authsec.command_signals s
  where s.phone_e164 = $1::text and s.kind = $2::text
    and s.at > now() - make_interval(mins => $3::int)
    and s.at > coalesce((select max(coalesce(b.lifted_at, b.until, b.set_at)) from authsec.blocks b
      where b.subject_type = 'staff_phone' and b.subject_id = $1::text and b.kind = 'step_up'),
      '-infinity'::timestamptz)
    and ($2::text <> 'plain_decline' or s.at > coalesce((select max(a.at) from authsec.command_signals a
      where a.phone_e164 = $1::text and a.kind = 'accept'), '-infinity'::timestamptz))$sql$, 'system', array[:'p1', 'unknown_ref', '60']),
    pg_temp.rows5($sql$select count(*)::int as n from authsec.command_signals s
  where s.phone_e164 = $1::text and s.kind = $2::text
    and s.at > now() - make_interval(mins => $3::int)
    and s.at > coalesce((select max(coalesce(b.lifted_at, b.until, b.set_at)) from authsec.blocks b
      where b.subject_type = 'staff_phone' and b.subject_id = $1::text and b.kind = 'step_up'),
      '-infinity'::timestamptz)
    and ($2::text <> 'plain_decline' or s.at > coalesce((select max(a.at) from authsec.command_signals a
      where a.phone_e164 = $1::text and a.kind = 'accept'), '-infinity'::timestamptz))$sql$, 'system', array[:'p3', 'unknown_ref', '60'])],
  array['[{"n": 3}]'::jsonb, '[{"n": 4}]'::jsonb, '[{"n": 0}]'::jsonb, '[{"n": 0}]'::jsonb],
  'SIGNAL_COUNT_SQL counts one number''s signals of one kind within the window, never before or during its latest step-up hour (it is still running on the third number)');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until) values
          (gen_random_uuid(), 'staff_phone', %L, 'step_up', now() - interval '50 minutes', now() - interval '20 minutes') $q$, :'p4')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until, lifted_at) values
          (gen_random_uuid(), 'staff_phone', %L, 'step_up', now() - interval '50 minutes', now() + interval '10 minutes',
           now() - interval '45 minutes') $q$, :'p5')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.command_signals (id, phone_e164, kind, idempotency_key, at) values
          (%L, %L, 'unknown_ref', 'signal:key-0008', now() - interval '40 minutes'),
          (%L, %L, 'unknown_ref', 'signal:key-0009', now() - interval '10 minutes'),
          (%L, %L, 'unknown_ref', 'signal:key-0010', now() - interval '44 minutes') $q$,
      :'s8', :'p4', :'s9', :'p4', :'s10', :'p5')),
    pg_temp.rows5($sql$select count(*)::int as n from authsec.command_signals s
  where s.phone_e164 = $1::text and s.kind = $2::text
    and s.at > now() - make_interval(mins => $3::int)
    and s.at > coalesce((select max(coalesce(b.lifted_at, b.until, b.set_at)) from authsec.blocks b
      where b.subject_type = 'staff_phone' and b.subject_id = $1::text and b.kind = 'step_up'),
      '-infinity'::timestamptz)
    and ($2::text <> 'plain_decline' or s.at > coalesce((select max(a.at) from authsec.command_signals a
      where a.phone_e164 = $1::text and a.kind = 'accept'), '-infinity'::timestamptz))$sql$, 'system', array[:'p4', 'unknown_ref', '60'])::text,
    pg_temp.rows5($sql$select count(*)::int as n from authsec.command_signals s
  where s.phone_e164 = $1::text and s.kind = $2::text
    and s.at > now() - make_interval(mins => $3::int)
    and s.at > coalesce((select max(coalesce(b.lifted_at, b.until, b.set_at)) from authsec.blocks b
      where b.subject_type = 'staff_phone' and b.subject_id = $1::text and b.kind = 'step_up'),
      '-infinity'::timestamptz)
    and ($2::text <> 'plain_decline' or s.at > coalesce((select max(a.at) from authsec.command_signals a
      where a.phone_e164 = $1::text and a.kind = 'accept'), '-infinity'::timestamptz))$sql$, 'system', array[:'p5', 'unknown_ref', '60'])::text],
  array['ok:1', 'ok:1', 'ok:3', '[{"n": 1}]', '[{"n": 1}]'],
  'SIGNAL_COUNT_SQL starts counting at the previous hour''s end: when it ran out (a signal during it never counts), or when staff lifted it');

-- STEP_UP_INSERT_SQL and PHONE_BLOCKS_SQL
select is(
  pg_temp.rows5($sql$insert into authsec.blocks (id, subject_type, subject_id, kind, until)
  values ($1::uuid, 'staff_phone', $2::text, 'step_up', now() + make_interval(mins => $3::int))
  returning id, until$sql$, 'system', array[:'su1', :'p2', '60']),
  jsonb_build_array(jsonb_build_object('id', :'su1', 'until', now() + interval '1 hour')),
  'STEP_UP_INSERT_SQL sets a one-hour step_up block on the staff phone');

select is(
  array[
    pg_temp.rows5($sql$insert into authsec.command_signals (id, phone_e164, kind, idempotency_key)
  values ($1::uuid, $2::text, $3::text, $4::text)
  on conflict (phone_e164, idempotency_key) do nothing
  returning id$sql$, 'system', array[:'s7', :'p2', 'plain_decline', 'signal:key-0007']) -> 0 ? 'id',
    pg_temp.rows5($sql$select count(*)::int as n from authsec.command_signals s
  where s.phone_e164 = $1::text and s.kind = $2::text
    and s.at > now() - make_interval(mins => $3::int)
    and s.at > coalesce((select max(coalesce(b.lifted_at, b.until, b.set_at)) from authsec.blocks b
      where b.subject_type = 'staff_phone' and b.subject_id = $1::text and b.kind = 'step_up'),
      '-infinity'::timestamptz)
    and ($2::text <> 'plain_decline' or s.at > coalesce((select max(a.at) from authsec.command_signals a
      where a.phone_e164 = $1::text and a.kind = 'accept'), '-infinity'::timestamptz))$sql$, 'system', array[:'p2', 'plain_decline', '30']) = '[{"n": 0}]'::jsonb],
  array[true, true],
  'a signal from the moment the hour began never counts toward the next one');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, lifted_at)
          values (gen_random_uuid(), 'staff_phone', %L, 'staff_phone_frozen', now() - interval '1 hour', now()) $q$, :'p1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, set_at, until)
          values (gen_random_uuid(), 'staff_phone', %L, 'step_up', now() - interval '2 hours', now() - interval '1 hour') $q$, :'p1'))],
  array['ok:1', 'ok:1'], 'a lifted freeze and an ended hour on a probe number');

select is(
  array[
    (select jsonb_agg(e ->> 'kind' order by e ->> 'kind')
     from jsonb_array_elements(pg_temp.rows5($sql$select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks
  where subject_type = 'staff_phone' and subject_id = $1::text
    and kind in ('step_up', 'staff_phone_frozen')
    and lifted_at is null and (until is null or until > now())
  order by set_at desc, id desc$sql$, 'system', array[:'p2'])) e),
    pg_temp.rows5($sql$select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks
  where subject_type = 'staff_phone' and subject_id = $1::text
    and kind in ('step_up', 'staff_phone_frozen')
    and lifted_at is null and (until is null or until > now())
  order by set_at desc, id desc$sql$, 'system', array[:'p2']) -> 0 -> 'id'],
  array[jsonb_build_array('step_up'), to_jsonb(:'su1'::text)],
  'PHONE_BLOCKS_SQL reads the number''s active step-up hour');

select is(
  pg_temp.rows5($sql$select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks
  where subject_type = 'staff_phone' and subject_id = $1::text
    and kind in ('step_up', 'staff_phone_frozen')
    and lifted_at is null and (until is null or until > now())
  order by set_at desc, id desc$sql$, 'system', array[:'p1']),
  '[]'::jsonb, 'PHONE_BLOCKS_SQL never returns a lifted freeze or an hour that has ended');

-- SIGNAL_RETENTION_SQL and the delete policy ---------------------------------------------------------
-- Probe rows far older than any real one, so the oldest-first batch takes them first.
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.command_signals (id, phone_e164, kind, idempotency_key, at) values
        (%L, %L, 'plain_decline', 'signal:key-0011', now() - interval '300 years'),
        (%L, %L, 'plain_decline', 'signal:key-0012', now() - interval '299 years'),
        (%L, %L, 'plain_decline', 'signal:key-0013', now() - interval '298 years'),
        (%L, %L, 'plain_decline', 'signal:key-0014', now() - interval '59 minutes') $q$,
    :'so1', :'p4', :'so2', :'p4', :'so3', :'p4', :'s_young', :'p4')),
  'ok:4', 'probe signals: three far older than the window, one just inside it');

select is(
  array[
    -- DELETE ... RETURNING has no guaranteed order (the service only counts the rows), so sort them.
    (select jsonb_agg(e order by e ->> 'id') from jsonb_array_elements(pg_temp.rows5($sql$delete from authsec.command_signals
  where id in (select id from authsec.command_signals
    where at < now() - make_interval(mins => $1::int)
    order by at limit $2::int)
  returning id$sql$, 'system', array['60', '2'])) e),
    pg_temp.rows5($sql$delete from authsec.command_signals
  where id in (select id from authsec.command_signals
    where at < now() - make_interval(mins => $1::int)
    order by at limit $2::int)
  returning id$sql$, 'user', array['60', '2'])],
  array[jsonb_build_array(jsonb_build_object('id', :'so1'), jsonb_build_object('id', :'so2')), '[]'::jsonb],
  'SIGNAL_RETENTION_SQL removes signals older than the window, oldest first, a batch at a time; nothing without actor kind system');

-- The deletes run in their own statement: a subquery in the same statement as the deletes would
-- read the table as it was when that statement began, and still see the deleted row.
create temp table retention_probe as select
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ delete from authsec.command_signals where id in (%L, %L) $q$, :'s_young', :'s9')) as live,
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ delete from authsec.command_signals where id = %L $q$, :'so3')) as old;

select is(
  array[
    (select live from retention_probe),
    (select old from retention_probe),
    (select count(*)::text from authsec.command_signals where id in (:'s_young', :'s9', :'so3'))],
  array['ok:0', 'ok:1', '2'],
  'the delete policy hides every signal inside the window: the service can never erase a live one, whatever it asks');

select * from finish();
rollback;
