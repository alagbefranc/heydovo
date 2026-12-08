-- order-booking-service, trades bookings (0033, D-138 item 2): `orders.bookings`. Shape, RLS
-- (docs/RLS_POLICIES.md, "orders tables": the two-party template), who can reach it, the
-- constraints the service relies on (amounts that add up, a payment plan never split, a slot that
-- ends after it starts, statuses from the booking machine), and a booking's history in
-- status_events following the booking's visibility. Every row is added by this test and rolled
-- back with it, and every assertion is filtered to those rows, so it can run on a database in use.
\ir helpers.psql
select plan(66);

\set user_a 00000000-0000-7000-8000-0000000e0001
\set user_b 00000000-0000-7000-8000-0000000e0002
\set vendor_a 00000000-0000-7000-8000-0000000e0011
\set vendor_b 00000000-0000-7000-8000-0000000e0012
\set bk_1 00000000-0000-7000-8000-0000000e0031
\set bk_2 00000000-0000-7000-8000-0000000e0032
\set staff 00000000-0000-7000-8000-0000000e0051

\set sys '{"actor_kind": "system"}'
select format('{"actor_kind": "user", "user_id": "%s"}', :'user_a') as as_a \gset
select format('{"actor_kind": "user", "user_id": "%s"}', :'user_b') as as_b \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_status": "approved"}', :'vendor_a') as va \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_status": "paused"}', :'vendor_a') as va_paused \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_status": "approved"}', :'vendor_b') as vb \gset
\set support '{"actor_kind": "staff", "staff_role": "support"}'
\set finance '{"actor_kind": "staff", "staff_role": "finance"}'
\set nobody '{}'

-- A booking's insert (callout 9900, tax 1287 on it, fee 250 +
-- 33 tax: total 11470).
create function pg_temp.booking_sql(p_id uuid, p_user uuid, p_ref text)
  returns text language sql as $$
  select format($f$insert into orders.bookings (id, ref, user_id, vendor_id, vendor_name,
    service_id, service_name, slot_start, slot_end, emergency, address_id, status,
    callout_fee_cents, items_tax_cents, fees_tax_cents, tax_cents, service_fee_cents, total_cents,
    commission_bps, province, summary_hash, summary_shown_at, payment_plan, idempotency_key,
    correlation_id)
    select %L, %L, %L, %L, 'Fix-It Ltd', %L, 'Leak repair', s, e, false, %L, st, c, it, ft, t,
      250, tot, 800, 'ON', repeat('b', 64), now(), pp::jsonb, %L, %L
    from (select now() + interval '1 day' as s, now() + interval '1 day 2 hours' as e,
      'SUMMARY_SHOWN' as st, 9900 as c, 1287 as it, 33 as ft, 1320 as t, 11470 as tot,
      '{"walletCents": 11470, "linkCents": 0}' as pp) v$f$,
    p_id, p_ref, p_user, '00000000-0000-7000-8000-0000000e0011',
    '00000000-0000-7000-8000-0000000e0061', '00000000-0000-7000-8000-0000000e0071',
    'test-key-' || p_id, p_id)
$$;

-- Shape ------------------------------------------------------------------------------------------
select ok((select c.relrowsecurity and c.relforcerowsecurity
  and pg_get_userbyid(c.relowner) = 'svc_orders_owner'
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'orders' and c.relname = 'bookings'),
  'bookings forces row level security and svc_orders_owner owns it');
select is((select count(*)::int from pg_policies where schemaname = 'orders' and tablename = 'bookings'),
  3, 'three policies: select, insert, update');
select ok(not has_table_privilege('svc_orders_app', 'orders.bookings', 'delete'),
  'bookings are never deleted');
select ok(not has_table_privilege('svc_user_app', 'orders.bookings', 'select'),
  'another service''s role cannot read bookings');

-- Inserts and RLS --------------------------------------------------------------------------------
select is(pg_temp.as_actor('svc_orders_app', :'nobody', pg_temp.booking_sql(:'bk_1', :'user_a', 'B9001')),
  '42501', 'no context: no insert');
select is(pg_temp.as_actor('svc_orders_app', :'as_b', pg_temp.booking_sql(:'bk_1', :'user_a', 'B9001')),
  '42501', 'a customer cannot insert another customer''s booking');
