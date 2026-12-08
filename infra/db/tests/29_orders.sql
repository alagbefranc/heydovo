-- order-booking-service, step 13 (0029): the orders schema's tables. Shape, RLS (docs/RLS_POLICIES.md,
-- "Two-party table" and the orders rows), who can reach the tables, and the constraints the service
-- relies on (amounts that add up, a payment plan never split, the pickup code's hash only at the
-- counter, append-only history), and every statement of services/order-booking-service/src/db.ts
-- run verbatim as svc_orders_app. Every row is added by this test and rolled back with it, and every
-- assertion is filtered to those rows, so it can run on a database in use (--existing).
\ir helpers.psql
select plan(116);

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

-- The statements of services/order-booking-service/src/db.ts, verbatim (test/db.test.ts keeps them
-- equal), run as svc_orders_app with the context withActor sets. Parameters go in as untyped
-- literals, as node-postgres sends them (arrays as their text form). Rows dated 2001.
create temp table stmt (name text primary key, sql text not null);
insert into stmt values
  ('SET_ACTOR_SQL', $sql$select set_config('app.actor_kind', $1, true),
  set_config('app.user_id', $2, true), set_config('app.vendor_id', $3, true),
  set_config('app.vendor_role', $4, true), set_config('app.vendor_status', $5, true),
  set_config('app.staff_role', $6, true)$sql$),
  ('ORDER_SQL', $sql$select o.*, (select coalesce(jsonb_agg(jsonb_build_object('id', i.id,
    'productId', i.product_id, 'name', i.name_snapshot, 'qty', i.qty,
    'unitPriceCents', i.unit_price_cents, 'taxCategory', i.tax_category, 'taxCents', i.tax_cents,
    'status', i.status, 'proposedSubstituteId', i.proposed_substitute_id) order by i.position),
    '[]'::jsonb) from orders.order_items i where i.order_id = o.id and i.status <> 'removed') as lines
  from orders.orders o where o.id = $1$sql$),
  ('ORDER_LOCK_SQL', $sql$select o.*, (select coalesce(jsonb_agg(jsonb_build_object('id', i.id,
    'productId', i.product_id, 'name', i.name_snapshot, 'qty', i.qty,
    'unitPriceCents', i.unit_price_cents, 'taxCategory', i.tax_category, 'taxCents', i.tax_cents,
    'status', i.status, 'proposedSubstituteId', i.proposed_substitute_id) order by i.position),
    '[]'::jsonb) from orders.order_items i where i.order_id = o.id and i.status <> 'removed') as lines
  from orders.orders o where o.id = $1 for update of o$sql$),
  ('ORDER_BY_REF_SQL', $sql$select o.*, (select coalesce(jsonb_agg(jsonb_build_object('id', i.id,
    'productId', i.product_id, 'name', i.name_snapshot, 'qty', i.qty,
    'unitPriceCents', i.unit_price_cents, 'taxCategory', i.tax_category, 'taxCents', i.tax_cents,
    'status', i.status, 'proposedSubstituteId', i.proposed_substitute_id) order by i.position),
    '[]'::jsonb) from orders.order_items i where i.order_id = o.id and i.status <> 'removed') as lines
  from orders.orders o where o.ref = $1$sql$),
  ('VENDOR_ORDERS_SQL', $sql$select o.*, (select coalesce(jsonb_agg(jsonb_build_object('id', i.id,
    'productId', i.product_id, 'name', i.name_snapshot, 'qty', i.qty,
    'unitPriceCents', i.unit_price_cents, 'taxCategory', i.tax_category, 'taxCents', i.tax_cents,
    'status', i.status, 'proposedSubstituteId', i.proposed_substitute_id) order by i.position),
    '[]'::jsonb) from orders.order_items i where i.order_id = o.id and i.status <> 'removed') as lines
  from orders.orders o where o.vendor_id = $1
    and ($2::uuid[] is null or o.location_id = any($2::uuid[]))
    and ($3::text[] is null or o.status = any($3::text[]))
    and ($4::timestamptz is null or o.created_at >= $4::timestamptz)
    and ($5::timestamptz is null or o.created_at < $5::timestamptz)
    and ($6::uuid is null or o.id < $6::uuid)
  order by o.id desc limit $7$sql$),
  ('OPEN_ORDERS_SQL', $sql$select o.*, (select coalesce(jsonb_agg(jsonb_build_object('id', i.id,
    'productId', i.product_id, 'name', i.name_snapshot, 'qty', i.qty,
    'unitPriceCents', i.unit_price_cents, 'taxCategory', i.tax_category, 'taxCents', i.tax_cents,
    'status', i.status, 'proposedSubstituteId', i.proposed_substitute_id) order by i.position),
    '[]'::jsonb) from orders.order_items i where i.order_id = o.id and i.status <> 'removed') as lines
  from orders.orders o where (o.status in ('DRAFT', 'SUMMARY_SHOWN',
    'AWAITING_PAYMENT', 'CONFIRMED', 'ACCEPTED', 'PREPARING', 'READY', 'COURIER_ASSIGNED',
    'PICKED_UP', 'READY_FOR_PICKUP') or o.settlements_pending)
    and ($1::uuid is null or o.id > $1::uuid)
  order by o.id limit $2$sql$),
  ('USER_ORDERS_SQL', $sql$select o.*, (select coalesce(jsonb_agg(jsonb_build_object('id', i.id,
    'productId', i.product_id, 'name', i.name_snapshot, 'qty', i.qty,
    'unitPriceCents', i.unit_price_cents, 'taxCategory', i.tax_category, 'taxCents', i.tax_cents,
    'status', i.status, 'proposedSubstituteId', i.proposed_substitute_id) order by i.position),
    '[]'::jsonb) from orders.order_items i where i.order_id = o.id and i.status <> 'removed') as lines
  from orders.orders o where o.user_id = $1 order by o.id$sql$),
  ('ORDERS_TO_ERASE_SQL', $sql$select o.*, (select coalesce(jsonb_agg(jsonb_build_object('id', i.id,
    'productId', i.product_id, 'name', i.name_snapshot, 'qty', i.qty,
    'unitPriceCents', i.unit_price_cents, 'taxCategory', i.tax_category, 'taxCents', i.tax_cents,
    'status', i.status, 'proposedSubstituteId', i.proposed_substitute_id) order by i.position),
    '[]'::jsonb) from orders.order_items i where i.order_id = o.id and i.status <> 'removed') as lines
  from orders.orders o where o.erase_after <= $1
    and o.dropoff is not null
  order by o.erase_after limit $2$sql$),
  ('ORDER_INSERT_SQL', $sql$insert into orders.orders (id, ref, user_id, vendor_id, vendor_name, location_id, fulfilment, status,
  items_subtotal_cents, items_tax_cents, fees_tax_cents, tax_cents, delivery_fee_cents,
  delivery_fee_tax_cents, service_fee_cents, total_cents, commission_bps, province, summary_hash,
  summary_shown_at, payment_plan, address_id, dropoff, pickup_address, quote_id, quote_fee_cents,
  quote_expires_at, eta_at, payment_expires_at, hold_id, paid_by_link, accept_deadline, ready_at,
  delivery_id, delivery_booked_fee_cents, delivery_provider, tracking_url, courier_pending,
  booking_quote_id, over_cap, pickup_code_hash, pickup_code_tries, settlements, erase_after,
  idempotency_key, correlation_id, created_at, updated_at, saved_card, points_used)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19,
    $20, $21::jsonb, $22, $23::jsonb, $24::jsonb, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34,
    $35, $36, $37, $38, $39, $40::jsonb, $41, $42, $43::jsonb, $44, $45, $46, $47, $48, $49::jsonb,
    $50)$sql$),
  ('ORDER_SAVE_SQL', $sql$update orders.orders set ref = $2, vendor_name = $3,
  location_id = $4, fulfilment = $5, status = $6, items_subtotal_cents = $7, items_tax_cents = $8,
  fees_tax_cents = $9, tax_cents = $10, delivery_fee_cents = $11, delivery_fee_tax_cents = $12,
  service_fee_cents = $13, total_cents = $14, commission_bps = $15, province = $16,
  summary_hash = $17, summary_shown_at = $18, payment_plan = $19::jsonb, address_id = $20,
  dropoff = $21::jsonb, pickup_address = $22::jsonb, quote_id = $23, quote_fee_cents = $24,
  quote_expires_at = $25, eta_at = $26, payment_expires_at = $27, hold_id = $28,
  paid_by_link = $29, accept_deadline = $30, ready_at = $31, delivery_id = $32,
  delivery_booked_fee_cents = $33, delivery_provider = $34, tracking_url = $35,
  courier_pending = $36, booking_quote_id = $37, over_cap = $38::jsonb, pickup_code_hash = $39,
  pickup_code_tries = $40, settlements = $41::jsonb, erase_after = $42, updated_at = $43,
  saved_card = $44::jsonb, points_used = $45
  where id = $1
  returning id$sql$),
  ('LINES_UPDATE_SQL', $sql$update orders.order_items i set id = v.id,
  product_id = v.product_id, name_snapshot = v.name_snapshot, qty = v.qty,
  unit_price_cents = v.unit_price_cents, tax_category = v.tax_category, tax_cents = v.tax_cents,
  status = v.status, proposed_substitute_id = v.proposed_substitute_id
  from unnest($2::int[], $3::uuid[], $4::uuid[], $5::text[], $6::int[], $7::int[],
    $8::text[], $9::int[], $10::text[], $11::uuid[])
    as v(position, id, product_id, name_snapshot, qty, unit_price_cents, tax_category, tax_cents,
      status, proposed_substitute_id)
  where i.order_id = $1 and i.position = v.position
    and (i.id, i.product_id, i.name_snapshot, i.qty, i.unit_price_cents, i.tax_category,
      i.tax_cents, i.status, i.proposed_substitute_id) is distinct from (v.id, v.product_id,
      v.name_snapshot, v.qty, v.unit_price_cents, v.tax_category, v.tax_cents, v.status,
      v.proposed_substitute_id)$sql$),
  ('LINES_INSERT_SQL', $sql$insert into orders.order_items (order_id, position, id,
  product_id, name_snapshot, qty, unit_price_cents, tax_category, tax_cents, status,
  proposed_substitute_id)
  select $1::uuid, v.position, v.id, v.product_id, v.name_snapshot, v.qty, v.unit_price_cents,
    v.tax_category, v.tax_cents, v.status, v.proposed_substitute_id
  from unnest($2::int[], $3::uuid[], $4::uuid[], $5::text[], $6::int[], $7::int[],
    $8::text[], $9::int[], $10::text[], $11::uuid[])
    as v(position, id, product_id, name_snapshot, qty, unit_price_cents, tax_category, tax_cents,
      status, proposed_substitute_id)
  where not exists (select 1 from orders.order_items i where i.order_id = $1::uuid
    and i.position = v.position)$sql$),
  ('LINES_REMOVE_SQL', $sql$update orders.order_items set status = 'removed',
  proposed_substitute_id = null
  where order_id = $1 and position >= $2 and status <> 'removed'$sql$),
  ('STATUS_EVENT_INSERT_SQL', $sql$insert into orders.status_events (ref_type, ref_id,
  from_status, to_status, actor_kind, staff_id, via, reason, at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9)$sql$),
  ('STATUS_EVENTS_SQL', $sql$select ref_type, ref_id, from_status, to_status, actor_kind,
  staff_id, via, reason, at from orders.status_events
  where ref_type = $1 and ref_id = $2 order by id$sql$),
  ('KEY_LOCK_SQL', $sql$select pg_advisory_xact_lock(hashtextextended($1, 0))$sql$),
  ('KEYED_SQL', $sql$select request_hash, response, created_at from orders.idempotency
  where method = $1 and idempotency_key = $2$sql$),
  ('KEYED_INSERT_SQL', $sql$insert into orders.idempotency (method, idempotency_key,
  request_hash, response, created_at) values ($1, $2, $3, $4::jsonb, $5)$sql$),
  ('KEYED_DELETE_SQL', $sql$delete from orders.idempotency
  where (method, idempotency_key) in (select method, idempotency_key from orders.idempotency
    where created_at < $1 order by created_at limit $2)
  returning method$sql$),
  ('KEYED_LINK_DELETE_SQL', $sql$delete from orders.idempotency
  where (method, idempotency_key) in (select method, idempotency_key from orders.idempotency
    where method in ('requestConfirmation', 'requestBookingConfirmation',
      'requestExtraConfirmation')
      and ((response ->> 'pinLinkUrl') is not null or (response ->> 'payLinkUrl') is not null)
      and created_at < $1 order by created_at limit $2)
  returning method$sql$),
  ('LEASE_EXPIRED_DELETE_SQL', $sql$delete from orders.idempotency
  where method = $1 and idempotency_key = $2 and method ~ '^mintLease'
    and (response ->> 'until')::timestamptz <= statement_timestamp()$sql$),
  ('LEASE_INSERT_SQL', $sql$insert into orders.idempotency (method, idempotency_key,
  request_hash, response, created_at)
  values ($1, $2, $3, jsonb_build_object('until',
    statement_timestamp() + make_interval(secs => $4::double precision / 1000)),
    statement_timestamp())
  on conflict (method, idempotency_key) do nothing
  returning method$sql$),
  ('LEASE_RELEASE_SQL', $sql$delete from orders.idempotency
  where method = $1 and idempotency_key = $2 and request_hash = $3 and method ~ '^mintLease'
  returning method$sql$),
  ('PROCESSED_SQL', $sql$select event_id from orders.processed_events where event_id = $1$sql$);
