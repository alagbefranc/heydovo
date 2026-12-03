-- auth-security slice 5 follow-up (0012, D-090): what a vendor's one-tap link page shows (the
-- order's short ref for a ready link, the store name and the language, display text from the
-- link's creator, never authority) and the `accept` signal that ends a run of declines ("three
-- declines in a row"). The constraints, the runtime role's rights on the new columns, and the
-- statements src/db.ts sends that changed for it (run verbatim as svc_auth_app with the context
-- withSystemActor sets; test/db.test.ts checks each text is the one in src/db.ts). Every row is
-- added by this test (probe ids and probe phones below) and rolled back with it, and every
-- assertion on rows is filtered to them, so it can run on a database in use (--existing). The
-- whole file is one transaction, so now() is the same everywhere in it: older rows are written
-- with explicit times.
\ir helpers.psql
select plan(8);

\set v_vendor 00000000-0000-4000-8000-00000000e101
\set v_location 00000000-0000-4000-8000-00000000e102
\set v_staff 00000000-0000-4000-8000-00000000e104
\set v_order 00000000-0000-4000-8000-00000000e106
\set l1 00000000-0000-7000-8000-00000000e110
\set l2 00000000-0000-7000-8000-00000000e111
\set l_x 00000000-0000-7000-8000-00000000e112
\set q1 '+19995550201'
\set q2 '+19995550202'

-- Runs `p_sql` as svc_auth_app with actor kind `p_kind` (as withSystemActor does) and returns its
-- rows as a JSON array, or the SQLSTATE as a JSON string (11's helper).
create function pg_temp.rows12(p_sql text, p_kind text, p text[]) returns jsonb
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

-- Runs rows12 and undoes a write that succeeded, so one probe row can try many values: returns 'ok'
-- or the SQLSTATE.
create function pg_temp.try12(p_sql text, p text[]) returns text
language plpgsql as $$
declare
  r jsonb;
begin
  r := pg_temp.rows12(p_sql, 'system', p);
  if jsonb_typeof(r) = 'array' then
    raise exception using errcode = 'P0001', message = 'undo';
  end if;
  return r #>> '{}';
exception when sqlstate 'P0001' then
  return 'ok';
end
$$;

-- The display columns ------------------------------------------------------------------------------
select is(
  array(select attname::text || ':' || format_type(atttypid, atttypmod) || ':' || attnotnull::text
        from pg_attribute
        where attrelid = 'authsec.vendor_action_links'::regclass
          and attname in ('order_ref', 'store_name', 'locale') and not attisdropped
        order by attname),
  array['locale:text:true', 'order_ref:text:false', 'store_name:text:true'],
  'vendor_action_links: the order''s short ref (ready only), the store name and the language');

select is(
  array(select attname::text from pg_attribute
        where attrelid = 'authsec.vendor_action_links'::regclass
          and attname in ('order_ref', 'store_name', 'locale') and not attisdropped
          and has_column_privilege('svc_auth_app', attrelid, attname, 'update')
        order by attname),
  array[]::text[],
  'svc_auth_app never updates the display text: it is written once, with the link');

-- VENDOR_LINK_INSERT_SQL and VENDOR_LINK_FIND_SQL carry it --------------------------------------
select is(
  array[
    pg_temp.rows12($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'l1', repeat('7', 64), 'ready', :'v_staff', :'v_vendor',
      :'v_location', :'q1', :'v_order', 'D4821', 'Main St', 'fr', 'order-booking-service', 'vendor:key-0101', '720']) -> 0 ? 'expires_at',
    pg_temp.rows12($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'l2', repeat('8', 64), 'pause', :'v_staff', :'v_vendor',
      :'v_location', :'q1', null, null, 'Queen St', 'en', 'vendor-service', 'vendor:key-0102', '10']) -> 0 ? 'expires_at'],
  array[true, true],
  'VENDOR_LINK_INSERT_SQL adds a ready link with its order''s ref and a pause link without one, each with the store and the language');