select is(pg_temp.as_actor('svc_orders_app', :'va', pg_temp.booking_sql(:'bk_1', :'user_a', 'B9001')),
  '42501', 'a vendor cannot insert a booking');
select is(pg_temp.as_actor('svc_orders_app', :'as_a', pg_temp.booking_sql(:'bk_1', :'user_a', 'B9001')),
  'ok:1', 'the customer inserts their own draft');
select is(pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.booking_sql(:'bk_2', :'user_b', 'B9002')),
  'ok:1', 'system inserts');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind) values (''booking'', %L, ''DRAFT'', ''system'')',
  :'bk_1')), 'ok:1', 'a booking''s status event is added');

select is(pg_temp.as_actor('svc_orders_app', :'nobody', format('select 1 from orders.bookings where id in (%L, %L)', :'bk_1', :'bk_2')),
  'ok:0', 'no context: no rows');
select is(pg_temp.as_actor('svc_orders_app', :'as_a', format('select 1 from orders.bookings where id in (%L, %L)', :'bk_1', :'bk_2')),
  'ok:1', 'customer A sees only their own booking');
select is(pg_temp.as_actor('svc_orders_app', :'as_b', format('select 1 from orders.status_events where ref_id = %L', :'bk_1')),
  'ok:0', 'customer B cannot see A''s booking history');
select is(pg_temp.as_actor('svc_orders_app', :'as_a', format('select 1 from orders.status_events where ref_id = %L', :'bk_1')),
  'ok:1', 'customer A sees their booking''s history');
select is(pg_temp.as_actor('svc_orders_app', :'va_paused', format('select 1 from orders.bookings where id in (%L, %L)', :'bk_1', :'bk_2')),
  'ok:2', 'a paused vendor still reads its bookings (D-047)');
select is(pg_temp.as_actor('svc_orders_app', :'vb', format('select 1 from orders.bookings where id = %L', :'bk_1')),
  'ok:0', 'vendor B cannot see vendor A''s bookings');
select is(pg_temp.as_actor('svc_orders_app', :'finance', format('select 1 from orders.bookings where id = %L', :'bk_1')),
  'ok:1', 'finance reads bookings');

-- Updates ----------------------------------------------------------------------------------------
select is(pg_temp.try_as('svc_orders_app', :'va_paused', format('update orders.bookings set status = ''BOOKED'' where id = %L', :'bk_1')),
  'ok:0', 'a paused vendor changes nothing');
select is(pg_temp.try_as('svc_orders_app', :'va', format('update orders.bookings set status = ''ON_THE_WAY'' where id = %L', :'bk_1')),
  'ok:1', 'the approved vendor updates its booking');
select is(pg_temp.try_as('svc_orders_app', :'va', format('update orders.bookings set vendor_id = %L where id = %L', :'vendor_b', :'bk_1')),
  '42501', 'a booking cannot be moved to another vendor (WITH CHECK)');
select is(pg_temp.try_as('svc_orders_app', :'finance', format('update orders.bookings set status = ''CANCELLED'' where id = %L', :'bk_1')),
  'ok:0', 'finance reads but does not change bookings');
select is(pg_temp.try_as('svc_orders_app', :'va', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind, staff_id, via) values (''booking'', %L, ''ON_THE_WAY'', ''vendor'', %L, ''portal'')',
  :'bk_1', :'staff')), 'ok:1', 'the vendor records its own action on its booking');
select is(pg_temp.try_as('svc_orders_app', :'vb', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind, staff_id, via) values (''booking'', %L, ''ON_THE_WAY'', ''vendor'', %L, ''portal'')',
  :'bk_1', :'staff')), '42501', 'another vendor cannot record a change on it');

select is(pg_temp.try_as('svc_orders_app', :'as_b', format('update orders.bookings set status = ''CANCELLED'' where id = %L', :'bk_1')),
  'ok:0', 'customer B cannot change A''s booking');
select is(pg_temp.try_as('svc_orders_app', :'as_a', format('update orders.bookings set user_id = %L where id = %L', :'user_b', :'bk_1')),
  '42501', 'a booking cannot be moved to another customer');
select is(pg_temp.try_as('svc_orders_app', :'vb', format('update orders.bookings set status = ''BOOKED'' where id = %L', :'bk_1')),
  'ok:0', 'vendor B cannot change vendor A''s booking');