create function pg_temp.s(p_name text) returns text language sql as
  $$ select sql from stmt where name = p_name $$;

-- Runs `p_sql` as svc_orders_app with the context `p_ctx` (as_actor's keys), its $n replaced by
-- the n-th of `p_args` as a quoted literal (NULL for null). Returns the rows as a JSON array for a
-- select or RETURNING, otherwise the number of rows changed, or the error's SQLSTATE as a string.
create function pg_temp.m(p_sql text, p_ctx jsonb, p_args text[] default '{}') returns jsonb
language plpgsql as $$
declare
  s text := p_sql;
  i int;
  n bigint;
  k text;
  out jsonb;
begin
  for i in reverse coalesce(array_length(p_args, 1), 0)..1 loop
    s := regexp_replace(s, '\$' || i || '(?![0-9])', coalesce(quote_literal(p_args[i]), 'NULL'), 'g');
  end loop;
  begin
    set local role svc_orders_app;
    foreach k in array array['actor_kind', 'user_id', 'vendor_id', 'vendor_role',
                             'vendor_status', 'staff_role'] loop
      perform set_config('app.' || k, coalesce(p_ctx ->> k, ''), true);
    end loop;
    if s ~* '^\s*select' or s ~* '\mreturning\M' then
      execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', s)
        into out;
    else
      execute s;
      get diagnostics n = row_count;
      out := to_jsonb(n);
    end if;
  exception when others then
    out := to_jsonb(sqlstate::text);
  end;
  reset role;
  foreach k in array array['actor_kind', 'user_id', 'vendor_id', 'vendor_role',
                           'vendor_status', 'staff_role'] loop
    perform set_config('app.' || k, '', true);
  end loop;
  return out;
end
$$;

\set o_a 00000000-0000-7000-8000-0000000d1031
\set o_b 00000000-0000-7000-8000-0000000d1032
\set l_1 00000000-0000-7000-8000-0000000d1041
\set l_2 00000000-0000-7000-8000-0000000d1042
\set loc_b 00000000-0000-7000-8000-0000000d1022
\set evt 00000000-0000-7000-8000-0000000d1061
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "staff", "vendor_status": "approved"}', :'vendor_a') as vas \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "staff", "vendor_status": "paused"}', :'vendor_a') as vas_paused \gset

