-- order-booking-service, trades bookings Task 3 (0039; D-166, D-169; the design's order of work,
-- item 2): the new `orders.bookings` columns (the slot held, the pro's set-off, arrival estimate and
-- arrival, the final price's state, revision, extra, wait and hold, the declines, and the
-- off-session agreement) and the checks that keep them consistent. A booking written as 0033 wrote
-- it still passes. RLS and rights are 0033's, unchanged. Every row is added here and rolled back.
\ir helpers.psql
select plan(33);

\set bk_1 00000000-0000-7000-8000-0000000e3901
\set bk_2 00000000-0000-7000-8000-0000000e3902
\set sys '{"actor_kind": "system"}'

-- The 0033 insert, unchanged (callout 9900, tax 1287 + 33, fee 250: total 11470).
create function pg_temp.booking_sql(p_id uuid, p_ref text) returns text language sql as $$
  select format($f$insert into orders.bookings (id, ref, user_id, vendor_id, vendor_name,
    service_id, service_name, slot_start, slot_end, emergency, address_id, status,
    callout_fee_cents, items_tax_cents, fees_tax_cents, tax_cents, service_fee_cents, total_cents,
    commission_bps, province, summary_hash, summary_shown_at, payment_plan, idempotency_key,
    correlation_id)
    values (%L, %L, '00000000-0000-7000-8000-0000000e3911', '00000000-0000-7000-8000-0000000e3921',
      'Fix-It Ltd', '00000000-0000-7000-8000-0000000e3931', 'Leak repair', now() + interval '1 day',
      now() + interval '1 day 2 hours', false, '00000000-0000-7000-8000-0000000e3941', 'BOOKED',
      9900, 1287, 33, 1320, 250, 11470, 800, 'ON', repeat('b', 64), now(),
      '{"walletCents": 11470, "linkCents": 0}', %L, %L)$f$,
    p_id, p_ref, 'test-key-' || p_id, p_id)
$$;
-- An update as the system that is always undone: its outcome only.
create function pg_temp.upd(p_id uuid, p_set text) returns text language sql as $$
  select pg_temp.try_as('svc_orders_app', '{"actor_kind": "system"}',
    format('update orders.bookings set %s where id = %L', p_set, p_id))
$$;

-- Shape ------------------------------------------------------------------------------------------
select col_type_is('orders', 'bookings', 'slot_id', 'uuid', 'slot_id: the slot the booking holds');
select col_type_is('orders', 'bookings', 'set_off_at', 'timestamp with time zone', 'set_off_at');
select col_type_is('orders', 'bookings', 'eta_at', 'timestamp with time zone', 'eta_at');
select col_type_is('orders', 'bookings', 'arrived_at', 'timestamp with time zone', 'arrived_at');
select col_type_is('orders', 'bookings', 'final_quote_state', 'text', 'final_quote_state');
select col_type_is('orders', 'bookings', 'final_revision', 'smallint', 'final_revision');
select col_type_is('orders', 'bookings', 'final_extra_cents', 'integer', 'final_extra_cents');
select col_type_is('orders', 'bookings', 'final_quote_expires_at', 'timestamp with time zone',
  'final_quote_expires_at');
select col_type_is('orders', 'bookings', 'final_hold_id', 'uuid', 'final_hold_id');
select col_type_is('orders', 'bookings', 'final_tax_cents', 'integer', 'final_tax_cents');
select col_type_is('orders', 'bookings', 'final_total_cents', 'integer', 'final_total_cents');
select col_type_is('orders', 'bookings', 'final_notes', 'text', 'final_notes: the pro''s description');
select col_type_is('orders', 'bookings', 'final_reminded_at', 'timestamp with time zone',
  'final_reminded_at: the one reminder');
select col_type_is('orders', 'bookings', 'final_declines', 'smallint', 'final_declines');
select col_type_is('orders', 'bookings', 'offsession_agreed_at', 'timestamp with time zone',
  'offsession_agreed_at');
select col_type_is('orders', 'bookings', 'offsession_terms', 'text', 'offsession_terms');
select is((select count(*)::int from pg_policies where schemaname = 'orders' and tablename = 'bookings'),
  3, 'still three policies on bookings');