select is(pg_temp.try_as('svc_orders_app', :'support', format('update orders.bookings set status = ''CANCELLED'' where id = %L', :'bk_1')),
  'ok:1', 'support updates a booking');
select is(pg_temp.try_as('svc_orders_app', :'sys', format('delete from orders.bookings where id = %L', :'bk_1')),
  '42501', 'bookings cannot be deleted');
select is(pg_temp.try_as('svc_orders_app', :'as_a', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind) values (''booking'', %L, ''CANCELLED'', ''user'')',
  :'bk_1')), 'ok:1', 'the customer records their own change on their booking');
select is(pg_temp.try_as('svc_orders_app', :'as_b', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind) values (''booking'', %L, ''CANCELLED'', ''user'')',
  :'bk_1')), '42501', 'customer B cannot record a change on A''s booking');
select is(pg_temp.try_as('svc_orders_app', :'as_a', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind) values (''booking'', %L, ''CANCELLED'', ''system'')',
  :'bk_1')), '42501', 'a customer cannot record a booking change as the system');
select is(pg_temp.try_as('svc_orders_app', :'va', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind) values (''booking'', %L, ''DONE'', ''system'')',
  :'bk_1')), '42501', 'a vendor cannot record a booking change as the system');
select is(pg_temp.try_as('svc_orders_app', :'va', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind) values (''booking'', %L, ''DONE'', ''user'')',
  :'bk_1')), '42501', 'a vendor cannot record a booking change as the customer');
select is(pg_temp.try_as('svc_orders_app', :'va_paused', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind, staff_id, via) values (''booking'', %L, ''ON_THE_WAY'', ''vendor'', %L, ''portal'')',
  :'bk_1', :'staff')), '42501', 'a paused vendor records nothing');

-- Constraints ------------------------------------------------------------------------------------
select is(pg_temp.try_as('svc_orders_app', :'sys', format('update orders.bookings set status = ''READY'' where id = %L', :'bk_1')),
  '23514', 'only the booking machine''s statuses (an order''s READY is refused)');
select is(pg_temp.try_as('svc_orders_app', :'sys', format('update orders.bookings set total_cents = total_cents + 1 where id = %L', :'bk_1')),
  '23514', 'a total that does not add up is refused');
select is(pg_temp.try_as('svc_orders_app', :'sys', format(
  'update orders.bookings set payment_plan = ''{"walletCents": 1, "linkCents": 11469}'' where id = %L', :'bk_1')),
  '23514', 'a payment plan is never split (D-089 item 4)');
select is(pg_temp.try_as('svc_orders_app', :'sys', format('update orders.bookings set slot_end = slot_start where id = %L', :'bk_1')),
  '23514', 'a slot ends after it starts');

select is(pg_temp.try_as('svc_orders_app', :'sys', format('update orders.bookings set final_amount_cents = 5000 where id = %L', :'bk_1')),
  '23514', 'a final amount needs its summary hash');
select is(pg_temp.try_as('svc_orders_app', :'sys', format(
  'with u as (update orders.bookings set settlements = ''[{"kind": "release"}]'' where id = %L returning settlements_pending) select 1 from u where settlements_pending', :'bk_1')),
  'ok:1', 'a wallet step not taken marks the booking for the sweep');