-- ORDER_INSERT_SQL's values for a delivery draft (ORDER_COLUMNS order), dated 2001.
create function pg_temp.ins(p_id uuid, p_user uuid, p_ref text) returns text[] language sql as $$
  select array[p_id::text, p_ref, p_user::text, '00000000-0000-7000-8000-0000000d0011',
    'Mama''s Kitchen', '00000000-0000-7000-8000-0000000d0021', 'delivery', 'SUMMARY_SHOWN',
    '1997', '24', '126', '150', '800', '96', '250', '3197', '500', 'MB', repeat('a', 64),
    '2001-01-01T12:00:00Z', '{"walletCents": 3197, "linkCents": 0}', null,
    '{"line1": "100 Main St", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 1A1", "country": "CA"}',
    '{"line1": "200 Portage Ave", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 0B1", "country": "CA"}',
    null, null, null, null, null, null, 'false', null, null, null, null, null, null, 'false', null,
    null, null, '0', '[]', null, 'test-key-' || p_id, p_id::text, '2001-01-01T12:00:00Z',
    '2001-01-01T12:00:00Z', null, '0']
$$;
-- ORDER_SAVE_SQL's values: the draft above, with a status and an erase_after.
create function pg_temp.save(p_id uuid, p_ref text, p_status text, p_erase text default null)
returns text[] language sql as $$
  select array[p_id::text, p_ref, 'Mama''s Kitchen', '00000000-0000-7000-8000-0000000d0021',
    'delivery', p_status, '1997', '24', '126', '150', '800', '96', '250', '3197', '500', 'MB',
    repeat('a', 64), '2001-01-01T12:00:00Z', '{"walletCents": 3197, "linkCents": 0}', null,
    '{"line1": "100 Main St", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 1A1", "country": "CA"}',
    '{"line1": "200 Portage Ave", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 0B1", "country": "CA"}',
    null, null, null, null, null, null, 'false', null, null, null, null, null, null, 'false', null,
    null, null, '0', '[{"key": "k1", "kind": "compensate", "amountCents": 5, "done": true}]',
    p_erase, '2001-01-01T12:05:00Z', null, '0']
