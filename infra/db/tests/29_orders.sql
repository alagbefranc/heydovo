-- order-booking-service, step 13 (0029): the orders schema's tables. Shape, RLS (docs/RLS_POLICIES.md,
-- "Two-party table" and the orders rows), who can reach the tables, and the constraints the service
-- relies on (amounts that add up, a payment plan never split, the pickup code's hash only at the
-- counter, append-only history). Every row is added by this test and rolled back with it, and every
-- assertion is filtered to those rows, so it can run on a database in use (--existing).
\ir helpers.psql
select plan(48);

\set user_a 00000000-0000-7000-8000-0000000d0001
\set user_b 00000000-0000-7000-8000-0000000d0002
\set vendor_a 00000000-0000-7000-8000-0000000d0011
\set vendor_b 00000000-0000-7000-8000-0000000d0012
\set loc 00000000-0000-7000-8000-0000000d0021
\set order_1 00000000-0000-7000-8000-0000000d0031
\set order_2 00000000-0000-7000-8000-0000000d0032
\set item_1 00000000-0000-7000-8000-0000000d0041
\set staff 00000000-0000-7000-8000-0000000d0051

\set sys '{"actor_kind": "system"}'
select format('{"actor_kind": "user", "user_id": "%s"}', :'user_a') as as_a \gset
select format('{"actor_kind": "user", "user_id": "%s"}', :'user_b') as as_b \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_status": "approved"}', :'vendor_a') as va \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_status": "paused"}', :'vendor_a') as va_paused \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_status": "under_review"}', :'vendor_a') as va_review \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_status": "approved"}', :'vendor_b') as vb \gset
\set support '{"actor_kind": "staff", "staff_role": "support"}'
\set finance '{"actor_kind": "staff", "staff_role": "finance"}'
\set nobody '{}'

-- An order's insert, with the columns a test changes as parameters.
create function pg_temp.order_sql(p_id uuid, p_user uuid, p_ref text, p_extra text default '',
  p_values text default '') returns text language sql as $$
  select format($f$insert into orders.orders (id, ref, user_id, vendor_id, vendor_name, location_id,
    fulfilment, status, items_subtotal_cents, items_tax_cents, fees_tax_cents, tax_cents,
    delivery_fee_cents, delivery_fee_tax_cents, service_fee_cents, total_cents, commission_bps,
    province, summary_hash, summary_shown_at, payment_plan, idempotency_key, correlation_id%s)
    values (%L, %L, %L, %L, 'Mama''s Kitchen', %L, 'delivery', 'SUMMARY_SHOWN', 1997, 24, 126,
    150, 800, 96, 250, 3197, 500, 'MB', repeat('a', 64), now(),
    '{"walletCents": 3197, "linkCents": 0}', %L, %L%s)$f$,
    p_extra, p_id, p_ref, p_user, '00000000-0000-7000-8000-0000000d0011',
    '00000000-0000-7000-8000-0000000d0021', 'test-key-' || p_id, p_id, p_values)
$$;

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'orders' and c.relname in ('orders', 'order_items', 'status_events', 'idempotency')
     and c.relrowsecurity and c.relforcerowsecurity),
  4, 'every orders table enables and forces row level security');
select is(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'orders' and c.relname in ('orders', 'order_items', 'status_events', 'idempotency')
     and pg_get_userbyid(c.relowner) = 'svc_orders_owner'),
  4, 'svc_orders_owner owns them, not the runtime role');
select ok(not has_table_privilege('svc_orders_app', 'orders.orders', 'delete'),
  'orders are never deleted');
select ok(not has_table_privilege('svc_orders_app', 'orders.status_events', 'update')
  and not has_table_privilege('svc_orders_app', 'orders.status_events', 'delete'),
  'status_events is append-only');
select ok(not has_table_privilege('svc_orders_app', 'orders.idempotency', 'update'),
  'a keyed answer is never changed');
select ok(not has_table_privilege('svc_user_app', 'orders.orders', 'select'),
  'another service''s role cannot read orders');
select ok(not has_column_privilege('svc_orders_app', 'orders.orders', 'pickup_code_hash', 'references'),
  'the runtime role has no REFERENCES');
select is((select count(*)::int from information_schema.columns
  where table_schema = 'orders' and column_name ~ 'pickup_code' and column_name <> 'pickup_code_hash'
    and column_name <> 'pickup_code_tries'),
  0, 'no column holds a pickup code in clear (§16)');

