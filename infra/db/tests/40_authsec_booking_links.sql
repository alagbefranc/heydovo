-- auth-security-service, trades bookings Task 3 (0040; D-166 items 17, 18; D-169 items 4, 11, 13):
-- the `final_price` and `late_cancel` link purposes. Each is a booking's only, bound to its summary
-- hash and amount like `pin_approve`, except that a `final_price` link carries an amount only for
-- a higher price (M1).
-- `final_price` lives 24 hours at most, `late_cancel` 30 minutes. Every row is added here and
-- rolled back with it.
\ir helpers.psql
select plan(12);

\set u1 00000000-0000-4000-8000-0000000040a1
\set bk 00000000-0000-7000-8000-0000000040b1
\set sys '{"actor_kind": "system"}'

-- An insert of one link as the service would write it, always undone: its outcome only.
create function pg_temp.link(p_purpose text, p_ref_type text, p_amount int, p_hash text,
  p_life interval) returns text language sql as $$
  select pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, ref_type, ref_id,
        amount_cents, summary_hash, expires_at)
        values (gen_random_uuid(), md5(random()::text) || md5(random()::text), %L, %L, %L,
          case when %L::text is null then null else %L::uuid end, %L, %L, now() + %L::interval) $q$,
    '00000000-0000-4000-8000-0000000040a1', p_purpose, p_ref_type, p_ref_type,
    '00000000-0000-7000-8000-0000000040b1', p_amount, p_hash, p_life))
$$;

select is(pg_temp.link('final_price', 'booking', 22700, repeat('c', 64), '24 hours'), 'ok:1',
  'a final_price link: the booking, the extra, the hash, 24 hours');
select is(pg_temp.link('final_price', 'booking', null, repeat('c', 64), '24 hours'), 'ok:1',
  'a final_price link with no amount (a price not above the approved one, M1)');
select is(pg_temp.link('late_cancel', 'booking', 9900, repeat('c', 64), '30 minutes'), 'ok:1',
  'a late_cancel link: the booking, the amount kept, the hash, 30 minutes');
select is(pg_temp.link('pin_approve', 'booking', 11470, repeat('c', 64), '10 minutes'), 'ok:1',
  'a pin_approve link still inserts');

select is(pg_temp.link('final_price', 'order', 22700, repeat('c', 64), '24 hours'), '23514',
  'a final_price link never names an order');
select is(pg_temp.link('late_cancel', null, null, repeat('c', 64), '30 minutes'), '23514',
  'a late_cancel link names its booking');
select is(pg_temp.link('late_cancel', 'booking', 9900, null, '30 minutes'), '23514',
  'a late_cancel link is bound to its summary hash');
select is(pg_temp.link('late_cancel', 'order', 9900, repeat('c', 64), '30 minutes'), '23514',
  'a late_cancel link never names an order');
select is(pg_temp.link('late_cancel', 'booking', null, repeat('c', 64), '30 minutes'), '23514',
  'a late_cancel link is bound to the amount kept (D-169 item 4)');
select is(pg_temp.link('final_price', 'booking', 22700, null, '24 hours'), '23514',
  'a final_price link is bound to its summary hash');
select is(pg_temp.link('final_price', 'booking', 22700, repeat('c', 64), '24 hours 1 minute'),
  '23514', 'a final_price link lives 24 hours at most');
select is(pg_temp.link('late_cancel', 'booking', 9900, repeat('c', 64), '31 minutes'), '23514',
  'a late_cancel link lives 30 minutes at most');

select * from finish();
rollback;