$$;
-- LINES_*'s values: two lines, the first with `p_qty`.
create function pg_temp.lines(p_order uuid, p_qty int) returns text[] language sql as $$
  select array[p_order::text, '{0,1}',
    '{00000000-0000-7000-8000-0000000d1041,00000000-0000-7000-8000-0000000d1042}',
    '{00000000-0000-7000-8000-0000000d1051,00000000-0000-7000-8000-0000000d1052}',
    '{"Palm oil","Plantain chips"}', '{' || p_qty || ',1}', '{899,199}', '{grocery,prepared_food}',
    '{0,24}', '{ok,ok}', '{NULL,NULL}']
$$;

select is(jsonb_typeof(pg_temp.m(pg_temp.s('SET_ACTOR_SQL'), :'nobody',
  array['user', :'user_a', '', '', '', ''])), 'array', 'SET_ACTOR_SQL runs as svc_orders_app');
select is(pg_temp.m(pg_temp.s('ORDER_INSERT_SQL'), :'as_a', pg_temp.ins(:'o_a', :'user_a', 'D900101')),
  '1'::jsonb, 'ORDER_INSERT_SQL: the customer inserts their draft');
select is(pg_temp.m(pg_temp.s('ORDER_INSERT_SQL'), :'as_b', pg_temp.ins(:'o_b', :'user_b', 'D900101')),
  '"23505"'::jsonb, 'a ref another customer holds is refused though unseen (the store retries)');
select is(pg_temp.m(pg_temp.s('LINES_INSERT_SQL'), :'as_a', pg_temp.lines(:'o_a', 2)),
  '2'::jsonb, 'LINES_INSERT_SQL adds the lines');
select is(pg_temp.m(pg_temp.s('LINES_INSERT_SQL'), :'as_a', pg_temp.lines(:'o_a', 3)),
  '0'::jsonb, 'LINES_INSERT_SQL skips positions already there');
select is(pg_temp.m(pg_temp.s('ORDER_SQL'), :'as_a', array[:'o_a']) -> 0 -> 'lines' -> 1 ->> 'name',
  'Plantain chips', 'ORDER_SQL reads the order with its lines in order');
select is(pg_temp.m(pg_temp.s('ORDER_SQL'), :'as_b', array[:'o_a']), '[]'::jsonb,
  'ORDER_SQL: another customer sees nothing');
select is(pg_temp.m(pg_temp.s('ORDER_LOCK_SQL'), :'sys', array[:'o_a']) -> 0 ->> 'status',
  'SUMMARY_SHOWN', 'ORDER_LOCK_SQL reads it under a lock');
select is(pg_temp.m(pg_temp.s('ORDER_BY_REF_SQL'), :'vas', array['D900101']) -> 0 ->> 'id',
  :'o_a', 'ORDER_BY_REF_SQL: the vendor finds its order by ref');
select is(pg_temp.m(pg_temp.s('OPEN_ORDERS_SQL'), :'sys', array['00000000-0000-7000-8000-0000000d1030', '10']) @> format('[{"id": "%s"}]', :'o_a')::jsonb,
  true, 'OPEN_ORDERS_SQL finds an open order, by id after the one given');
select is(pg_temp.m(pg_temp.s('LINES_UPDATE_SQL'), :'as_a', pg_temp.lines(:'o_a', 3)),
  '1'::jsonb, 'LINES_UPDATE_SQL changes only the line that changed');
select is(pg_temp.m(pg_temp.s('LINES_UPDATE_SQL'), :'as_a', array[:'o_a', '{0,1}',
    '{00000000-0000-7000-8000-0000000d1042,00000000-0000-7000-8000-0000000d1041}',
    '{00000000-0000-7000-8000-0000000d1052,00000000-0000-7000-8000-0000000d1051}',
    '{"Plantain chips","Palm oil"}', '{1,3}', '{199,899}', '{prepared_food,grocery}', '{24,0}',
    '{ok,ok}', '{NULL,NULL}']),
  '2'::jsonb, 'LINES_UPDATE_SQL swaps two kept lines in one statement (the line key is deferred)');