-- Inserts and RLS --------------------------------------------------------------------------------
select is(pg_temp.as_actor('svc_orders_app', :'nobody', pg_temp.order_sql(:'order_1', :'user_a', 'D9001')),
  '42501', 'no context: no insert');
select is(pg_temp.as_actor('svc_orders_app', :'as_b', pg_temp.order_sql(:'order_1', :'user_a', 'D9001')),
  '42501', 'a customer cannot insert another customer''s order');
select is(pg_temp.as_actor('svc_orders_app', :'va', pg_temp.order_sql(:'order_1', :'user_a', 'D9001')),
  '42501', 'a vendor cannot insert an order');
select is(pg_temp.as_actor('svc_orders_app', :'as_a', pg_temp.order_sql(:'order_1', :'user_a', 'D9001')),
  'ok:1', 'the customer inserts their own draft');
select is(pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.order_sql(:'order_2', :'user_b', 'P9002')),
  'ok:1', 'system inserts');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format(
  'insert into orders.order_items (id, order_id, product_id, name_snapshot, qty, unit_price_cents,
   tax_category, tax_cents, position) values (%L, %L, %L, ''Palm oil'', 2, 899, ''grocery'', 0, 0)',
  :'item_1', :'order_1', :'item_1')), 'ok:1', 'a line is added');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind) values (''order'', %L, ''DRAFT'', ''system'')',
  :'order_1')), 'ok:1', 'a status event is added');

select is(pg_temp.as_actor('svc_orders_app', :'nobody', format('select 1 from orders.orders where id in (%L, %L)', :'order_1', :'order_2')),
  'ok:0', 'no context: no rows');
select is(pg_temp.as_actor('svc_orders_app', :'as_a', format('select 1 from orders.orders where id in (%L, %L)', :'order_1', :'order_2')),
  'ok:1', 'customer A sees only their own order');
select is(pg_temp.as_actor('svc_orders_app', :'as_b', format('select 1 from orders.order_items where order_id = %L', :'order_1')),
  'ok:0', 'customer B cannot see A''s lines');
select is(pg_temp.as_actor('svc_orders_app', :'as_b', format('select 1 from orders.status_events where ref_id = %L', :'order_1')),
  'ok:0', 'customer B cannot see A''s history');
select is(pg_temp.as_actor('svc_orders_app', :'va', format('select 1 from orders.orders where id in (%L, %L)', :'order_1', :'order_2')),
  'ok:2', 'the approved vendor sees its orders');
select is(pg_temp.as_actor('svc_orders_app', :'va_paused', format('select 1 from orders.order_items where order_id = %L', :'order_1')),
  'ok:1', 'a paused vendor still reads its orders (D-047)');
select is(pg_temp.as_actor('svc_orders_app', :'va_review', format('select 1 from orders.orders where id = %L', :'order_1')),
  'ok:0', 'an applicant sees no orders');
select is(pg_temp.as_actor('svc_orders_app', :'vb', format('select 1 from orders.orders where id = %L', :'order_1')),
  'ok:0', 'vendor B cannot see vendor A''s orders');
select is(pg_temp.as_actor('svc_orders_app', :'support', format('select 1 from orders.orders where id = %L', :'order_1')),
  'ok:1', 'support reads orders');

-- Updates ----------------------------------------------------------------------------------------
select is(pg_temp.try_as('svc_orders_app', :'va_paused', format('update orders.orders set status = ''ACCEPTED'' where id = %L', :'order_1')),
  'ok:0', 'a paused vendor changes nothing');
select is(pg_temp.try_as('svc_orders_app', :'vb', format('update orders.orders set status = ''ACCEPTED'' where id = %L', :'order_1')),
  'ok:0', 'vendor B cannot change vendor A''s order');
select is(pg_temp.try_as('svc_orders_app', :'va', format('update orders.orders set status = ''ACCEPTED'' where id = %L', :'order_1')),
  'ok:1', 'the approved vendor updates its order');
select is(pg_temp.try_as('svc_orders_app', :'va', format('update orders.orders set vendor_id = %L where id = %L', :'vendor_b', :'order_1')),
  '42501', 'an order cannot be moved to another vendor (WITH CHECK)');
select is(pg_temp.try_as('svc_orders_app', :'as_a', format('update orders.orders set user_id = %L where id = %L', :'user_b', :'order_1')),
  '42501', 'an order cannot be moved to another customer');