-- BOOKING_INSERT_SQL of services/order-booking-service/src/db.ts, verbatim (test/db.test.ts keeps
-- the text equal), run as svc_orders_app; its $n replaced by quoted literals, as node-postgres sends
-- them untyped (the photo keys as an array's text form).
create temp table stmt (name text primary key, sql text not null);
insert into stmt values
  ('BOOKING_SQL', $sql$select * from orders.bookings where id = $1$sql$),
  ('BOOKING_LOCK_SQL', $sql$select * from orders.bookings where id = $1 for update$sql$),
  ('BOOKING_BY_REF_SQL', $sql$select * from orders.bookings where ref = $1$sql$),
  ('BOOKING_SAVE_SQL', $sql$update orders.bookings set status = $2, summary_shown_at = $3,
  payment_expires_at = $4, hold_id = $5, updated_at = $6, slot_id = $7, settlements = $8::jsonb,
  erase_after = $9, address = $10::jsonb, notes = $11, photo_keys = $12::text[],
  final_amount_cents = $13, final_summary_hash = $14, final_quote_state = $15,
  final_revision = $16, final_extra_cents = $17, final_tax_cents = $18, final_total_cents = $19,
  final_quote_expires_at = $20, final_notes = $21, final_reminded_at = $22, final_hold_id = $23,
  final_declines = $24
  where id = $1 returning id$sql$),
  ('OPEN_BOOKINGS_SQL', $sql$select * from orders.bookings
  where (status in ('DRAFT', 'SUMMARY_SHOWN', 'AWAITING_PAYMENT', 'BOOKED', 'ON_THE_WAY',
    'STARTED', 'FINAL_QUOTE_PENDING', 'FINAL_APPROVED', 'DONE') or settlements_pending)
    and ($1::uuid is null or id > $1)
  order by id limit $2$sql$),
  ('USER_BOOKINGS_SQL', $sql$select * from orders.bookings where user_id = $1 order by id$sql$),
  ('BOOKINGS_TO_ERASE_SQL', $sql$select * from orders.bookings where erase_after <= $1
    and (address is not null or notes is not null or cardinality(photo_keys) > 0)
  order by erase_after limit $2$sql$),
  ('BOOKING_INSERT_SQL', $sql$insert into orders.bookings (id, ref, user_id, vendor_id,
  vendor_name, service_id, service_name, quote_id, slot_start, slot_end, emergency, address_id,
  address, notes, photo_keys, status, callout_fee_cents, items_tax_cents, fees_tax_cents, tax_cents,
  service_fee_cents, total_cents, commission_bps, province, summary_hash, summary_shown_at,
  payment_plan, idempotency_key, correlation_id, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::text[], $16, $17, $18,
    $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31)$sql$);
create function pg_temp.bind(p_name text, p_args text[]) returns text language plpgsql as $$
declare
  s text := (select sql from stmt where name = p_name);
begin
  for i in reverse array_length(p_args, 1)..1 loop
    s := regexp_replace(s, '\$' || i || '(?![0-9])', coalesce(quote_literal(p_args[i]), 'NULL'), 'g');
  end loop;
  return s;
end $$;
-- Its values for a booking draft of `p_user` (call-out 9900, total 11470), dated 2001.
create function pg_temp.bk_args(p_id uuid, p_user uuid, p_ref text, p_key text) returns text[]
language sql as $$
  select array[p_id::text, p_ref, p_user::text, '00000000-0000-7000-8000-0000000e0011',
    'Fix-It Ltd', '00000000-0000-7000-8000-0000000e0061', 'Leak repair', null,
    '2001-01-02T15:00:00Z', '2001-01-02T17:00:00Z', 'false', '00000000-0000-7000-8000-0000000e0071',
    '{"line1": "1 King St W", "city": "Toronto", "province": "ON", "postalCode": "M5H 1A1", "country": "CA"}',
    null, '{}', 'SUMMARY_SHOWN', '9900', '1287', '33', '1320', '250', '11470', '800', 'ON',
    repeat('c', 64), '2001-01-01T12:00:00Z', '{"walletCents": 0, "linkCents": 11470}', p_key,
    p_id::text, '2001-01-01T12:00:00Z', '2001-01-01T12:00:00Z']
$$;
select is(pg_temp.as_actor('svc_orders_app', :'as_a', pg_temp.bind('BOOKING_INSERT_SQL',
  pg_temp.bk_args('00000000-0000-7000-8000-0000000e0033', :'user_a', 'B9003', 'bk-key-3'))),
  'ok:1', 'BOOKING_INSERT_SQL: the customer inserts their booking draft');
select is(pg_temp.try_as('svc_orders_app', :'as_b', pg_temp.bind('BOOKING_INSERT_SQL',
  pg_temp.bk_args('00000000-0000-7000-8000-0000000e0034', :'user_a', 'B9004', 'bk-key-4'))),
  '42501', 'BOOKING_INSERT_SQL: not for another customer');
select is(pg_temp.try_as('svc_orders_app', :'as_b', pg_temp.bind('BOOKING_INSERT_SQL',
  pg_temp.bk_args('00000000-0000-7000-8000-0000000e0035', :'user_b', 'B9003', 'bk-key-5'))),
  '23505', 'a booking ref another customer holds is refused though unseen (the store draws again)');
select is(pg_temp.try_as('svc_orders_app', :'as_a', pg_temp.bind('BOOKING_INSERT_SQL',
  pg_temp.bk_args('00000000-0000-7000-8000-0000000e0036', :'user_a', 'B9006', 'bk-key-3'))),
  '23505', 'a key already used is refused (IDEMPOTENCY_KEY_REUSED)');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format('select 1 from (%s) q where id = %L',
  pg_temp.bind('USER_BOOKINGS_SQL', array[:'user_a']), '00000000-0000-7000-8000-0000000e0033')),
  'ok:1', 'USER_BOOKINGS_SQL: the erasure sees a customer''s booking as system');