select lives_ok('set constraints orders.order_items_pkey immediate',
  'and the swapped lines'' keys hold when checked (as at commit)');
set constraints orders.order_items_pkey deferred;
select is(pg_temp.m(pg_temp.s('LINES_REMOVE_SQL'), :'as_a', array[:'o_a', '1']),
  '1'::jsonb, 'LINES_REMOVE_SQL marks the positions past the list removed');
select is(jsonb_array_length(pg_temp.m(pg_temp.s('ORDER_SQL'), :'sys', array[:'o_a']) -> 0 -> 'lines'),
  1, 'a removed line is never read');
select is((select settlements_pending from orders.orders where id = :'o_a'), false,
  'no wallet step: not pending');
select is(pg_temp.m('update orders.orders set settlements = ''[{"key": "k", "kind": "compensate", "amountCents": 5}, {"key": "j", "kind": "release", "done": true}]'' where id = $1 returning settlements_pending', :'sys', array[:'o_a']) -> 0 ->> 'settlements_pending',
  'true', 'a step without done: true makes the order pending for the sweep (generated column)');
select has_index('orders', 'orders', 'orders_sweep', 'the sweep reads open or pending orders by index');
select is(pg_temp.m(pg_temp.s('ORDER_SAVE_SQL'), :'vas_paused', pg_temp.save(:'o_a', 'D900101', 'CONFIRMED')),
  '[]'::jsonb, 'ORDER_SAVE_SQL: a paused vendor changes nothing (the store refuses a save of no row)');
select is(pg_temp.m(pg_temp.s('ORDER_SAVE_SQL'), :'sys', pg_temp.save(:'o_a', 'D900101', 'COMPLETED', '2001-02-01T00:00:00Z')) -> 0 ->> 'id',
  :'o_a', 'ORDER_SAVE_SQL saves every mutable field');
-- Step 6 (0037): a PIN plan's card as the summary names it, and the points the PIN approved.
select is(pg_temp.m(pg_temp.s('ORDER_SAVE_SQL'), :'sys',
  (pg_temp.save(:'o_a', 'D900101', 'COMPLETED', '2001-02-01T00:00:00Z'))[1:43]
    || array['{"cardId": "00000000-0000-7000-8000-0000000d1071", "brand": "Visa", "last4": "4242"}', '2'])
  -> 0 ->> 'id', :'o_a', 'ORDER_SAVE_SQL saves a PIN plan''s card and its points (0037)');
select is((select saved_card ->> 'last4' || ':' || points_used from orders.orders where id = :'o_a'),
  '4242:2', 'the card and the points are kept as saved');
select is(pg_temp.m('update orders.orders set points_used = 4 where id = $1 returning id', :'sys',
  array[:'o_a']), '"23514"'::jsonb, 'at most 3 points (D-089 item 5)');
select is(pg_temp.m('update orders.orders set saved_card = ''{"cardId": "pm_123", "brand": "Visa", "last4": "4242"}'' where id = $1 returning id', :'sys',
  array[:'o_a']), '"23514"'::jsonb, 'a card is named by the Vault''s id, never Stripe''s');
select is(pg_temp.m('update orders.orders set saved_card = ''{"cardId": "00000000-0000-7000-8000-0000000d1071", "brand": "Visa", "last4": "42a2"}'' where id = $1 returning id', :'sys',
  array[:'o_a']), '"23514"'::jsonb, 'last 4 is four digits');
select is(pg_temp.m('update orders.orders set payment_plan = ''{"walletCents": 0, "linkCents": 3197}'', points_used = 0 where id = $1 returning id', :'sys',
  array[:'o_a']), '"23514"'::jsonb, 'a card only with a PIN plan, never a payment link (orders_card_on_pin_plan)');
select is(pg_temp.m('update orders.orders set payment_plan = ''{"walletCents": 0, "linkCents": 3197}'', saved_card = null where id = $1 returning id', :'sys',
  array[:'o_a']), '"23514"'::jsonb, 'points only with a PIN plan, never a payment link (orders_points_on_pin_plan)');
select is(pg_temp.m(pg_temp.s('VENDOR_ORDERS_SQL'), :'vas', array[:'vendor_a', '{' || :'loc' || '}',
  '{COMPLETED}', '2001-01-01T00:00:00Z', '2001-01-02T00:00:00Z', null, '50']) -> 0 ->> 'id',
  :'o_a', 'VENDOR_ORDERS_SQL lists by location, status and date');
select is(pg_temp.m(pg_temp.s('VENDOR_ORDERS_SQL'), :'vas', array[:'vendor_a', '{' || :'loc_b' || '}',
  null, null, null, null, '50']), '[]'::jsonb, 'VENDOR_ORDERS_SQL: another location''s list is empty');
select is(pg_temp.m(pg_temp.s('OPEN_ORDERS_SQL'), :'sys', array['00000000-0000-7000-8000-0000000d1030', '10']) @> format('[{"id": "%s"}]', :'o_a')::jsonb,
  false, 'OPEN_ORDERS_SQL: a completed order with its steps done is not open');