select is(
  array[
    (pg_temp.rows12($sql$select id, action, staff_id, vendor_id, location_id, phone_e164, order_id,
  order_ref, store_name, locale, issued_by, created_at, expires_at, used_at, voided_at from authsec.vendor_action_links
  where token_hash = $1::text$sql$, 'system', array[repeat('7', 64)]) -> 0)
      - 'id' - 'action' - 'staff_id' - 'vendor_id' - 'location_id' - 'phone_e164' - 'order_id'
      - 'issued_by' - 'created_at' - 'expires_at' - 'used_at' - 'voided_at',
    (pg_temp.rows12($sql$select id, action, staff_id, vendor_id, location_id, phone_e164, order_id,
  order_ref, store_name, locale, issued_by, created_at, expires_at, used_at, voided_at from authsec.vendor_action_links
  where token_hash = $1::text$sql$, 'system', array[repeat('8', 64)]) -> 0)
      - 'id' - 'action' - 'staff_id' - 'vendor_id' - 'location_id' - 'phone_e164' - 'order_id'
      - 'issued_by' - 'created_at' - 'expires_at' - 'used_at' - 'voided_at'],
  array[jsonb_build_object('order_ref', 'D4821', 'store_name', 'Main St', 'locale', 'fr'),
        jsonb_build_object('order_ref', null, 'store_name', 'Queen St', 'locale', 'en')],
  'VENDOR_LINK_FIND_SQL reads the display text back for resolveLink');

select is(
  array[
    pg_temp.rows12($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'l_x', repeat('9', 64), 'ready', :'v_staff', :'v_vendor',
      :'v_location', :'q1', :'v_order', null, 'Main St', 'en', 'order-booking-service', 'vendor:key-0199', '720']),
    pg_temp.rows12($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'l_x', repeat('9', 64), 'pause', :'v_staff', :'v_vendor',
      :'v_location', :'q1', null, 'D4821', 'Main St', 'en', 'vendor-service', 'vendor:key-0199', '10']),
    pg_temp.rows12($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'l_x', repeat('9', 64), 'ready', :'v_staff', :'v_vendor',
      :'v_location', :'q1', :'v_order', 'X1', 'Main St', 'en', 'order-booking-service', 'vendor:key-0199', '720']),
    pg_temp.rows12($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'l_x', repeat('9', 64), 'pause', :'v_staff', :'v_vendor',
      :'v_location', :'q1', null, null, '', 'en', 'vendor-service', 'vendor:key-0199', '10']),
    pg_temp.rows12($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'l_x', repeat('9', 64), 'pause', :'v_staff', :'v_vendor',
      :'v_location', :'q1', null, null, repeat('x', 81), 'en', 'vendor-service', 'vendor:key-0199', '10']),
    pg_temp.rows12($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'l_x', repeat('9', 64), 'pause', :'v_staff', :'v_vendor',
      :'v_location', :'q1', null, null, null, 'en', 'vendor-service', 'vendor:key-0199', '10']),
    pg_temp.rows12($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'l_x', repeat('9', 64), 'pause', :'v_staff', :'v_vendor',
      :'v_location', :'q1', null, null, 'Main St', 'de', 'vendor-service', 'vendor:key-0199', '10']),
    pg_temp.rows12($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'l_x', repeat('9', 64), 'pause', :'v_staff', :'v_vendor',
      :'v_location', :'q1', null, null, 'Main St', null, 'vendor-service', 'vendor:key-0199', '10'])],
  array[to_jsonb('23514'::text), to_jsonb('23514'::text), to_jsonb('23514'::text), to_jsonb('23514'::text),
        to_jsonb('23514'::text), to_jsonb('23502'::text), to_jsonb('23514'::text), to_jsonb('23502'::text)],
  'refused: a ready link without its order''s ref, a pause link with one, a ref that is not one, an empty or over-long store name, no store name, a language other than en or fr, no language');

