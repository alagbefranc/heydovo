-- wallet-payments-service, trades bookings Task 3 (0041; D-166 items 4, 14; D-169 item 5): the
-- `final_extra` part, a booking's final price above the amount already approved, on a hold (a second
-- PIN hold on the saved card) and on a payment link (the difference). A booking's only: refused on
-- an order. Every row is added here and rolled back with it.
\ir helpers.psql
select plan(6);

\set sys '{"actor_kind": "system"}'

-- One hold or one payment link as the service would write it, always undone: its outcome only.
create function pg_temp.hold(p_ref_type text, p_part text) returns text language sql as $$
  select pg_temp.try_as('svc_wallet_app', '{"actor_kind": "system"}', format(
    $q$ insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind, held_cents,
        amount_cents, status)
        values (gen_random_uuid(), '00000000-0000-7000-8000-0000000041a1', %L,
          '00000000-0000-7000-8000-0000000041b1', %L, 'link', 22700, 22700, 'held') $q$,
    p_ref_type, p_part))
$$;
create function pg_temp.link(p_ref_type text, p_part text) returns text language sql as $$
  select pg_temp.try_as('svc_wallet_app', '{"actor_kind": "system"}', format(
    $q$ insert into wallet.payment_links (id, hold_id, user_id, ref_type, ref_id, part,
        amount_cents, session_id, url, status, expires_at)
        values (gen_random_uuid(), gen_random_uuid(), '00000000-0000-7000-8000-0000000041a1', %L,
          '00000000-0000-7000-8000-0000000041b1', %L, 22700, 'cs_test_probe41',
          'https://checkout.stripe.com/c/pay/cs_test_probe41', 'open',
          now() + interval '30 minutes') $q$,
    p_ref_type, p_part))
$$;

select is(pg_temp.hold('booking', 'final_extra'), 'ok:1', 'a booking''s final_extra hold');
select is(pg_temp.link('booking', 'final_extra'), 'ok:1', 'a booking''s final_extra payment link');
select is(pg_temp.hold('order', 'final_extra'), '23514', 'no final_extra hold on an order');
select is(pg_temp.link('order', 'final_extra'), '23514', 'no final_extra payment link on an order');
select is(pg_temp.hold('order', 'delivery_extra'), 'ok:1', 'delivery_extra holds are unchanged');
select is(pg_temp.hold('booking', 'tip'), '23514', 'any other part is still refused');

select * from finish();
rollback;