select is(pg_temp.m(pg_temp.s('USER_ORDERS_SQL'), :'sys', array[:'user_a']) @> format('[{"id": "%s"}]', :'o_a')::jsonb,
  true, 'USER_ORDERS_SQL finds the user''s orders');
select is(pg_temp.m(pg_temp.s('ORDERS_TO_ERASE_SQL'), :'sys', array['2001-03-01T00:00:00Z', '1000']) @> format('[{"id": "%s"}]', :'o_a')::jsonb,
  true, 'ORDERS_TO_ERASE_SQL finds an order past its erase_after with a snapshot');
select is(pg_temp.m(pg_temp.s('STATUS_EVENT_INSERT_SQL'), :'vas', array['order', :'o_a', 'READY',
  'COMPLETED', 'vendor', :'staff', 'sms', null, '2001-01-01T12:05:00Z']),
  '1'::jsonb, 'STATUS_EVENT_INSERT_SQL: the vendor records its own change');
select is(pg_temp.m(pg_temp.s('STATUS_EVENT_INSERT_SQL'), :'as_a', array['order', :'o_a', 'READY',
  'CANCELLED', 'system', null, null, null, '2001-01-01T12:05:00Z']),
  '"42501"'::jsonb, 'STATUS_EVENT_INSERT_SQL: a customer cannot record a system change');
select is(pg_temp.m(pg_temp.s('STATUS_EVENTS_SQL'), :'as_a', array['order', :'o_a']) -> 0 ->> 'via',
  'sms', 'STATUS_EVENTS_SQL reads the history, oldest first');
select is(jsonb_typeof(pg_temp.m(pg_temp.s('KEY_LOCK_SQL'), :'sys', array['createDraft:k'])),
  'array', 'KEY_LOCK_SQL takes the key''s lock');
select is(pg_temp.m(pg_temp.s('KEYED_INSERT_SQL'), :'sys', array['createDraft', 'test-k-9001',
  repeat('c', 64), '{"ok": true}', '2001-01-01T00:00:00Z']), '1'::jsonb, 'KEYED_INSERT_SQL stores an answer');
select is(pg_temp.m(pg_temp.s('KEYED_INSERT_SQL'), :'as_a', array['createDraft', 'test-k-9002',
  repeat('c', 64), '{"ok": true}', '2001-01-01T00:00:00Z']), '"42501"'::jsonb, 'only as system');
select is(pg_temp.m(pg_temp.s('KEYED_SQL'), :'sys', array['createDraft', 'test-k-9001']) -> 0 -> 'response',
  '{"ok": true}'::jsonb, 'KEYED_SQL reads it back');
select ok((pg_temp.m(pg_temp.s('KEYED_DELETE_SQL'), :'sys', array['2001-01-02T00:00:00Z', '1000'])
  @> '[{"method": "createDraft"}]'::jsonb), 'KEYED_DELETE_SQL deletes old answers');
-- D-164: a confirm method's answer stored before D-164 with a PIN or pay link in it goes once the
-- link is dead; an answer without one, another method's and a newer one stay; system only.
select is((select jsonb_agg(pg_temp.m(pg_temp.s('KEYED_INSERT_SQL'), :'sys', array[v.method, v.k,
  repeat('c', 64), v.response, v.at]) order by v.k) from (values
    ('requestConfirmation', 'test-k-9201', '{"status": "AWAITING_PAYMENT", "pinLinkUrl": "https://old.example.test/l/a"}', '2001-01-01T00:00:00Z'),
    ('requestExtraConfirmation', 'test-k-9202', '{"status": "AWAITING_PAYMENT", "payLinkUrl": "https://old.example.test/l/b"}', '2001-01-01T00:00:00Z'),
    ('requestBookingConfirmation', 'test-k-9203', '{"status": "AWAITING_PAYMENT"}', '2001-01-01T00:00:00Z'),
    ('createDraft', 'test-k-9204', '{"pinLinkUrl": "not a link answer"}', '2001-01-01T00:00:00Z'),
    ('requestConfirmation', 'test-k-9205', '{"status": "AWAITING_PAYMENT", "pinLinkUrl": "https://old.example.test/l/c"}', '2001-01-03T00:00:00Z'))
  as v(method, k, response, at)), '[1, 1, 1, 1, 1]'::jsonb, 'answers stored as before D-164');
select is(pg_temp.m(pg_temp.s('KEYED_LINK_DELETE_SQL'), :'as_a', array['2001-01-04T00:00:00Z', '1000']),
  '[]'::jsonb, 'KEYED_LINK_DELETE_SQL deletes nothing as a customer (system only)');
select is((select jsonb_agg(r ->> 'method' order by r ->> 'method') from jsonb_array_elements(
  pg_temp.m(pg_temp.s('KEYED_LINK_DELETE_SQL'), :'sys', array['2001-01-02T00:00:00Z', '1000'])) r),
  '["requestConfirmation", "requestExtraConfirmation"]'::jsonb,
  'KEYED_LINK_DELETE_SQL deletes the old answers holding a link (D-164)');
select is((select count(*)::int from orders.idempotency where idempotency_key in
  ('test-k-9203', 'test-k-9204', 'test-k-9205')), 3,
  'KEYED_LINK_DELETE_SQL keeps an answer without a link, another method''s and a newer one');
-- D-164 (amended 2026-12-07): the mint lease on a link, a row of the key table under `mintLease`
-- and the link's own key, the holder only as its hash, `{until}` its answer, on the database's clock.
select is(pg_temp.m(pg_temp.s('LEASE_EXPIRED_DELETE_SQL'), :'sys', array['mintLease', 'test-l-9301']),
  '0'::jsonb, 'LEASE_EXPIRED_DELETE_SQL: no lease on the link yet');