select ok(not has_table_privilege('svc_orders_app', 'orders.bookings', 'delete'),
  'bookings are still never deleted');

-- A booking as 0033 writes it still passes, with no final quote and no declines ----------------
select is(array[
    pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.booking_sql(:'bk_1', 'B993901')),
    pg_temp.as_actor('svc_orders_app', :'sys', pg_temp.booking_sql(:'bk_2', 'B993902')),
    pg_temp.as_actor('svc_orders_app', :'sys', format(
      'select 1 from orders.bookings where id = %L and final_declines = 0 and final_quote_state is null',
      :'bk_1'))],
  array['ok:1', 'ok:1', 'ok:1'], 'an existing-shape booking inserts; declines 0, no final quote');

-- The new columns, written ----------------------------------------------------------------------
select is(pg_temp.as_actor('svc_orders_app', :'sys', format($q$update orders.bookings set
    slot_id = gen_random_uuid(), set_off_at = now(), eta_at = now() + interval '20 minutes',
    arrived_at = now() + interval '25 minutes', offsession_agreed_at = now(),
    offsession_terms = 'pilot-draft-2026-12' where id = %L$q$, :'bk_1')),
  'ok:1', 'slot, set-off, ETA, arrival and the off-session agreement are written');
select is(pg_temp.as_actor('svc_orders_app', :'sys', format($q$update orders.bookings set
    final_amount_cents = 30000, final_summary_hash = repeat('c', 64), final_quote_state = 'pending',
    final_revision = 1, final_extra_cents = 22700, final_tax_cents = 3933,
    final_total_cents = 34183, final_notes = 'Replaced the trap and two valves',
    final_quote_expires_at = now() + interval '24 hours' where id = %L$q$, :'bk_1')),
  'ok:1', 'a final price is written whole');
select is(array[
    pg_temp.as_actor('svc_orders_app', :'sys', format($q$update orders.bookings set
      final_quote_state = 'declined', final_declines = 1 where id = %L$q$, :'bk_1')),
    pg_temp.as_actor('svc_orders_app', :'sys', format($q$update orders.bookings set
      final_quote_state = 'pending', final_revision = 2, final_summary_hash = repeat('d', 64)
      where id = %L$q$, :'bk_1')),
    pg_temp.as_actor('svc_orders_app', :'sys', format($q$update orders.bookings set
      final_quote_state = 'approved', final_hold_id = gen_random_uuid() where id = %L$q$, :'bk_1'))],
  array['ok:1', 'ok:1', 'ok:1'], 'declined, revised once, then approved with its extra hold');

-- The checks ------------------------------------------------------------------------------------
select is(pg_temp.upd(:'bk_2', 'final_quote_state = ''pending'', final_revision = 1, '
  || 'final_extra_cents = 0, final_quote_expires_at = now()'), '23514',
  'no final quote state without a final amount');
select is(pg_temp.upd(:'bk_1', 'final_quote_expires_at = null'), '23514',
  'a final quote is all set or all null (no expiry)');
select is(pg_temp.upd(:'bk_1', 'final_total_cents = null'), '23514',
  'a final quote keeps the total its summary showed');
select is(pg_temp.upd(:'bk_1', 'final_quote_state = ''sent'''), '23514',
  'the state is pending, approved or declined');
select is(pg_temp.upd(:'bk_1', 'final_revision = 3'), '23514', 'at most one revision (revision 2)');
select is(pg_temp.upd(:'bk_1', 'final_extra_cents = 0'), '23514',
  'a final hold only with an extra above what was approved');
select is(pg_temp.upd(:'bk_2', 'final_hold_id = gen_random_uuid()'), '23514',
  'no final hold without a final price');
select is(pg_temp.upd(:'bk_1', 'final_declines = 3'), '23514',
  'no more declines than revisions sent');
select is(pg_temp.upd(:'bk_1', 'final_declines = 0'), '23514',
  'a second price follows exactly one decline (D-169 item 3)');
select is(pg_temp.upd(:'bk_2', 'final_declines = 1'), '23514', 'no declines without a final price');
select is(pg_temp.upd(:'bk_1', 'offsession_terms = null'), '23514',
  'the off-session agreement has its time and its wording, or neither');

select * from finish();
rollback;