-- The store name's characters (Fable review of D-090) ------------------------------------------------
select is(
  array(select pg_temp.try12($sql$insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at$sql$, array[:'l_x', repeat('9', 64), 'pause', :'v_staff', :'v_vendor',
          :'v_location', :'q1', null, null, n, 'fr', 'vendor-service', 'vendor:key-0199', '10'])
        from unnest(array[
          E'\u00c9picerie C\u00f4t\u00e9 & Fils',
          'St. Laurent Market',
          'Store #12 (Queen/Bathurst)',
          'O''Brien''s Grocery',
          E'\u91d1\u5c71\u8d85\u5e02',
          E'Main\nSt',
          E'Main\tSt',
          E'Main\u0007St',
          E'Main\u0085St',
          E'\u202eMain St',
          E'Main\u2066St',
          E'Main\u200bSt',
          E'Main\u200dSt',
          E'Main\u2060St',
          E'\ufeffMain St',
          '   ',
          ' Main St',
          'Main St ',
          'Main St https://x',
          'WWW.mainst',
          'x.evil.ca',
          'Call 416 555 0101',
          'Store 1234567',
          'Store 123456']) with ordinality as t(n, i)
        order by i),
  array['ok', 'ok', 'ok', 'ok', 'ok', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', '23514', 'ok'],
  'store_name: accented, other-script and punctuated names pass; control (C0 and C1), bidi and zero-width characters, a blank or padded name, a web address and a phone number are refused');

-- The accept signal and "three declines in a row" ---------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.command_signals (id, phone_e164, kind, idempotency_key, at) values
          (gen_random_uuid(), %L, 'plain_decline', 'signal:key-0101', now() - interval '10 minutes'),
          (gen_random_uuid(), %L, 'plain_decline', 'signal:key-0102', now() - interval '9 minutes'),
          (gen_random_uuid(), %L, 'unknown_ref', 'signal:key-0103', now() - interval '9 minutes'),
          (gen_random_uuid(), %L, 'accept', 'signal:key-0104', now() - interval '8 minutes'),
          (gen_random_uuid(), %L, 'plain_decline', 'signal:key-0105', now() - interval '7 minutes'),
          (gen_random_uuid(), %L, 'unknown_ref', 'signal:key-0106', now() - interval '6 minutes') $q$,
      :'q1', :'q1', :'q1', :'q1', :'q1', :'q1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.command_signals (id, phone_e164, kind, idempotency_key, at) values
          (gen_random_uuid(), %L, 'plain_decline', 'signal:key-0107', now() - interval '10 minutes'),
          (gen_random_uuid(), %L, 'plain_decline', 'signal:key-0108', now() - interval '9 minutes') $q$,
      :'q2', :'q2')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.command_signals (id, phone_e164, kind, idempotency_key)
          values (gen_random_uuid(), %L, 'approve', 'signal:key-0109') $q$, :'q2'))],
  array['ok:6', 'ok:2', '23514'],
  'command_signals takes the accept kind (D-090), and still no kind outside the contract');

select is(
  array[
    pg_temp.rows12($sql$select count(*)::int as n from authsec.command_signals s
  where s.phone_e164 = $1::text and s.kind = $2::text
    and s.at > now() - make_interval(mins => $3::int)
    and s.at > coalesce((select max(coalesce(b.lifted_at, b.until, b.set_at)) from authsec.blocks b
      where b.subject_type = 'staff_phone' and b.subject_id = $1::text and b.kind = 'step_up'),
      '-infinity'::timestamptz)
    and ($2::text <> 'plain_decline' or s.at > coalesce((select max(a.at) from authsec.command_signals a
      where a.phone_e164 = $1::text and a.kind = 'accept'), '-infinity'::timestamptz))$sql$, 'system', array[:'q1', 'plain_decline', '30']),
    pg_temp.rows12($sql$select count(*)::int as n from authsec.command_signals s
  where s.phone_e164 = $1::text and s.kind = $2::text
    and s.at > now() - make_interval(mins => $3::int)
    and s.at > coalesce((select max(coalesce(b.lifted_at, b.until, b.set_at)) from authsec.blocks b
      where b.subject_type = 'staff_phone' and b.subject_id = $1::text and b.kind = 'step_up'),
      '-infinity'::timestamptz)
    and ($2::text <> 'plain_decline' or s.at > coalesce((select max(a.at) from authsec.command_signals a
      where a.phone_e164 = $1::text and a.kind = 'accept'), '-infinity'::timestamptz))$sql$, 'system', array[:'q1', 'unknown_ref', '60']),
    pg_temp.rows12($sql$select count(*)::int as n from authsec.command_signals s
  where s.phone_e164 = $1::text and s.kind = $2::text
    and s.at > now() - make_interval(mins => $3::int)
    and s.at > coalesce((select max(coalesce(b.lifted_at, b.until, b.set_at)) from authsec.blocks b
      where b.subject_type = 'staff_phone' and b.subject_id = $1::text and b.kind = 'step_up'),
      '-infinity'::timestamptz)
    and ($2::text <> 'plain_decline' or s.at > coalesce((select max(a.at) from authsec.command_signals a
      where a.phone_e164 = $1::text and a.kind = 'accept'), '-infinity'::timestamptz))$sql$, 'system', array[:'q2', 'plain_decline', '30'])],
  array['[{"n": 1}]'::jsonb, '[{"n": 2}]'::jsonb, '[{"n": 2}]'::jsonb],
  'SIGNAL_COUNT_SQL counts declines only after the number''s latest accept ("in a row"); an accept never resets other kinds or other numbers');

select * from finish();
rollback;