select is(pg_temp.m(pg_temp.s('LEASE_INSERT_SQL'), :'sys', array['mintLease', 'test-l-9301',
  repeat('a', 64), '240000']), '[{"method": "mintLease"}]'::jsonb,
  'LEASE_INSERT_SQL takes the lease on a link with none');
select is((select (response - 'until') || jsonb_build_object('hash', request_hash = repeat('a', 64))
  from orders.idempotency where method = 'mintLease' and idempotency_key = 'test-l-9301'),
  '{"hash": true}'::jsonb, 'LEASE_INSERT_SQL keeps only its until, and the holder only as its hash');
select ok((select (response ->> 'until')::timestamptz - statement_timestamp()
    between interval '230 seconds' and interval '240 seconds'
  from orders.idempotency where method = 'mintLease' and idempotency_key = 'test-l-9301'),
  'LEASE_INSERT_SQL: its until is the database''s clock plus the lease ($4 ms)');
select is(pg_temp.m(pg_temp.s('LEASE_INSERT_SQL'), :'sys', array['mintLease', 'test-l-9301',
  repeat('b', 64), '240000']), '[]'::jsonb,
  'LEASE_INSERT_SQL: refused (nothing taken) while another holder''s lease is there');
select is(pg_temp.m(pg_temp.s('LEASE_EXPIRED_DELETE_SQL'), :'sys', array['mintLease', 'test-l-9301']),
  '0'::jsonb, 'LEASE_EXPIRED_DELETE_SQL: a lease before its until stays');
select is(pg_temp.m(pg_temp.s('LEASE_RELEASE_SQL'), :'sys', array['mintLease', 'test-l-9301',
  repeat('b', 64)]), '[]'::jsonb, 'LEASE_RELEASE_SQL: another holder''s hash lets nothing go');
select is(pg_temp.m(pg_temp.s('LEASE_RELEASE_SQL'), :'sys', array['mintLease', 'test-l-9301',
  repeat('a', 64)]), '[{"method": "mintLease"}]'::jsonb, 'LEASE_RELEASE_SQL: its holder lets go');
select is(pg_temp.m(pg_temp.s('KEYED_INSERT_SQL'), :'sys', array['mintLease', 'test-l-9301',
  repeat('c', 64), '{"until": "2001-01-01T00:01:00Z"}', '2001-01-01T00:00:00Z'])
  || pg_temp.m(pg_temp.s('LEASE_EXPIRED_DELETE_SQL'), :'sys', array['mintLease', 'test-l-9301']),
  '[1, 1]'::jsonb, 'LEASE_EXPIRED_DELETE_SQL: a lease past its until (a crashed holder''s) gives way');
select is(pg_temp.m(pg_temp.s('LEASE_INSERT_SQL'), :'sys', array['mintLease', 'test-l-9301',
  repeat('b', 64), '240000']), '[{"method": "mintLease"}]'::jsonb, 'and another call takes it over');
select is(pg_temp.m(pg_temp.s('LEASE_RELEASE_SQL'), :'sys', array['mintLease', 'test-l-9301',
  repeat('c', 64)]), '[]'::jsonb, 'LEASE_RELEASE_SQL: the crashed holder can no longer let it go');
select is(pg_temp.m(pg_temp.s('LEASE_INSERT_SQL'), :'as_a', array['mintLease', 'test-l-9302',
  repeat('c', 64), '240000']), '"42501"'::jsonb, 'LEASE_INSERT_SQL: never as a customer (system only)');
select is(pg_temp.m(pg_temp.s('LEASE_INSERT_SQL'), :'sys', array['mintLease', 'test-l-9302',
  repeat('c', 64), '240000'])
  || pg_temp.m(pg_temp.s('LEASE_RELEASE_SQL'), :'as_a', array['mintLease', 'test-l-9302', repeat('c', 64)])
  || pg_temp.m(pg_temp.s('LEASE_EXPIRED_DELETE_SQL'), :'as_a', array['mintLease', 'test-l-9302']),
  '[{"method": "mintLease"}, 0]'::jsonb,
  'LEASE_RELEASE_SQL and LEASE_EXPIRED_DELETE_SQL delete nothing as a customer');
select is(pg_temp.m(pg_temp.s('KEYED_INSERT_SQL'), :'sys', array['requestConfirmation', 'test-k-9303',
  repeat('d', 64), '{"status": "AWAITING_PAYMENT", "until": "2001-01-01T00:00:00Z"}', '2001-01-01T00:00:00Z'])
  || pg_temp.m(pg_temp.s('LEASE_RELEASE_SQL'), :'sys', array['requestConfirmation', 'test-k-9303', repeat('d', 64)])
  || pg_temp.m(pg_temp.s('LEASE_EXPIRED_DELETE_SQL'), :'sys', array['requestConfirmation', 'test-k-9303']),
  '[1, 0]'::jsonb, 'the lease statements never delete a keyed answer (only `mintLease` rows)');
select pg_temp.m(pg_temp.s('KEYED_LINK_DELETE_SQL'), :'sys', array['2001-02-01T00:00:00Z', '1000']) as purged \gset
select is((select count(*)::int from orders.idempotency where idempotency_key = 'test-l-9302'), 1,
  'KEYED_LINK_DELETE_SQL (the D-164 purge) never takes a lease');