select is(pg_temp.as_actor('svc_orders_app', :'as_b', format('select 1 from (%s) q',
  pg_temp.bind('USER_BOOKINGS_SQL', array[:'user_a']))),
  'ok:0', 'USER_BOOKINGS_SQL: not another customer''s');

-- The booking's reads, its save and the sweep's list (requestBookingConfirmation, the mark, expiry).
\set bk_3 00000000-0000-7000-8000-0000000e0033
select is(pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.bind('BOOKING_SQL', array[:'bk_3'])),
  'ok:1', 'BOOKING_SQL: system reads a booking');
select is(pg_temp.as_actor('svc_orders_app', :'as_b', pg_temp.bind('BOOKING_SQL', array[:'bk_3'])),
  'ok:0', 'BOOKING_SQL: not another customer''s');
select is(pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.bind('BOOKING_LOCK_SQL', array[:'bk_3'])),
  'ok:1', 'BOOKING_LOCK_SQL: system locks it');
select is(pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.bind('BOOKING_BY_REF_SQL', array['B9003'])),
  'ok:1', 'BOOKING_BY_REF_SQL: found by its B ref');
select is(pg_temp.try_as('svc_orders_app', :'as_b', pg_temp.bind('BOOKING_SAVE_SQL',
  array[:'bk_3', 'EXPIRED', '2001-01-01T12:05:00Z', null, null, '2001-01-01T12:05:00Z', null, '[]',
    null, null, null, '{}',
    null, null, null, null, null, null, null, null, null, null, null, '0'])),
  'ok:0', 'BOOKING_SAVE_SQL: another customer changes nothing');
select is(pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.bind('BOOKING_SAVE_SQL',
  array[:'bk_3', 'AWAITING_PAYMENT', '2001-01-01T12:05:00Z', '2001-01-01T12:36:00Z', null,
    '2001-01-01T12:05:00Z', '00000000-0000-7000-8000-0000000e00f7', '[]', null,
    '{"line1": "1 King St W", "city": "Toronto", "province": "ON", "postalCode": "M5H 1A1", "country": "CA"}',
    null, '{}',
    null, null, null, null, null, null, null, null, null, null, null, '0'])),
  'ok:1', 'BOOKING_SAVE_SQL: system moves it to AWAITING_PAYMENT with its link''s expiry');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format('select 1 from (%s) q where id = %L',
  pg_temp.bind('OPEN_BOOKINGS_SQL', array[null, '1000']), :'bk_3')),
  'ok:1', 'OPEN_BOOKINGS_SQL: the sweep sees a booking awaiting payment');
select is(pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.bind('BOOKING_SAVE_SQL',
  array[:'bk_3', 'EXPIRED', '2001-01-01T12:05:00Z', '2001-01-01T12:36:00Z', null,
    '2001-01-01T12:40:00Z', '00000000-0000-7000-8000-0000000e00f7', '[]', null,
    '{"line1": "1 King St W", "city": "Toronto", "province": "ON", "postalCode": "M5H 1A1", "country": "CA"}',
    null, '{}',
    null, null, null, null, null, null, null, null, null, null, null, '0'])),
  'ok:1', 'BOOKING_SAVE_SQL: expired');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format('select 1 from (%s) q where id = %L',
  pg_temp.bind('OPEN_BOOKINGS_SQL', array[null, '1000']), :'bk_3')),
  'ok:0', 'OPEN_BOOKINGS_SQL: not an expired one with nothing left to do');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format('select 1 from (%s) q where id = %L and slot_id = %L',
  pg_temp.bind('BOOKING_SQL', array[:'bk_3']), :'bk_3', '00000000-0000-7000-8000-0000000e00f7')),
  'ok:1', 'BOOKING_SAVE_SQL: the slot held is kept');