select is(pg_temp.try_as('svc_orders_app', :'finance', format('update orders.orders set status = ''CANCELLED'' where id = %L', :'order_1')),
  'ok:0', 'finance reads but does not change orders');
select is(pg_temp.try_as('svc_orders_app', :'sys', format('delete from orders.orders where id = %L', :'order_1')),
  '42501', 'orders cannot be deleted');
select is(pg_temp.try_as('svc_orders_app', :'sys', format('update orders.status_events set reason = ''x'' where ref_id = %L', :'order_1')),
  '42501', 'history cannot be changed');
select is(pg_temp.try_as('svc_orders_app', :'as_a', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind) values (''order'', %L, ''CANCELLED'', ''system'')',
  :'order_1')), '42501', 'a customer cannot record a change as the system');
select is(pg_temp.try_as('svc_orders_app', :'va', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind) values (''order'', %L, ''COMPLETED'', ''system'')',
  :'order_1')), '42501', 'a vendor cannot record a change as the system (the service moves it as system)');
select is(pg_temp.try_as('svc_orders_app', :'va', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind, staff_id, via) values (''order'', %L, ''ACCEPTED'', ''vendor'', %L, ''sms'')',
  :'order_1', :'staff')), 'ok:1', 'a vendor records its own action, with staff and door');
select is(pg_temp.try_as('svc_orders_app', :'va', format(
  'insert into orders.status_events (ref_type, ref_id, to_status, actor_kind) values (''order'', %L, ''ACCEPTED'', ''vendor'')',
  :'order_1')), '23514', 'a vendor action without its staff member and door is refused (§17)');
select is(pg_temp.as_actor('svc_orders_app', :'as_a', 'select 1 from orders.idempotency'),
  'ok:0', 'keyed answers are system only');

-- Constraints ------------------------------------------------------------------------------------
select is(pg_temp.try_as('svc_orders_app', :'sys', format('update orders.orders set total_cents = 3198 where id = %L', :'order_1')),
  '23514', 'a total that does not add up is refused');
select is(pg_temp.try_as('svc_orders_app', :'sys', format('update orders.orders set tax_cents = 151 where id = %L', :'order_1')),
  '23514', 'tax must be items tax plus fees tax');
select is(pg_temp.try_as('svc_orders_app', :'sys', format(
  'update orders.orders set payment_plan = ''{"walletCents": 1000, "linkCents": 2197}'' where id = %L', :'order_1')),
  '23514', 'a split payment plan is refused (D-089 item 4)');
select is(pg_temp.try_as('svc_orders_app', :'sys', format(
  'update orders.orders set pickup_code_hash = repeat(''b'', 64) where id = %L', :'order_1')),
  '23514', 'a pickup code hash outside READY_FOR_PICKUP is refused');
select is(pg_temp.try_as('svc_orders_app', :'sys', format(
  'update orders.orders set status = ''READY_FOR_PICKUP'', pickup_code_hash = ''K7P2QX'' where id = %L', :'order_1')),
  '23514', 'a pickup code in clear is refused (only its SHA-256)');
select is(pg_temp.try_as('svc_orders_app', :'sys', format(
  'update orders.orders set fulfilment = ''pickup'' where id = %L', :'order_1')),
  '23514', 'a pickup order with a delivery fee is refused');
select is(pg_temp.try_as('svc_orders_app', :'sys', format(
  'update orders.orders set status = ''SHIPPED'' where id = %L', :'order_1')),
  '23514', 'a status outside the machine is refused');
select is(pg_temp.try_as('svc_orders_app', :'sys', format(
  'update orders.orders set paid_by_link = true, hold_id = %L where id = %L', :'item_1', :'order_1')),
  'ok:1', 'a link-paid order records its link payment''s hold (§6)');
select is(pg_temp.try_as('svc_orders_app', :'sys', pg_temp.order_sql(:'item_1', :'user_a', 'D9001')),
  '23505', 'a ref is unique');

select is(pg_temp.try_as('svc_orders_app', :'sys', format(
  'update orders.orders set erase_after = now(), dropoff = null where id = %L', :'order_1')),
  'ok:1', 'system erases a drop-off snapshot (§22)');
select has_index('orders', 'orders', 'orders_erase', 'the erasure sweep has its index');

select * from finish();
rollback;