select pg_temp.m(pg_temp.s('KEYED_INSERT_SQL'), :'sys', array['mintLease', 'test-l-9304', repeat('e', 64),
  '{"until": "2001-01-01T00:04:00Z"}', '2001-01-01T00:00:00Z']) as stale \gset
select ok(pg_temp.m(pg_temp.s('KEYED_DELETE_SQL'), :'sys', array['2001-01-02T00:00:00Z', '1000'])
  @> '[{"method": "mintLease"}, {"method": "requestConfirmation"}]'::jsonb,
  'KEYED_DELETE_SQL (the 30-day retention) deletes a stale lease left by a crash with the old answers');
select is(pg_temp.m(pg_temp.s('PROCESSED_SQL'), :'sys', array[:'evt']), '[]'::jsonb,
  'PROCESSED_SQL: an event not handled yet');

-- The key table inside a customer's own transaction (owner 2026-12-04, D-127): the
-- store sets the actor to system for the one statement on orders.idempotency and sets the real
-- actor back right after (src/db.ts `asSystem`), so the answer commits with the change. Run here
-- as the store runs it, every statement verbatim, in one transaction as svc_orders_app.
create function pg_temp.sub(p_sql text, p_args text[]) returns text language plpgsql as $$
declare
  s text := p_sql;
  i int;
begin
  for i in reverse coalesce(array_length(p_args, 1), 0)..1 loop
    s := regexp_replace(s, '\$' || i || '(?![0-9])', coalesce(quote_literal(p_args[i]), 'NULL'), 'g');
  end loop;
  return s;
end
$$;
create function pg_temp.switched(p_user text, p_key text) returns jsonb language plpgsql as $$
declare
  as_user text[] := array['user', p_user, '', '', '', ''];
  set_actor text := pg_temp.s('SET_ACTOR_SQL');
  keyed_insert text := pg_temp.s('KEYED_INSERT_SQL');
  keyed text := pg_temp.s('KEYED_SQL');
  n bigint;
  out jsonb;
begin
  set local role svc_orders_app;
  execute pg_temp.sub(set_actor, as_user);
  execute pg_temp.sub(set_actor, array['system', '', '', '', '', '']);
  execute pg_temp.sub(keyed_insert, array['createDraft', p_key, repeat('d', 64), '{"ok": true}',
    '2001-01-01T00:00:00Z']);
  get diagnostics n = row_count;
  execute pg_temp.sub(set_actor, as_user);
  execute format('select jsonb_build_object(''inserted'', %s, ''actor'', current_setting(''app.actor_kind''),
    ''user'', current_setting(''app.user_id''), ''keys_seen'', (%s))', n,
    'select count(*) from (' || pg_temp.sub(keyed, array['createDraft', p_key]) || ') k')
    into out;
  reset role;
  perform set_config('app.actor_kind', '', true);
  perform set_config('app.user_id', '', true);
  return out;
end
$$;
select pg_temp.switched(:'user_a', 'test-k-9101') as sw \gset
select is((:'sw'::jsonb) -> 'inserted', '1'::jsonb,
  'inside a customer''s transaction, switched to system, the store records a keyed answer');
select is((:'sw'::jsonb) ->> 'actor', 'user', 'and the actor is the customer again right after');
select is((:'sw'::jsonb) ->> 'user', :'user_a', 'the same customer');
select is((:'sw'::jsonb) -> 'keys_seen', '0'::jsonb,
  'switched back, the key table is closed to the customer again (system only)');
-- The error path: the key statement fails (the key is taken) and the error is caught. The store
-- runs it in a savepoint (KEY_SAVEPOINT) and rolls that back; PL/pgSQL can't issue SAVEPOINT, but
-- an exception block is the same subtransaction. Rolled back, set_config is undone with it: the
-- transaction is the customer's again, and an order read is scoped to them.
create function pg_temp.failed_switch(p_user text, p_key text, p_order text) returns jsonb
language plpgsql as $$
declare
  as_user text[] := array['user', p_user, '', '', '', ''];
  set_actor text := pg_temp.s('SET_ACTOR_SQL');
  keyed_insert text := pg_temp.s('KEYED_INSERT_SQL');
  order_sql text := pg_temp.s('ORDER_SQL');
  caught text := 'nothing';
  out jsonb;
begin
  set local role svc_orders_app;
  execute pg_temp.sub(set_actor, as_user);
  begin
    execute pg_temp.sub(set_actor, array['system', '', '', '', '', '']);
    execute pg_temp.sub(keyed_insert, array['createDraft', p_key, repeat('d', 64), '{"ok": true}',
      '2001-01-01T00:00:00Z']);
  exception when others then
    caught := sqlstate;
  end;
  execute format('select jsonb_build_object(''caught'', %L, ''actor'', current_setting(''app.actor_kind''),
    ''orders_seen'', (%s))', caught,
    'select count(*) from (' || pg_temp.sub(order_sql, array[p_order]) || ') o')
    into out;
  reset role;
  perform set_config('app.actor_kind', '', true);
  perform set_config('app.user_id', '', true);
  return out;
end
$$;
select pg_temp.failed_switch(:'user_b', 'test-k-9101', :'o_a') as fs \gset
select is((:'fs'::jsonb) ->> 'caught', '23505', 'a taken key fails under system and is caught');
select is((:'fs'::jsonb) ->> 'actor', 'user', 'the transaction is the customer''s again');
select is((:'fs'::jsonb) -> 'orders_seen', '0'::jsonb,
  'and an order read in it is scoped to them: another customer''s order is not seen');

select * from finish();
rollback;