-- The final price (order-booking C, D-184): 0033's and 0039's columns, all together.
select is(pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.bind('BOOKING_SAVE_SQL',
  array[:'bk_3', 'EXPIRED', '2001-01-01T12:05:00Z', '2001-01-01T12:36:00Z', null,
    '2001-01-01T12:40:00Z', '00000000-0000-7000-8000-0000000e00f7', '[{"key": "consume:x:1", "kind": "consume"}]', null,
    null, null, '{}',
    '15000', repeat('a', 64), 'declined', '1', '5712', '1830', '17080', '2001-01-02T12:40:00Z',
    'Replaced the valve', '2001-01-02T00:40:00Z', null, '1'])),
  'ok:1', 'BOOKING_SAVE_SQL: a declined final price and its consume step');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format(
  'select 1 from (%s) q where id = %L and final_revision = 1 and final_declines = 1 and final_extra_cents = 5712',
  pg_temp.bind('BOOKING_SQL', array[:'bk_3']), :'bk_3')),
  'ok:1', 'BOOKING_SAVE_SQL: the final price read back');

-- A refund still to take keeps an ended booking on the sweep's list (D-173).
select is(pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.bind('BOOKING_SAVE_SQL',
  array[:'bk_3', 'EXPIRED', '2001-01-01T12:05:00Z', '2001-01-01T12:36:00Z', null,
    '2001-01-01T12:41:00Z', '00000000-0000-7000-8000-0000000e00f7',
    '[{"key": "k:late:link", "kind": "refund", "amountCents": 11470, "reasonKind": "customer_cancelled", "reason": "payment after the booking closed"}]',
    '2001-05-01T00:00:00Z',
    '{"line1": "1 King St W", "city": "Toronto", "province": "ON", "postalCode": "M5H 1A1", "country": "CA"}',
    null, '{}',
    null, null, null, null, null, null, null, null, null, null, null, '0'])),
  'ok:1', 'BOOKING_SAVE_SQL: a refund to take and an erasure date');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format('select 1 from (%s) q where id = %L',
  pg_temp.bind('OPEN_BOOKINGS_SQL', array[null, '1000']), :'bk_3')),
  'ok:1', 'OPEN_BOOKINGS_SQL: an ended booking with a wallet step not taken');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format('select 1 from (%s) q where id = %L',
  pg_temp.bind('BOOKINGS_TO_ERASE_SQL', array['2001-04-30T00:00:00Z', '100']), :'bk_3')),
  'ok:0', 'BOOKINGS_TO_ERASE_SQL: not before its erasure date');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format('select 1 from (%s) q where id = %L',
  pg_temp.bind('BOOKINGS_TO_ERASE_SQL', array['2001-05-01T00:00:00Z', '100']), :'bk_3')),
  'ok:1', 'BOOKINGS_TO_ERASE_SQL: from its erasure date, while it holds a snapshot');
select is(pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.bind('BOOKING_SAVE_SQL',
  array[:'bk_3', 'EXPIRED', '2001-01-01T12:05:00Z', '2001-01-01T12:36:00Z', null,
    '2001-01-01T12:42:00Z', '00000000-0000-7000-8000-0000000e00f7', '[]', '2001-05-01T00:00:00Z',
    null, null, '{}',
    null, null, null, null, null, null, null, null, null, null, null, '0'])),
  'ok:1', 'BOOKING_SAVE_SQL: the snapshot erased');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format('select 1 from (%s) q where id = %L',
  pg_temp.bind('BOOKINGS_TO_ERASE_SQL', array['2001-06-01T00:00:00Z', '100']), :'bk_3')),
  'ok:0', 'BOOKINGS_TO_ERASE_SQL: not once erased');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format('select 1 from (%s) q where id = %L',
  pg_temp.bind('OPEN_BOOKINGS_SQL', array[null, '1000']), :'bk_3')),
  'ok:0', 'OPEN_BOOKINGS_SQL: not once nothing is left to do');

select is((select array_agg(conname::text order by conname) from pg_constraint
  where conrelid = 'orders.bookings'::regclass and contype in ('p', 'u')),
  array['bookings_idempotency_key_key', 'bookings_pkey', 'bookings_ref_key'],
  'the unique constraints src/db.ts tells apart by name');

select * from finish();
