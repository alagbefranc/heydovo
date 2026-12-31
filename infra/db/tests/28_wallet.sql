-- wallet-payments-service, step 12 (0028) and D-152's pay page (0035): the wallet schema's tables. Shape, rights, RLS
-- (docs/RLS_POLICIES.md, "wallet"), the ledger's guarantees (every transaction balances at commit,
-- append-only), the constraints the service relies on, and every statement of
-- services/wallet-payments-service/src/db.ts run verbatim as svc_wallet_app with the context
-- withActor sets (test/db.test.ts keeps each text equal to the one in src/db.ts). Parameters get
-- the types the server infers when the statement is prepared, as for node-postgres. Every row is
-- added by this test (ids below) and rolled back with it, and every assertion is filtered to those
-- rows, so it can run on a database in use (--existing).
\ir helpers.psql
select plan(274);

\set user_a 00000000-0000-7000-8000-00000000c801
\set user_b 00000000-0000-7000-8000-00000000c802
\set vendor_v 00000000-0000-7000-8000-00000000c811
\set vendor_w 00000000-0000-7000-8000-00000000c812
\set order_1 00000000-0000-7000-8000-00000000c815
\set order_2 00000000-0000-7000-8000-00000000c816
\set hold_1 00000000-0000-7000-8000-00000000c821
\set hold_2 00000000-0000-7000-8000-00000000c822
\set hold_3 00000000-0000-7000-8000-00000000c823
\set hold_4 00000000-0000-7000-8000-00000000c824
\set card_1 00000000-0000-7000-8000-00000000c831
\set card_2 00000000-0000-7000-8000-00000000c832
\set tx_1 00000000-0000-7000-8000-00000000c841
\set tx_2 00000000-0000-7000-8000-00000000c842
\set tx_3 00000000-0000-7000-8000-00000000c843
\set refund_1 00000000-0000-7000-8000-00000000c851
\set refund_2 00000000-0000-7000-8000-00000000c852
\set refund_3 00000000-0000-7000-8000-00000000c853
\set refund_4 00000000-0000-7000-8000-00000000c854
\set cb_1 00000000-0000-7000-8000-00000000c861
\set payout_1 00000000-0000-7000-8000-00000000c871
\set link_1 00000000-0000-7000-8000-00000000c881
\set link_2 00000000-0000-7000-8000-00000000c882
\set link_3 00000000-0000-7000-8000-00000000c883
\set hold_5 00000000-0000-7000-8000-00000000c825
\set hold_6 00000000-0000-7000-8000-00000000c826
\set hold_7 00000000-0000-7000-8000-00000000c827
\set hold_8 00000000-0000-7000-8000-00000000c828
\set hold_9 00000000-0000-7000-8000-00000000c829
\set hold_10 00000000-0000-7000-8000-00000000c82a
\set hold_11 00000000-0000-7000-8000-00000000c82b
\set hold_12 00000000-0000-7000-8000-00000000c82c
\set hold_13 00000000-0000-7000-8000-00000000c82d
\set hold_14 00000000-0000-7000-8000-00000000c82e
\set order_3 00000000-0000-7000-8000-00000000c817
\set pts_1 00000000-0000-7000-8000-00000000c891
\set pts_2 00000000-0000-7000-8000-00000000c892

create temp table wallet_tables (name text primary key);
insert into wallet_tables values ('ledger_transactions'), ('ledger_entries'), ('holds'),
  ('payment_links'), ('customers'), ('saved_cards'), ('refunds'), ('points_entries'),
  ('points_progress'), ('chargebacks'), ('connect_accounts'), ('payouts'), ('stripe_events'),
  ('idempotency');

-- The types the server gives a statement's parameters when it is prepared (as node-postgres sends
-- them: no types), or the SQLSTATE and message if it cannot be prepared, as svc_wallet_app.
create function pg_temp.param_types(p_sql text) returns jsonb language plpgsql as $$
declare
  types regtype[];
begin
  begin
    execute 'set local role svc_wallet_app';
    execute 'prepare wallet_probe as ' || p_sql;
    select parameter_types into types from pg_prepared_statements where name = 'wallet_probe';
    deallocate wallet_probe;
  exception when others then
    reset role;
    return to_jsonb(sqlstate || ': ' || sqlerrm);
  end;
  reset role;
  return to_jsonb(types::text[]);
end
$$;

-- Runs `p_sql` as svc_wallet_app with the context `p_ctx` (actor_kind, vendor_id, vendor_role,
-- vendor_status), its $n replaced by the n-th of `p_args` as a literal of the type the server
-- infers for $n (NULL for null). Returns the rows as a JSON array for a select or a statement with
-- RETURNING, otherwise the number of rows changed, or the error's SQLSTATE as a JSON string. Role
-- and context are cleared afterwards either way.
create function pg_temp.w(p_sql text, p_ctx jsonb, p_args text[] default '{}') returns jsonb
language plpgsql as $$
declare
  s text := p_sql;
  types jsonb := pg_temp.param_types(p_sql);
  i int;
  n bigint;
  out jsonb;
  k text;
begin
  if jsonb_typeof(types) <> 'array' then
    return types;
  end if;
  for i in reverse coalesce(array_length(p_args, 1), 0)..1 loop
    s := regexp_replace(s, '\$' || i || '(?![0-9])',
      '(' || coalesce(quote_literal(p_args[i]), 'NULL') || '::' || (types ->> (i - 1)) || ')', 'g');
  end loop;
  begin
    execute 'set local role svc_wallet_app';
    foreach k in array array['actor_kind', 'vendor_id', 'vendor_role', 'vendor_status'] loop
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
  foreach k in array array['actor_kind', 'vendor_id', 'vendor_role', 'vendor_status'] loop
    perform set_config('app.' || k, '', true);
  end loop;
  return out;
end
$$;

-- Checks the deferred balance trigger now (as at commit) for what was inserted so far; any error
-- undoes this call only.
create function pg_temp.check_now() returns text language plpgsql as $$
begin
  begin
    set constraints wallet.ledger_entries_balanced immediate;
    set constraints wallet.ledger_entries_balanced deferred;
    return 'ok';
  exception when others then
    return sqlstate;
  end;
end
$$;

\set sys '{"actor_kind": "system"}'
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "approved"}', :'vendor_v') as as_v \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "manager", "vendor_status": "closed"}', :'vendor_v') as as_v_closed \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "staff", "vendor_status": "approved"}', :'vendor_v') as as_v_staff \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "pending"}', :'vendor_v') as as_v_pending \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "approved"}', :'vendor_w') as as_w \gset
\set user_ctx '{"actor_kind": "user"}'
\set staff_ctx '{"actor_kind": "staff", "staff_role": "finance"}'
\set nobody '{}'

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from wallet_tables t
   join pg_class c on c.oid = to_regclass(format('wallet.%I', t.name))
   where pg_get_userbyid(c.relowner) = 'svc_wallet_owner' and c.relrowsecurity and c.relforcerowsecurity),
  14, 'the fourteen tables exist in wallet, owned by svc_wallet_owner, RLS enabled and forced');

select results_eq(
  $$ select attname::text collate "default" from pg_attribute
     where attrelid = 'wallet.saved_cards'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('id'), ('user_id'), ('payment_method_id'), ('brand'), ('last4'), ('exp_month'),
            ('exp_year'), ('is_default'), ('created_at') $$,
  'saved_cards keeps Stripe''s reference, brand, last 4, expiry and the default: never a card number (D-089)');

select is(
  (select count(*)::int from pg_attribute a join wallet_tables t
     on a.attrelid = to_regclass(format('wallet.%I', t.name))
   where a.attnum > 0 and not a.attisdropped
     and a.attname ~ '(balance|wallet|topup|top_up|pan|card_number|cvc)'),
  0, 'no balance, top-up or card number column anywhere (D-089)');

-- Policies and privileges -------------------------------------------------------------------------
select results_eq(
  $$ select t.name collate "default", count(p.policyname)::int
     from wallet_tables t left join pg_policies p
       on p.schemaname = 'wallet' and p.tablename = t.name
     group by t.name order by 1 $$,
  $$ values ('chargebacks', 3), ('connect_accounts', 2), ('customers', 3), ('holds', 3),
            ('idempotency', 2), ('ledger_entries', 2), ('ledger_transactions', 2),
            ('payment_links', 3), ('payouts', 3), ('points_entries', 2), ('points_progress', 3),
            ('refunds', 2), ('saved_cards', 4), ('stripe_events', 2) $$,
  'policies per table, for any role');

select is(
  (select count(*)::int from pg_policies p join wallet_tables t on p.tablename = t.name
   where p.schemaname = 'wallet' and p.roles <> array['svc_wallet_app']::name[]),
  0, 'every policy is for svc_wallet_app alone');

select is(
  (select count(*)::int from pg_policies p join wallet_tables t on p.tablename = t.name
   where p.schemaname = 'wallet' and p.cmd in ('INSERT', 'UPDATE')
     and coalesce(p.with_check, '') !~ 'actor_kind'),
  0, 'every insert and update policy has a WITH CHECK on the actor');

select is(
  (select count(*)::int from pg_policies p join wallet_tables t on p.tablename = t.name
   where p.schemaname = 'wallet' and p.cmd <> 'SELECT'
     and (coalesce(p.qual, '') || coalesce(p.with_check, '')) ~ 'vendor'),
  0, 'a vendor writes nothing');

select results_eq(
  $$ select t.name collate "default",
            array(select p from unnest(array['select', 'insert', 'update', 'delete', 'truncate',
                                             'references', 'trigger']) p
                  where has_table_privilege('svc_wallet_app', format('wallet.%I', t.name), p))
     from wallet_tables t order by 1 $$,
  $$ values ('chargebacks', array['select', 'insert', 'update']),
            ('connect_accounts', array['select', 'insert']),
            ('customers', array['select', 'insert', 'delete']),
            ('holds', array['select', 'insert', 'update']),
            ('idempotency', array['select', 'insert']),
            ('ledger_entries', array['select', 'insert']),
            ('ledger_transactions', array['select', 'insert']),
            ('payment_links', array['select', 'insert', 'update']),
            ('payouts', array['select', 'insert', 'update']),
            ('points_entries', array['select', 'insert']),
            ('points_progress', array['select', 'insert', 'update']),
            ('refunds', array['select', 'insert']),
            ('saved_cards', array['select', 'insert', 'update', 'delete']),
            ('stripe_events', array['select', 'insert']) $$,
  'svc_wallet_app''s rights: ledgers, refunds and answers append-only; money records never deleted; never truncate');

select is(
  (select count(*)::int from wallet_tables
   cross join (select app_role as role from svc where app_role <> 'svc_wallet_app'
               union all select owner_role from svc where owner_role <> 'svc_wallet_owner'
               union all values ('anon'), ('authenticated'), ('service_role'), ('authenticator'),
                                ('svc_monitor_app')) r
   cross join unnest(array['select', 'insert', 'update', 'delete']) p
   where has_table_privilege(r.role, format('wallet.%I', wallet_tables.name), p)),
  0, 'no other service role, Supabase API role or the monitor has any right on these tables');

select is(
  pg_temp.as_actor('svc_orders_app', '{"actor_kind": "system"}', 'select 1 from wallet.holds'),
  '42501', 'order-booking''s runtime role cannot read holds, even as system (it asks over RPC)');

select ok(
  not has_function_privilege('svc_wallet_app', 'wallet.check_balanced()', 'execute')
  and not has_function_privilege('svc_wallet_app', 'wallet.append_only()', 'execute'),
  'nobody calls the trigger functions directly');

-- The Vault (D-089) --------------------------------------------------------------------------------
select is(pg_temp.w($sql$insert into wallet.customers (user_id, stripe_customer_id)
  values ($1, $2) on conflict (user_id) do nothing$sql$, :'sys', array[:'user_a', 'cus_probeA0001']),
  '1'::jsonb, 'CUSTOMER_INSERT_SQL: a customer''s Stripe Customer');
select is(pg_temp.w($sql$insert into wallet.customers (user_id, stripe_customer_id)
  values ($1, $2) on conflict (user_id) do nothing$sql$, :'sys', array[:'user_a', 'cus_probeA0002']),
  '0'::jsonb, 'CUSTOMER_INSERT_SQL: one per customer, a retry keeps the first');
select is(pg_temp.w($sql$select stripe_customer_id from wallet.customers where user_id = $1$sql$, :'sys', array[:'user_a']),
  '[{"stripe_customer_id": "cus_probeA0001"}]'::jsonb, 'CUSTOMER_SQL');
select is(pg_temp.w($sql$select user_id from wallet.customers where stripe_customer_id = $1$sql$, :'sys', array['cus_probeA0001']) -> 0 ->> 'user_id',
  :'user_a', 'USER_BY_CUSTOMER_SQL');
select is(pg_temp.w($sql$select stripe_customer_id from wallet.customers where user_id = $1$sql$, :'as_v', array[:'user_a']),
  '[]'::jsonb, 'a vendor reads no customer');

select is(pg_temp.w($sql$insert into wallet.saved_cards (id, user_id, payment_method_id,
  brand, last4, exp_month, exp_year, is_default, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict do nothing$sql$, :'sys',
  array[:'card_1', :'user_a', 'pm_probeCard01', 'visa', '4242', '12', '2030', 'true', now()::text]),
  '1'::jsonb, 'CARD_INSERT_SQL: the first card, the default');
select is(pg_temp.w($sql$insert into wallet.saved_cards (id, user_id, payment_method_id,
  brand, last4, exp_month, exp_year, is_default, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict do nothing$sql$, :'sys',
  array[:'card_2', :'user_a', 'pm_probeCard02', 'mastercard', '4444', '1', '2031', 'false', now()::text]),
  '1'::jsonb, 'CARD_INSERT_SQL: a second card');
select is(pg_temp.w($sql$insert into wallet.saved_cards (id, user_id, payment_method_id,
  brand, last4, exp_month, exp_year, is_default, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict do nothing$sql$, :'sys',
  array[:'card_2', :'user_a', 'pm_probeCard02', 'mastercard', '4444', '1', '2031', 'false', now()::text]),
  '0'::jsonb, 'CARD_INSERT_SQL: the same card again changes nothing (a redelivered event)');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    $$insert into wallet.saved_cards (id, user_id, payment_method_id, brand, last4, exp_month, exp_year, is_default)
      values (gen_random_uuid(), %L, 'pm_probeCard03', 'visa', '4242424242424242', 1, 2030, false)$$, :'user_a')),
  '23514', 'a card number never fits: last 4 only');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    $$insert into wallet.saved_cards (id, user_id, payment_method_id, brand, last4, exp_month, exp_year, is_default)
      values (gen_random_uuid(), %L, 'pm_probeCard04', 'visa', '1111', 1, 2030, true)$$, :'user_a')),
  '23505', 'one default card per customer');
select is(pg_temp.w($sql$update wallet.saved_cards set is_default = false
  where user_id = $1 and is_default and id <> $2$sql$, :'sys', array[:'user_a', :'card_2']),
  '1'::jsonb, 'CARD_DEFAULT_CLEAR_SQL: the old default is cleared first');
select is(pg_temp.w($sql$update wallet.saved_cards set is_default = true
  where user_id = $1 and id = $2 and not is_default$sql$, :'sys', array[:'user_a', :'card_2']),
  '1'::jsonb, 'CARD_DEFAULT_SET_SQL: then the new one is set');
select is(pg_temp.w($sql$select id, user_id, payment_method_id, brand, last4, exp_month, exp_year,
  is_default, created_at from wallet.saved_cards
  where user_id = $1 order by created_at, id$sql$, :'sys', array[:'user_a']) @> jsonb_build_array(
  jsonb_build_object('id', :'card_2', 'is_default', true), jsonb_build_object('id', :'card_1', 'is_default', false)),
  true, 'CARDS_SQL: card 2 is now the default');
select is(pg_temp.w($sql$update wallet.saved_cards set is_default = false
  where user_id = $1 and is_default and id <> $2$sql$, :'sys', array[:'user_a', :'card_1']),
  '1'::jsonb, 'CARD_DEFAULT_CLEAR_SQL: moving it back to card 1 clears card 2');
select is(pg_temp.w($sql$update wallet.saved_cards set is_default = true
  where user_id = $1 and id = $2 and not is_default$sql$, :'sys', array[:'user_a', :'card_1']),
  '1'::jsonb, 'CARD_DEFAULT_SET_SQL: card 1 is the default again (one statement flipping both failed here, 23505)');
select is(pg_temp.w($sql$update wallet.saved_cards set is_default = true
  where user_id = $1 and id = $2 and not is_default$sql$, :'sys', array[:'user_a', :'card_1']),
  '0'::jsonb, 'CARD_DEFAULT_SET_SQL: setting the default it already is changes nothing');
select is(pg_temp.w($sql$update wallet.saved_cards set is_default = false
  where user_id = $1 and is_default and id <> $2$sql$, :'sys', array[:'user_a', :'card_2']),
  '1'::jsonb, 'CARD_DEFAULT_CLEAR_SQL: and forward again, card 1 cleared');
select is(pg_temp.w($sql$update wallet.saved_cards set is_default = true
  where user_id = $1 and id = $2 and not is_default$sql$, :'sys', array[:'user_a', :'card_2']),
  '1'::jsonb, 'CARD_DEFAULT_SET_SQL: card 2 is the default, as the reads below expect');
select is(pg_temp.w($sql$select id, user_id, payment_method_id, brand, last4, exp_month, exp_year,
  is_default, created_at from wallet.saved_cards
  where user_id = $1 order by created_at, id$sql$, :'as_v', array[:'user_a']),
  '[]'::jsonb, 'a vendor reads no saved card');
select is(pg_temp.w($sql$select id, user_id, payment_method_id, brand, last4, exp_month, exp_year,
  is_default, created_at from wallet.saved_cards
  where user_id = $1 order by created_at, id$sql$, :'nobody', array[:'user_a']),
  '[]'::jsonb, 'no actor reads no saved card');

-- Holds, the ledger and the charge (§6) ----------------------------------------------------------
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_1', :'user_a', 'order', :'order_1', 'order', 'card', '5000', '5000', '2', :'card_2',
        'pi_probeHold01', 'held', now()::text, null]),
  '1'::jsonb, 'HOLD_INSERT_SQL: a PIN-approved card hold');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_2', :'user_a', 'order', :'order_1', 'order', 'card', '5000', '5000', '0', :'card_2',
        'pi_probeHold02', 'held', now()::text, null]),
  '"23505"'::jsonb, 'one live hold per ref and part');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_2', :'user_a', 'order', :'order_1', 'delivery_extra', 'link', '700', '700', '0', null,
        null, 'held', now()::text, null]),
  '1'::jsonb, 'HOLD_INSERT_SQL: the extra courier cost is its own part (D-022)');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_3', :'user_b', 'order', :'order_2', 'order', 'card', '900', '900', '0', null,
        null, 'held', now()::text, null]),
  '"23514"'::jsonb, 'a card hold names its card and PaymentIntent');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_3', :'user_b', 'order', :'order_2', 'order', 'card', '900', '900', '4', :'card_1',
        'pi_probeHold03', 'held', now()::text, null]),
  '"23514"'::jsonb, 'at most 3 points on an order (D-089)');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_3', :'user_b', 'order', :'order_2', 'order', 'link', '900', '900', '1', null,
        null, 'held', now()::text, null]),
  '"23514"'::jsonb, 'points are spent only on a card hold');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'as_v',
  array[:'hold_3', :'user_b', 'order', :'order_2', 'order', 'link', '900', '900', '0', null,
        null, 'held', now()::text, null]),
  '"42501"'::jsonb, 'a vendor places no hold');
select is(pg_temp.w($sql$select count(*)::int as n from wallet.holds
  where user_id = $1 and status = 'held'$sql$, :'sys', array[:'user_a']), '[{"n": 2}]'::jsonb, 'OPEN_HOLDS_SQL');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds
  where stripe_payment_intent_id = $1$sql$, :'sys', array['pi_probeHold01']) -> 0 ->> 'id', :'hold_1', 'HOLD_BY_PI_SQL');
select is(jsonb_array_length(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds
  where ref_type = $1 and ref_id = $2 order by part <> 'order', created_at, id for update$sql$, :'sys', array['order', :'order_1'])), 2,
  'HOLDS_FOR_LOCK_SQL: both parts');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds
  where ref_type = $1 and ref_id = $2 order by part <> 'order', created_at, id$sql$, :'sys', array['order', :'order_1']) -> 0 ->> 'part', 'order',
  'HOLDS_FOR_SQL: the order''s own part first');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$, :'as_v', array[:'hold_1']), '[]'::jsonb,
  'a vendor reads no hold before the charge names it');

select is(pg_temp.w($sql$update wallet.holds set amount_cents = $2, status = $3, vendor_id = $4,
  captured_cents = $5, refunded_cents = $6, points_returned = $7, points_earned = $8,
  points_clawed_back = $9, items_subtotal_cents = $10, vendor_tax_cents = $11,
  commission_cents = $12, stripe_payment_intent_id = $13, captured_at = $14 where id = $1$sql$, :'sys',
  array[:'hold_1', '0', 'captured', :'vendor_v', '6000', '0', '0', '0', '0', '4000', '0', '200',
        'pi_probeHold01', now()::text]),
  '"23514"'::jsonb, 'never charged above what was held (D-089 item 3)');
select is(pg_temp.w($sql$update wallet.holds set amount_cents = $2, status = $3, vendor_id = $4,
  captured_cents = $5, refunded_cents = $6, points_returned = $7, points_earned = $8,
  points_clawed_back = $9, items_subtotal_cents = $10, vendor_tax_cents = $11,
  commission_cents = $12, stripe_payment_intent_id = $13, captured_at = $14 where id = $1$sql$, :'sys',
  array[:'hold_1', '0', 'captured', null, '4800', '0', '0', '0', '0', '4000', '0', '200',
        'pi_probeHold01', now()::text]),
  '"23514"'::jsonb, 'a charge names its vendor');
select is(pg_temp.w($sql$update wallet.holds set amount_cents = $2, status = $3, vendor_id = $4,
  captured_cents = $5, refunded_cents = $6, points_returned = $7, points_earned = $8,
  points_clawed_back = $9, items_subtotal_cents = $10, vendor_tax_cents = $11,
  commission_cents = $12, stripe_payment_intent_id = $13, captured_at = $14 where id = $1$sql$, :'sys',
  array[:'hold_1', '0', 'captured', :'vendor_v', '4800', '0', '0', '0', '0', '4000', '0', '200',
        'pi_probeHold01', now()::text]),
  '1'::jsonb, 'HOLD_SAVE_SQL: the charge at fulfilment');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$, :'as_v', array[:'hold_1']) -> 0 ->> 'captured_cents', '4800',
  'the vendor now reads its own charged hold (statements)');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1 for update$sql$, :'as_v', array[:'hold_1']), '[]'::jsonb,
  'but cannot lock it (no update policy): only the service locks');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1 for update$sql$, :'sys', array[:'hold_1']) -> 0 ->> 'status', 'captured', 'HOLD_LOCK_SQL');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$, :'as_w', array[:'hold_1']), '[]'::jsonb, 'another vendor does not');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$, :'as_v_staff', array[:'hold_1']), '[]'::jsonb, 'nor its staff role');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$, :'as_v_pending', array[:'hold_1']), '[]'::jsonb, 'nor a vendor not yet approved');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$, :'as_v_closed', array[:'hold_1']) -> 0 ->> 'id', :'hold_1',
  'a closed vendor''s manager still reads (D-047)');
select is(jsonb_array_length(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds
  where vendor_id = $1 and status = 'captured' and captured_at >= $2 and captured_at <= $3
  order by captured_at, id$sql$, :'as_v',
  array[:'vendor_v', (now() - interval '1 day')::text, (now() + interval '1 day')::text])), 1, 'VENDOR_SALES_SQL');

select is(pg_temp.w($sql$insert into wallet.ledger_transactions (id, kind, ref_type, ref_id,
  entry_key, created_at) values ($1, $2, $3, $4, $5, $6)
  on conflict (entry_key) do nothing returning id$sql$, :'sys',
  array[:'tx_1', 'capture', 'order', :'order_1', 'capture:order:probe1:order', now()::text]),
  jsonb_build_array(jsonb_build_object('id', :'tx_1')), 'POST_TX_SQL: a new posting');
select is(pg_temp.w($sql$insert into wallet.ledger_transactions (id, kind, ref_type, ref_id,
  entry_key, created_at) values ($1, $2, $3, $4, $5, $6)
  on conflict (entry_key) do nothing returning id$sql$, :'sys',
  array[:'tx_2', 'capture', 'order', :'order_1', 'capture:order:probe1:order', now()::text]),
  '[]'::jsonb, 'POST_TX_SQL: the same entry key never posts twice');
select is(pg_temp.w($sql$insert into wallet.ledger_entries (transaction_id, account, amount_cents)
  select $1, l.account, l.amount_cents
  from jsonb_to_recordset($2::jsonb) as l(account text, amount_cents bigint)$sql$, :'sys', array[:'tx_1', jsonb_build_array(
    jsonb_build_object('account', 'stripe_clearing', 'amount_cents', 4800),
    jsonb_build_object('account', 'points_discount_expense', 'amount_cents', 200),
    jsonb_build_object('account', 'vendor_payable:' || :'vendor_v', 'amount_cents', -3800),
    jsonb_build_object('account', 'platform_commission_revenue', 'amount_cents', -200),
    jsonb_build_object('account', 'platform_fee_revenue', 'amount_cents', -250),
    jsonb_build_object('account', 'tax_payable', 'amount_cents', -33),
    jsonb_build_object('account', 'delivery_payable:uber_direct', 'amount_cents', -717))::text]),
  '7'::jsonb, 'POST_LINES_SQL: every account the ledger uses');
select is(pg_temp.check_now(), 'ok', 'a balanced transaction passes the commit check');
select is(pg_temp.w($sql$select e.account, e.amount_cents from wallet.ledger_entries e
  join wallet.ledger_transactions t on t.id = e.transaction_id
  where t.entry_key = $1 order by e.id$sql$, :'sys', array['capture:order:probe1:order']) -> 2,
  jsonb_build_object('account', 'vendor_payable:' || :'vendor_v', 'amount_cents', -3800), 'LINES_OF_SQL: in posting order');

select is(pg_temp.w($sql$insert into wallet.ledger_transactions (id, kind, ref_type, ref_id,
  entry_key, created_at) values ($1, $2, $3, $4, $5, $6)
  on conflict (entry_key) do nothing returning id$sql$, :'sys',
  array[:'tx_2', 'refund', 'order', :'order_1', 'refund:order:probe2', now()::text]) -> 0 ->> 'id', :'tx_2',
  'POST_TX_SQL: a second posting');
select is(pg_temp.w($sql$insert into wallet.ledger_entries (transaction_id, account, amount_cents)
  select $1, l.account, l.amount_cents
  from jsonb_to_recordset($2::jsonb) as l(account text, amount_cents bigint)$sql$, :'sys', array[:'tx_2', jsonb_build_array(
    jsonb_build_object('account', 'refund_expense', 'amount_cents', 100),
    jsonb_build_object('account', 'stripe_clearing', 'amount_cents', -99))::text]),
  '2'::jsonb, 'unbalanced lines go in ...');
select is(pg_temp.check_now(), '23514', '... and the commit check refuses them');
select is(pg_temp.w($sql$insert into wallet.ledger_entries (transaction_id, account, amount_cents)
  select $1, l.account, l.amount_cents
  from jsonb_to_recordset($2::jsonb) as l(account text, amount_cents bigint)$sql$, :'sys', array[:'tx_2', jsonb_build_array(
    jsonb_build_object('account', 'stripe_clearing', 'amount_cents', -1))::text]),
  '1'::jsonb, 'the missing cent');
select is(pg_temp.check_now(), 'ok', 'balanced again: the check passes');
select is(pg_temp.w($sql$insert into wallet.ledger_entries (transaction_id, account, amount_cents)
  select $1, l.account, l.amount_cents
  from jsonb_to_recordset($2::jsonb) as l(account text, amount_cents bigint)$sql$, :'sys', array[:'tx_2', jsonb_build_array(
    jsonb_build_object('account', 'user_wallet:' || :'user_a', 'amount_cents', 5),
    jsonb_build_object('account', 'stripe_clearing', 'amount_cents', -5))::text]),
  '"23514"'::jsonb, 'no customer balance account exists (D-089)');
select is(pg_temp.w($sql$insert into wallet.ledger_entries (transaction_id, account, amount_cents)
  select $1, l.account, l.amount_cents
  from jsonb_to_recordset($2::jsonb) as l(account text, amount_cents bigint)$sql$, :'sys', array[:'tx_2', jsonb_build_array(
    jsonb_build_object('account', 'refund_expense', 'amount_cents', 0))::text]),
  '"23514"'::jsonb, 'no zero line');
select is(pg_temp.w($sql$insert into wallet.ledger_entries (transaction_id, account, amount_cents)
  select $1, l.account, l.amount_cents
  from jsonb_to_recordset($2::jsonb) as l(account text, amount_cents bigint)$sql$, :'as_v', array[:'tx_1', jsonb_build_array(
    jsonb_build_object('account', 'vendor_payable:' || :'vendor_v', 'amount_cents', -1),
    jsonb_build_object('account', 'stripe_clearing', 'amount_cents', 1))::text]),
  '"42501"'::jsonb, 'a vendor posts nothing');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    'update wallet.ledger_entries set amount_cents = 1 where transaction_id = %L', :'tx_1')),
  '42501', 'svc_wallet_app cannot change a ledger line');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    'delete from wallet.ledger_transactions where id = %L', :'tx_1')),
  '42501', 'nor remove a posting');
select is(
  pg_temp.try_as('postgres', :'sys', format(
    'delete from wallet.ledger_entries where transaction_id = %L', :'tx_1')),
  '42501', 'even the migration runner cannot: the ledger is append-only (a trigger)');

select is(pg_temp.w($sql$select coalesce(sum(e.amount_cents), 0)::bigint as balance
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where e.account = $1 and ($2::timestamptz is null or t.created_at <= $2)$sql$, :'sys', array['vendor_payable:' || :'vendor_v', null]),
  '[{"balance": -3800}]'::jsonb, 'BALANCE_SQL');
select is(pg_temp.w($sql$select distinct substr(account, 16) as vendor_id
  from wallet.ledger_entries where account like 'vendor\_payable:%' and account > $1
  order by 1 limit $2$sql$, :'sys', array['vendor_payable:', '1000']) @> jsonb_build_array(
  jsonb_build_object('vendor_id', :'vendor_v')), true, 'VENDORS_WITH_PAYABLE_SQL: the vendor id from the account');
select is(pg_temp.w($sql$select distinct substr(account, 16) as vendor_id
  from wallet.ledger_entries where account like 'vendor\_payable:%' and account > $1
  order by 1 limit $2$sql$, :'sys', array['vendor_payable:' || :'vendor_v', '1000']) @> jsonb_build_array(
  jsonb_build_object('vendor_id', :'vendor_v')), false, 'VENDORS_WITH_PAYABLE_SQL: the next page starts after the cursor');
select is(pg_temp.w($sql$select coalesce(-sum(e.amount_cents), 0)::bigint as due
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where e.account = $1 and (e.amount_cents > 0 or t.created_at <= $2)$sql$, :'sys', array['vendor_payable:' || :'vendor_v', (now() - interval '7 days')::text]),
  '[{"due": 0}]'::jsonb, 'VENDOR_DUE_SQL: nothing due inside the dispute buffer');
select is(pg_temp.w($sql$select coalesce(-sum(e.amount_cents), 0)::bigint as due
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where e.account = $1 and (e.amount_cents > 0 or t.created_at <= $2)$sql$, :'sys', array['vendor_payable:' || :'vendor_v', (now() + interval '1 day')::text]),
  '[{"due": 3800}]'::jsonb, 'VENDOR_DUE_SQL: due once it is older than the cut-off');
select is(jsonb_array_length(pg_temp.w($sql$select e.id::text as id, t.id as transaction_id, t.kind, e.account,
  e.amount_cents, t.ref_type, t.ref_id, t.created_at
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where ($1::text is null or e.account = $1)
    and ($2::text is null or t.ref_type = $2)
    and ($3::uuid is null or t.ref_id = $3)
    and ($4::timestamptz is null or t.created_at >= $4)
    and ($5::timestamptz is null or t.created_at <= $5)
    and ($6::uuid is null or (t.ref_type, t.ref_id) in
         (select h.ref_type, h.ref_id from wallet.holds h where h.user_id = $6))
    and ($7::bigint is null or e.id > $7)
  order by e.id limit $8$sql$, :'sys',
  array[null, 'order', :'order_1', null, null, :'user_a', null, '50'])), 10, 'LEDGER_SQL: by ref and customer');
select is(pg_temp.w($sql$select e.id::text as id, t.id as transaction_id, t.kind, e.account,
  e.amount_cents, t.ref_type, t.ref_id, t.created_at
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where ($1::text is null or e.account = $1)
    and ($2::text is null or t.ref_type = $2)
    and ($3::uuid is null or t.ref_id = $3)
    and ($4::timestamptz is null or t.created_at >= $4)
    and ($5::timestamptz is null or t.created_at <= $5)
    and ($6::uuid is null or (t.ref_type, t.ref_id) in
         (select h.ref_type, h.ref_id from wallet.holds h where h.user_id = $6))
    and ($7::bigint is null or e.id > $7)
  order by e.id limit $8$sql$, :'as_v',
  array[null, null, null, null, null, null, null, '1000']) @> '[{"account": "stripe_clearing"}]'::jsonb,
  false, 'a vendor reads none of the platform''s accounts ...');
select is(pg_temp.w($sql$select e.id::text as id, t.id as transaction_id, t.kind, e.account,
  e.amount_cents, t.ref_type, t.ref_id, t.created_at
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where ($1::text is null or e.account = $1)
    and ($2::text is null or t.ref_type = $2)
    and ($3::uuid is null or t.ref_id = $3)
    and ($4::timestamptz is null or t.created_at >= $4)
    and ($5::timestamptz is null or t.created_at <= $5)
    and ($6::uuid is null or (t.ref_type, t.ref_id) in
         (select h.ref_type, h.ref_id from wallet.holds h where h.user_id = $6))
    and ($7::bigint is null or e.id > $7)
  order by e.id limit $8$sql$, :'as_v',
  array['vendor_payable:' || :'vendor_v', null, null, null, null, null, null, '1000']) -> 0 ->> 'amount_cents',
  '-3800', '... only its own payable');
select is(pg_temp.w($sql$select coalesce(sum(e.amount_cents), 0)::bigint as balance
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where e.account = $1 and ($2::timestamptz is null or t.created_at <= $2)$sql$, :'as_v', array['vendor_payable:' || :'vendor_v', now()::text]),
  '[{"balance": -3800}]'::jsonb, 'BALANCE_SQL: the vendor reads its own payable''s balance (earnings)');
select is(
  pg_temp.as_actor('svc_wallet_app', :'as_v', format('select 1 from wallet.ledger_transactions where id = %L', :'tx_2')),
  'ok:0', 'a vendor sees no posting without a line on its payable');
select is(pg_temp.w($sql$select e.id::text as id, t.id as transaction_id, t.kind, e.account,
  e.amount_cents, t.ref_type, t.ref_id, t.created_at
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where ($1::text is null or e.account = $1)
    and ($2::text is null or t.ref_type = $2)
    and ($3::uuid is null or t.ref_id = $3)
    and ($4::timestamptz is null or t.created_at >= $4)
    and ($5::timestamptz is null or t.created_at <= $5)
    and ($6::uuid is null or (t.ref_type, t.ref_id) in
         (select h.ref_type, h.ref_id from wallet.holds h where h.user_id = $6))
    and ($7::bigint is null or e.id > $7)
  order by e.id limit $8$sql$, :'as_w',
  array['vendor_payable:' || :'vendor_v', null, null, null, null, null, null, '1000']), '[]'::jsonb,
  'another vendor reads none of it');

-- Pay by link ---------------------------------------------------------------------------------------
select is(pg_temp.w($sql$insert into wallet.payment_links (id, hold_id, user_id, ref_type,
  ref_id, part, amount_cents, session_id, url, status, expires_at, created_at, payment_intent_id,
  hold_kind, summary_hash) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
  $15)$sql$, :'sys',
  array[:'link_1', :'hold_4', :'user_b', 'order', :'order_2', 'order', '900', 'cs_test_probe01',
        'https://checkout.stripe.com/c/pay/cs_test_probe01', 'open', (now() + interval '31 minutes')::text, now()::text, null, 'link', null]),
  '1'::jsonb, 'LINK_INSERT_SQL');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    $$insert into wallet.payment_links (id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url, status, expires_at)
      values (gen_random_uuid(), gen_random_uuid(), %L, 'order', %L, 'order', 900, 'cs_test_probe02', 'https://evil.example/pay', 'open', now())$$,
    :'user_b', :'order_2')),
  '23514', 'a link is only ever Stripe Checkout''s');
select is(pg_temp.w($sql$update wallet.payment_links set status = $2 where id = $1$sql$, :'sys', array[:'link_1', 'paid']), '1'::jsonb, 'LINK_STATUS_SQL');
select is(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where ref_type = $1 and ref_id = $2 and part = $3 order by created_at desc, id desc limit 1$sql$, :'sys', array['order', :'order_2', 'order']) -> 0 ->> 'status', 'paid', 'LINK_FOR_SQL');
select is(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where session_id = $1$sql$, :'sys', array['cs_test_probe01']) -> 0 ->> 'hold_id', :'hold_4', 'LINK_BY_SESSION_SQL');
select is(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where session_id = $1$sql$, :'as_v', array['cs_test_probe01']), '[]'::jsonb, 'a vendor reads no link');

-- Pay on our page (D-152, 0035): a link is a Checkout Session or a PaymentIntent, never both; a
-- PaymentIntent link keeps no URL (our pay_link token is kept nowhere here, the owner 2026-12-05);
-- an authorisation is a hold of kind link_auth (a PaymentIntent, no saved card) with the time it lapses.
select 'https://heydovo.com/l/' || repeat('A', 43) as our_url \gset
select is(pg_temp.w($sql$insert into wallet.payment_links (id, hold_id, user_id, ref_type,
  ref_id, part, amount_cents, session_id, url, status, expires_at, created_at, payment_intent_id,
  hold_kind, summary_hash) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
  $15)$sql$, :'sys',
  array[:'link_2', :'hold_5', :'user_b', 'order', :'order_3', 'order', '1200', null, null,
        'open', (now() - interval '1 minute')::text, now()::text, 'pi_probeLink01', 'link_auth', repeat('b', 64)]),
  '1'::jsonb, 'LINK_INSERT_SQL: a link on our pay page (D-152)');
select is(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where payment_intent_id = $1$sql$, :'sys', array['pi_probeLink01']) -> 0 ->> 'hold_kind', 'link_auth', 'LINK_BY_INTENT_SQL');
select is(pg_temp.w($sql$update wallet.payment_links set failed_attempts = failed_attempts + 1
  where id = $1 and status = 'open' returning failed_attempts$sql$, :'sys', array[:'link_2']), '[{"failed_attempts": 1}]'::jsonb,
  'LINK_FAILURE_SQL counts one decline');
select is(pg_temp.w($sql$update wallet.payment_links set status = $2
  where id = $1 and status = 'open' returning id$sql$, :'sys', array[:'link_1', 'expired']), '[]'::jsonb,
  'LINK_CLOSE_SQL leaves a paid link alone');
select is(pg_temp.w($sql$update wallet.payment_links set failed_attempts = failed_attempts + 1
  where id = $1 and status = 'open' returning failed_attempts$sql$, :'sys', array[:'link_1']), '[]'::jsonb,
  'LINK_FAILURE_SQL counts nothing on a closed link');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    $$insert into wallet.payment_links (id, hold_id, user_id, ref_type, ref_id, part, amount_cents, payment_intent_id, url, status, expires_at, hold_kind, summary_hash)
      values (gen_random_uuid(), gen_random_uuid(), %L, 'order', %L, 'order', 900, 'pi_probeLink07', null, 'open', now(), 'link_auth', 'not-a-hash')$$,
    :'user_b', :'order_3')),
  '23514', 'a summary hash is 64 lowercase hex characters');
-- The sweep's page (D-152): ids after its start first, then from the lowest up to it, so links it
-- cannot settle never hold back the rest. A second expired open link (link_3, a higher id) shows
-- the order; the assertions keep only this test's two rows, so other rows never change them.
select is(pg_temp.w($sql$insert into wallet.payment_links (id, hold_id, user_id, ref_type,
  ref_id, part, amount_cents, session_id, url, status, expires_at, created_at, payment_intent_id,
  hold_kind, summary_hash) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
  $15)$sql$, :'sys',
  array[:'link_3', :'hold_6', :'user_b', 'order', :'order_3', 'order', '1300', null, null,
        'open', (now() - interval '3 minutes')::text, now()::text, 'pi_probeLink08', 'link_auth', null]),
  '1'::jsonb, 'LINK_INSERT_SQL: a second expired link on our pay page');
select ok(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where status = 'open' and payment_intent_id is not null and expires_at < $1
  order by id <= $2, id limit $3$sql$, :'sys', array[now()::text, '00000000-0000-0000-0000-000000000000', '100'])
  @> jsonb_build_array(jsonb_build_object('id', :'link_2')), 'LINKS_EXPIRED_SQL finds the expired open link');
select is((select jsonb_agg(e ->> 'id' order by n) from jsonb_array_elements(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where status = 'open' and payment_intent_id is not null and expires_at < $1
  order by id <= $2, id limit $3$sql$, :'sys', array[now()::text, '00000000-0000-0000-0000-000000000000', '100']))
  with ordinality t(e, n) where e ->> 'id' in (:'link_2', :'link_3')),
  jsonb_build_array(:'link_2', :'link_3'), 'LINKS_EXPIRED_SQL from the lowest id: in id order');
select is((select jsonb_agg(e ->> 'id' order by n) from jsonb_array_elements(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where status = 'open' and payment_intent_id is not null and expires_at < $1
  order by id <= $2, id limit $3$sql$, :'sys', array[now()::text, :'link_2', '100']))
  with ordinality t(e, n) where e ->> 'id' in (:'link_2', :'link_3')),
  jsonb_build_array(:'link_3', :'link_2'), 'LINKS_EXPIRED_SQL from a start: the ids after it first, then round to it');
select is(jsonb_array_length(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where status = 'open' and payment_intent_id is not null and expires_at < $1
  order by id <= $2, id limit $3$sql$, :'sys', array[now()::text, :'link_2', '1'])), 1,
  'LINKS_EXPIRED_SQL reads at most its limit');
select is(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where user_id = $1 and payment_intent_id is not null and status <> 'paid' and expires_at > $2
    and created_at <= $3
  order by expires_at, id limit 50$sql$, :'sys', array[:'user_b', (now() - interval '2 minutes')::text, now()::text])
  #>> '{0,id}', :'link_2', 'LINKS_LIVE_FOR_USER_SQL: a freeze finds the customer''s live link (D-152)');
select is(pg_temp.w($sql$update wallet.payment_links set status = $2
  where id = $1 and status = 'open' returning id$sql$, :'sys', array[:'link_2', 'expired']),
  jsonb_build_array(jsonb_build_object('id', :'link_2')), 'LINK_CLOSE_SQL closes an open link once');
select is(pg_temp.w($sql$update wallet.payment_links set status = $2
  where id = $1 and status = 'open' returning id$sql$, :'sys', array[:'link_2', 'paid']), '[]'::jsonb,
  'LINK_CLOSE_SQL: a closed link is never paid after');
select is(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where payment_intent_id = $1$sql$, :'as_v', array['pi_probeLink01']), '[]'::jsonb, 'a vendor reads no link on our page either');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    $$insert into wallet.payment_links (id, hold_id, user_id, ref_type, ref_id, part, amount_cents, payment_intent_id, url, status, expires_at, hold_kind)
      values (gen_random_uuid(), gen_random_uuid(), %L, 'order', %L, 'order', 900, 'pi_probeLink02', 'https://checkout.stripe.com/c/pay/x', 'open', now(), 'link_auth')$$,
    :'user_b', :'order_3')),
  '23514', 'a PaymentIntent link never keeps Checkout''s URL');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    $$insert into wallet.payment_links (id, hold_id, user_id, ref_type, ref_id, part, amount_cents, payment_intent_id, url, status, expires_at, hold_kind)
      values (gen_random_uuid(), gen_random_uuid(), %L, 'order', %L, 'order', 900, 'pi_probeLink03', %L, 'open', now(), 'link_auth')$$,
    :'user_b', :'order_3', :'our_url')),
  '23514', 'a PaymentIntent link never keeps our pay_link URL (its token is kept nowhere, D-152)');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    $$insert into wallet.payment_links (id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, payment_intent_id, url, status, expires_at)
      values (gen_random_uuid(), gen_random_uuid(), %L, 'order', %L, 'order', 900, 'cs_test_probe09', 'pi_probeLink04', 'https://checkout.stripe.com/c/pay/x', 'open', now())$$,
    :'user_b', :'order_3')),
  '23514', 'a link is a Checkout Session or a PaymentIntent, never both');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    $$insert into wallet.payment_links (id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url, status, expires_at, hold_kind)
      values (gen_random_uuid(), gen_random_uuid(), %L, 'order', %L, 'order', 900, 'cs_test_probe10', 'https://checkout.stripe.com/c/pay/x', 'open', now(), 'link_auth')$$,
    :'user_b', :'order_3')),
  '23514', 'an authorisation link is always a PaymentIntent');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_5', :'user_b', 'order', :'order_3', 'order', 'link_auth', '1200', '1200', '0', null,
        'pi_probeLink01', 'held', now()::text, (now() + interval '7 days')::text]),
  '1'::jsonb, 'HOLD_INSERT_SQL: a link authorisation with the time it lapses (D-152)');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$, :'sys', array[:'hold_5'])
  -> 0 ->> 'kind', 'link_auth', 'HOLD_SQL reads a link authorisation');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    $$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents, status)
      values (gen_random_uuid(), %L, 'booking', gen_random_uuid(), 'order', 'link_auth', 900, 900, 'held')$$,
    :'user_b')),
  '23514', 'a link authorisation always has its PaymentIntent');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    $$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents, status, saved_card_id, stripe_payment_intent_id)
      values (gen_random_uuid(), %L, 'booking', gen_random_uuid(), 'order', 'link_auth', 900, 900, 'held', %L, 'pi_probeLink05')$$,
    :'user_b', :'card_1')),
  '23514', 'a link authorisation is never on a saved card');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format(
    $$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents, status, stripe_payment_intent_id)
      values (gen_random_uuid(), %L, 'booking', gen_random_uuid(), 'order', 'voucher', 900, 900, 'held', 'pi_probeLink06')$$,
    :'user_b')),
  '23514', 'a hold is a card hold, a link payment or a link authorisation');
-- The lapse alert (D-165): authorisations still held within 48 hours of their lapse, the soonest
-- first. A hold lapses at its capture_before, or without one 7 days (604800000 ms) after it was made.
-- The assertions keep only this test's rows, so other rows never change them.
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_7', :'user_a', 'order', gen_random_uuid()::text, 'order', 'card', '1000', '1000', '0',
        :'card_1', 'pi_probeLapse07', 'held', (now() - interval '6 days')::text, null]),
  '1'::jsonb, 'HOLD_INSERT_SQL: a PIN hold made 6 days ago (lapses in a day)');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_8', :'user_a', 'order', gen_random_uuid()::text, 'order', 'link_auth', '1000', '1000', '0',
        null, 'pi_probeLapse08', 'held', now()::text, (now() + interval '12 hours')::text]),
  '1'::jsonb, 'HOLD_INSERT_SQL: a link authorisation lapsing in 12 hours');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_9', :'user_a', 'order', gen_random_uuid()::text, 'order', 'link_auth', '1000', '1000', '0',
        null, 'pi_probeLapse09', 'held', (now() - interval '6 days')::text, (now() + interval '3 days')::text]),
  '1'::jsonb, 'HOLD_INSERT_SQL: a link authorisation held late, lapsing in 3 days');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_10', :'user_a', 'order', gen_random_uuid()::text, 'order', 'link', '1000', '1000', '0',
        null, null, 'held', (now() - interval '6 days')::text, null]),
  '1'::jsonb, 'HOLD_INSERT_SQL: a link payment taken at once 6 days ago');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_11', :'user_a', 'order', gen_random_uuid()::text, 'order', 'card', '1000', '1000', '0',
        :'card_1', 'pi_probeLapse11', 'released', (now() - interval '6 days')::text, null]),
  '1'::jsonb, 'HOLD_INSERT_SQL: a PIN hold made 6 days ago and released');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_12', :'user_a', 'order', gen_random_uuid()::text, 'order', 'card', '1000', '1000', '0',
        :'card_1', 'pi_probeLapse12', 'held', (now() - interval '8 days')::text, null]),
  '1'::jsonb, 'HOLD_INSERT_SQL: a PIN hold made 8 days ago (lapsed)');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_13', :'user_a', 'booking', gen_random_uuid()::text, 'order', 'card', '1000', '1000', '0',
        :'card_1', 'pi_probeLapse13', 'held', (now() - interval '6 days')::text, null]),
  '1'::jsonb, 'HOLD_INSERT_SQL: a booking''s PIN hold made 6 days ago (charged off-session after its lapse)');
select is(pg_temp.w($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$, :'sys',
  array[:'hold_14', :'user_a', 'booking', gen_random_uuid()::text, 'order', 'card', '1000', '1000', '0',
        :'card_1', 'pi_probeLapse14', 'held', (now() - interval '8 days')::text, null]),
  '1'::jsonb, 'HOLD_INSERT_SQL: a booking''s PIN hold made 8 days ago (lapsed)');
select is((select jsonb_agg(e ->> 'id' order by n) from jsonb_array_elements(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds,
  lateral (select coalesce(capture_before, created_at + $3 * interval '1 millisecond') as lapses_at) l
  where status = 'held' and (kind = 'link_auth' or (kind = 'card' and ref_type = 'order'))
    and lapses_at > $1 and lapses_at <= $2
  order by lapses_at, id limit $4$sql$, :'sys', array[now()::text, (now() + interval '48 hours')::text, '604800000', '100']))
  with ordinality t(e, n) where e ->> 'id' in (:'hold_7', :'hold_8', :'hold_9', :'hold_10', :'hold_11', :'hold_12', :'hold_13', :'hold_14')),
  jsonb_build_array(:'hold_8', :'hold_7'),
  'HOLDS_LAPSING_SQL: held PIN holds and link authorisations lapsing within 48 hours, soonest first; capture_before before created_at; never a link paid at once, a booking''s PIN hold, a released hold or one lapsed');
select is((select jsonb_agg(e ->> 'id' order by n) from jsonb_array_elements(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds,
  lateral (select coalesce(capture_before, created_at + $3 * interval '1 millisecond') as lapses_at) l
  where status = 'held' and (kind = 'link_auth' or (kind = 'card' and ref_type = 'order'))
    and lapses_at > $1 and lapses_at <= $2
  order by lapses_at, id limit $4$sql$, :'sys', array[now()::text, (now() + interval '12 hours')::text, '604800000', '100']))
  with ordinality t(e, n) where e ->> 'id' in (:'hold_7', :'hold_8', :'hold_9', :'hold_10', :'hold_11', :'hold_12', :'hold_13', :'hold_14')),
  jsonb_build_array(:'hold_8'), 'HOLDS_LAPSING_SQL: a lapse at the window''s end is in it');
select is((select jsonb_agg(e ->> 'id' order by n) from jsonb_array_elements(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds,
  lateral (select coalesce(capture_before, created_at + $3 * interval '1 millisecond') as lapses_at) l
  where status = 'held' and (kind = 'link_auth' or (kind = 'card' and ref_type = 'order'))
    and lapses_at > $1 and lapses_at <= $2
  order by lapses_at, id limit $4$sql$, :'sys', array[(now() + interval '12 hours')::text, (now() + interval '48 hours')::text, '604800000', '100']))
  with ordinality t(e, n) where e ->> 'id' in (:'hold_7', :'hold_8', :'hold_9', :'hold_10', :'hold_11', :'hold_12', :'hold_13', :'hold_14')),
  jsonb_build_array(:'hold_7'), 'HOLDS_LAPSING_SQL: a lapse at the window''s start is not (lapsed by then)');
select is(jsonb_array_length(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds,
  lateral (select coalesce(capture_before, created_at + $3 * interval '1 millisecond') as lapses_at) l
  where status = 'held' and (kind = 'link_auth' or (kind = 'card' and ref_type = 'order'))
    and lapses_at > $1 and lapses_at <= $2
  order by lapses_at, id limit $4$sql$, :'sys', array[now()::text, (now() + interval '48 hours')::text, '604800000', '1'])), 1,
  'HOLDS_LAPSING_SQL reads at most its limit');
select is((select jsonb_agg(e ->> 'id' order by n) from jsonb_array_elements(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds,
  lateral (select coalesce(capture_before, created_at + $3 * interval '1 millisecond') as lapses_at) l
  where status = 'held' and (kind = 'link_auth' or (kind = 'card' and ref_type = 'order'))
    and lapses_at > $1 and lapses_at <= $2
  order by lapses_at, id limit $4$sql$, :'sys', array['1970-01-01T00:00:00.000Z', now()::text, '604800000', '100']))
  with ordinality t(e, n) where e ->> 'id' in (:'hold_7', :'hold_8', :'hold_9', :'hold_10', :'hold_11', :'hold_12', :'hold_13', :'hold_14')),
  jsonb_build_array(:'hold_12'),
  'HOLDS_LAPSING_SQL from the epoch to now: the holds past their lapse and still held (the daily line), never a booking''s PIN hold');

-- Refunds (§12, §20) --------------------------------------------------------------------------------
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[:'refund_1', :'hold_1', :'user_a', 'order', :'order_1', null, 'item_issue', '500', '0', now()::text, null]),
  '1'::jsonb, 'REFUND_INSERT_SQL');
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[:'refund_2', :'hold_1', :'user_a', 'order', :'order_1', null, 'item_issue', '500', '0', now()::text, null]),
  '"23505"'::jsonb, 'one refund per ref, reason, item and part, whatever the key (§20)');
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[:'refund_2', :'hold_1', :'user_a', 'order', :'order_1', null, 'wallet_close', '500', '0', now()::text, null]),
  '"23514"'::jsonb, 'only the contract''s reason kinds');
-- In a transaction of their own, undone: the refunds counted below stay as they are.
savepoint no_courier;
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[gen_random_uuid()::text, :'hold_1', :'user_a', 'order', :'order_1', null, 'no_courier', '400', '0', now()::text, null]),
  '1'::jsonb, 'no courier could be had and the order is cancelled (0057, D-241)');
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[gen_random_uuid()::text, :'hold_1', :'user_a', 'order', :'order_1', null, 'no_courier_pickup', '400', '0', now()::text, null]),
  '1'::jsonb, 'no courier could be had and the customer collects it');
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[gen_random_uuid()::text, :'hold_1', :'user_a', 'order', :'order_1', null, 'no_courier', '400', '0', now()::text, null]),
  '"23505"'::jsonb, 'and that too is given back once');
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[gen_random_uuid()::text, :'hold_1', :'user_a', 'order', :'order_1', null, 'no_courier_pickup', '400', '0', now()::text, null]),
  '"23505"'::jsonb, 'as is the delivery fee');
rollback to savepoint no_courier;
select is(pg_temp.w($sql$select count(*)::int as count,
  coalesce(sum(amount_cents), 0)::bigint as cents from wallet.refunds
  where user_id = $1 and reason_kind = 'item_issue' and created_at >= $2$sql$, :'sys', array[:'user_a', (now() - interval '30 days')::text]),
  '[{"count": 1, "cents": 500}]'::jsonb, 'PHOTO_REFUNDS_SQL');
select is(jsonb_array_length(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, item_id, part, reason_kind,
  amount_cents, points_returned, created_at from wallet.refunds
  where ref_type = $1 and ref_id = $2 order by created_at, id$sql$, :'as_v', array['order', :'order_1'])), 1,
  'REFUNDS_FOR_SQL: the vendor sees the refund on its own sale');
select is(pg_temp.w($sql$select id, hold_id, user_id, ref_type, ref_id, item_id, part, reason_kind,
  amount_cents, points_returned, created_at from wallet.refunds
  where ref_type = $1 and ref_id = $2 order by created_at, id$sql$, :'as_w', array['order', :'order_1']), '[]'::jsonb, 'another vendor does not');
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format('update wallet.refunds set amount_cents = 1 where id = %L', :'refund_1')),
  '42501', 'a refund is never changed');
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[:'refund_3', :'hold_1', :'user_a', 'order', :'order_1', null, 'goodwill', '100', '0', now()::text, null]),
  '1'::jsonb, 'REFUND_INSERT_SQL: a goodwill refund');
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[:'refund_4', :'hold_1', :'user_a', 'order', :'order_1', null, 'goodwill', '100', '0', now()::text, null]),
  '1'::jsonb, 'a second goodwill refund on the same ref is its own refund (only its key repeats it)');
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[gen_random_uuid()::text, :'hold_1', :'user_a', 'order', :'order_1', null, 'item_issue', '300', '0', now()::text, 'delivery_extra']),
  '1'::jsonb, 'the courier extra''s refund for the same reason is a refund of its own (0052, D-223)');
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[gen_random_uuid()::text, :'hold_1', :'user_a', 'order', :'order_1', null, 'item_issue', '300', '0', now()::text, 'delivery_extra']),
  '"23505"'::jsonb, 'and it too is given once');
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[gen_random_uuid()::text, :'hold_1', :'user_a', 'order', :'order_1', null, 'delivery_failed', '300', '0', now()::text, 'final_extra']),
  '"23514"'::jsonb, 'only a booking has a final extra to give back');
select is(pg_temp.w($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[gen_random_uuid()::text, :'hold_1', :'user_a', 'order', :'order_1', null, 'delivery_failed', '300', '0', now()::text, 'tip']),
  '"23514"'::jsonb, 'a refund names only a payment a hold can name');

-- Dovo Points (§6, D-089) ---------------------------------------------------------------------------
select is(pg_temp.w($sql$insert into wallet.points_entries (id, user_id, kind, points,
  ref_type, ref_id, entry_key, available_at, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (entry_key) do nothing returning id$sql$, :'sys',
  array[:'pts_1', :'user_a', 'earn', '1', 'order', :'order_1', 'earn:order:probe1', (now() + interval '7 days')::text, now()::text]),
  jsonb_build_array(jsonb_build_object('id', :'pts_1')), 'POINTS_INSERT_SQL: earned, arriving in 7 days');
select is(pg_temp.w($sql$insert into wallet.points_entries (id, user_id, kind, points,
  ref_type, ref_id, entry_key, available_at, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (entry_key) do nothing returning id$sql$, :'sys',
  array[:'pts_2', :'user_a', 'earn', '1', 'order', :'order_1', 'earn:order:probe1', now()::text, now()::text]),
  '[]'::jsonb, 'POINTS_INSERT_SQL: one entry per key');
select is(pg_temp.w($sql$insert into wallet.points_entries (id, user_id, kind, points,
  ref_type, ref_id, entry_key, available_at, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (entry_key) do nothing returning id$sql$, :'sys',
  array[:'pts_2', :'user_a', 'spend', '2', 'order', :'order_1', 'spend:order:probe1', now()::text, now()::text]),
  '"23514"'::jsonb, 'spending is negative, earning positive');
select is(pg_temp.w($sql$insert into wallet.points_entries (id, user_id, kind, points,
  ref_type, ref_id, entry_key, available_at, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (entry_key) do nothing returning id$sql$, :'sys',
  array[:'pts_2', :'user_a', 'topup', '5', null, null, 'topup:probe', now()::text, now()::text]),
  '"23514"'::jsonb, 'points are earned only, never bought (D-089)');
select is(pg_temp.w($sql$select
  coalesce(sum(points) filter (where available_at <= $2), 0)::int as available,
  coalesce(sum(points) filter (where available_at > $2), 0)::int as arriving
  from wallet.points_entries where user_id = $1$sql$, :'sys', array[:'user_a', now()::text]),
  '[{"available": 0, "arriving": 1}]'::jsonb, 'POINTS_BALANCE_SQL');
select is(jsonb_path_query_array(pg_temp.w($sql$select sum(points)::int as points, available_at
  from wallet.points_entries where user_id = $1 and available_at > $2
  group by available_at having sum(points) > 0
  order by available_at limit 50$sql$, :'sys', array[:'user_a', now()::text]), '$[*].points'),
  '[1]'::jsonb, 'POINTS_ARRIVING_SQL: what is still on its way, by the day it arrives (the Vault page, D-156)');
select is(
  pg_temp.try_as('postgres', :'sys', format('update wallet.points_entries set points = 3 where id = %L', :'pts_1')),
  '42501', 'the points ledger is append-only');
select is(pg_temp.w($sql$insert into wallet.points_progress (user_id, carry_cents,
  completed_orders, last_completed_at) values ($1, $2, $3, $4)
  on conflict (user_id) do update set carry_cents = excluded.carry_cents,
  completed_orders = excluded.completed_orders, last_completed_at = excluded.last_completed_at$sql$, :'sys', array[:'user_a', '4000', '1', (now() - interval '13 months')::text]),
  '1'::jsonb, 'PROGRESS_SAVE_SQL: first order');
select is(pg_temp.w($sql$insert into wallet.points_progress (user_id, carry_cents,
  completed_orders, last_completed_at) values ($1, $2, $3, $4)
  on conflict (user_id) do update set carry_cents = excluded.carry_cents,
  completed_orders = excluded.completed_orders, last_completed_at = excluded.last_completed_at$sql$, :'sys', array[:'user_a', '10000', '2', now()::text]),
  '"23514"'::jsonb, 'the carry stays under one point');
select is(pg_temp.w($sql$select user_id, carry_cents, completed_orders, last_completed_at
  from wallet.points_progress where user_id = $1 for update$sql$, :'sys', array[:'user_a']) -> 0 ->> 'completed_orders', '1', 'PROGRESS_LOCK_SQL');
select is(pg_temp.w($sql$select p.user_id from wallet.points_progress p
  where p.last_completed_at < $1
    and (select coalesce(sum(e.points), 0) from wallet.points_entries e where e.user_id = p.user_id) > 0
  order by p.last_completed_at limit $2$sql$, :'sys', array[(now() - interval '12 months')::text, '1000']) @>
  jsonb_build_array(jsonb_build_object('user_id', :'user_a')), true, 'INACTIVE_WITH_POINTS_SQL: 12 months without an order');
select is(pg_temp.w($sql$insert into wallet.points_progress (user_id, carry_cents,
  completed_orders, last_completed_at) values ($1, $2, $3, $4)
  on conflict (user_id) do update set carry_cents = excluded.carry_cents,
  completed_orders = excluded.completed_orders, last_completed_at = excluded.last_completed_at$sql$, :'sys', array[:'user_a', '0', '2', now()::text]), '1'::jsonb, 'PROGRESS_SAVE_SQL: upsert');
select is(pg_temp.w($sql$select user_id, carry_cents, completed_orders, last_completed_at
  from wallet.points_progress where user_id = $1$sql$, :'sys', array[:'user_a']) -> 0 ->> 'completed_orders', '2', 'PROGRESS_SQL');
select is(pg_temp.w($sql$select user_id, carry_cents, completed_orders, last_completed_at
  from wallet.points_progress where user_id = $1$sql$, :'as_v', array[:'user_a']), '[]'::jsonb, 'a vendor reads no points');

-- Chargebacks (§21) ---------------------------------------------------------------------------------
select is(pg_temp.w($sql$insert into wallet.chargebacks (id, dispute_id, hold_id, user_id,
  ref_type, ref_id, vendor_id, amount_cents, status, evidence_due_at, opened_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'sys',
  array[:'cb_1', 'du_probeDispute1', :'hold_1', :'user_a', 'order', :'order_1', :'vendor_v', '4800', 'open',
        (now() + interval '7 days')::text, now()::text]),
  '1'::jsonb, 'CHARGEBACK_INSERT_SQL');
select is(pg_temp.w($sql$select id, dispute_id, hold_id, user_id, ref_type, ref_id, vendor_id,
  amount_cents, status, evidence_due_at, opened_at, closed_at from wallet.chargebacks
  where dispute_id = $1$sql$, :'sys', array['du_probeDispute1']) -> 0 ->> 'id', :'cb_1', 'CHARGEBACK_BY_DISPUTE_SQL');
-- Stripe's dispute ids: du_ now (above), dp_ on older disputes; nothing else (review L5). Closed
-- cases, so the open total below is unchanged.
select is(pg_temp.w($sql$insert into wallet.chargebacks (id, dispute_id, hold_id, user_id,
  ref_type, ref_id, vendor_id, amount_cents, status, evidence_due_at, opened_at, closed_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)$sql$, :'sys',
  array['00000000-0000-7000-8000-00000000c862', 'dp_probeDispute2', :'hold_1', :'user_a', 'order', :'order_1', :'vendor_v', '100', 'won',
        now()::text, now()::text]),
  '1'::jsonb, 'a dispute id may start dp_');
select is(pg_temp.w($sql$insert into wallet.chargebacks (id, dispute_id, hold_id, user_id,
  ref_type, ref_id, vendor_id, amount_cents, status, evidence_due_at, opened_at, closed_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)$sql$, :'sys',
  array['00000000-0000-7000-8000-00000000c863', 'ch_probeDispute3', :'hold_1', :'user_a', 'order', :'order_1', :'vendor_v', '100', 'won',
        now()::text, now()::text]),
  '"23514"'::jsonb, 'a charge id is not a dispute id');
select is(pg_temp.w($sql$select coalesce(sum(amount_cents), 0)::bigint as cents
  from wallet.chargebacks where vendor_id = $1 and status in ('open', 'evidence_submitted')$sql$, :'sys', array[:'vendor_v']), '[{"cents": 4800}]'::jsonb,
  'OPEN_CHARGEBACKS_SQL: held back from payouts');
select is(pg_temp.w($sql$update wallet.chargebacks set status = $2, closed_at = $3 where id = $1$sql$, :'sys', array[:'cb_1', 'lost', null]), '"23514"'::jsonb,
  'a closed case has its closing time');
select is(pg_temp.w($sql$update wallet.chargebacks set status = $2, closed_at = $3 where id = $1$sql$, :'sys', array[:'cb_1', 'won', now()::text]), '1'::jsonb, 'CHARGEBACK_STATUS_SQL');
select is(pg_temp.w($sql$select id, dispute_id, hold_id, user_id, ref_type, ref_id, vendor_id,
  amount_cents, status, evidence_due_at, opened_at, closed_at from wallet.chargebacks where id = $1$sql$, :'as_v', array[:'cb_1']) -> 0 ->> 'status', 'won', 'CHARGEBACK_SQL: its vendor reads the case');
select is(pg_temp.w($sql$select id, dispute_id, hold_id, user_id, ref_type, ref_id, vendor_id,
  amount_cents, status, evidence_due_at, opened_at, closed_at from wallet.chargebacks where id = $1$sql$, :'as_w', array[:'cb_1']), '[]'::jsonb, 'another vendor does not');

-- Payouts (§13) and Connect ---------------------------------------------------------------------------
select is(pg_temp.w($sql$insert into wallet.connect_accounts (vendor_id, stripe_account_id)
  values ($1, $2) on conflict (vendor_id) do nothing$sql$, :'sys', array[:'vendor_v', 'acct_probeVendor1']), '1'::jsonb, 'CONNECT_INSERT_SQL');
select is(pg_temp.w($sql$insert into wallet.connect_accounts (vendor_id, stripe_account_id)
  values ($1, $2) on conflict (vendor_id) do nothing$sql$, :'sys', array[:'vendor_v', 'acct_probeVendor2']), '0'::jsonb,
  'CONNECT_INSERT_SQL: one recipient account per vendor');
select is(pg_temp.w($sql$select stripe_account_id from wallet.connect_accounts where vendor_id = $1$sql$, :'sys', array[:'vendor_v']), '[{"stripe_account_id": "acct_probeVendor1"}]'::jsonb, 'CONNECT_SQL');
select is(pg_temp.w($sql$select stripe_account_id from wallet.connect_accounts where vendor_id = $1$sql$, :'as_v', array[:'vendor_v']), '[]'::jsonb, 'a vendor reads no Stripe account id');
select is(pg_temp.w($sql$select vendor_id from wallet.connect_accounts where stripe_account_id = $1$sql$, :'sys', array['acct_probeVendor1']), jsonb_build_array(jsonb_build_object('vendor_id', :'vendor_v')), 'CONNECT_VENDOR_SQL: the vendor a connected account belongs to');
select is(pg_temp.w($sql$select vendor_id from wallet.connect_accounts where stripe_account_id = $1$sql$, :'as_v', array['acct_probeVendor1']), '[]'::jsonb, 'a vendor cannot look up connected accounts');
select is(pg_temp.w($sql$insert into wallet.payouts (id, vendor_id, period_from, period_to,
  amount_cents, status, created_at, claimed_at) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'sys',
  array[:'payout_1', :'vendor_v', '2026-11-23', '2026-11-29', '3800', 'pending', now()::text, now()::text]), '1'::jsonb, 'PAYOUT_INSERT_SQL');
select is(pg_temp.w($sql$insert into wallet.payouts (id, vendor_id, period_from, period_to,
  amount_cents, status, created_at, claimed_at) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'sys',
  array[gen_random_uuid()::text, :'vendor_v', '2026-11-23', '2026-11-29', '3800', 'pending', now()::text, now()::text]), '"23505"'::jsonb,
  'one payout per vendor and period');
select is(pg_temp.w($sql$update wallet.payouts set status = $2, stripe_transfer_id = $3,
  sent_at = $4, amount_cents = $5, claimed_at = $6 where id = $1$sql$, :'sys', array[:'payout_1', 'sent', null, now()::text, '3800', null]), '"23514"'::jsonb,
  'a sent payout names its transfer');
select is(pg_temp.w($sql$update wallet.payouts set status = $2, stripe_transfer_id = $3,
  sent_at = $4, amount_cents = $5, claimed_at = $6 where id = $1$sql$, :'sys', array[:'payout_1', 'sent', 'tr_probeTransfer1', now()::text, '3700', now()::text]), '1'::jsonb, 'PAYOUT_SAVE_SQL');
select is(pg_temp.w($sql$select id, vendor_id, period_from::text as period_from, period_to::text as period_to,
  amount_cents, stripe_transfer_id, status, created_at, sent_at, claimed_at from wallet.payouts
  where vendor_id = $1 and period_from = $2 and period_to = $3$sql$, :'sys', array[:'vendor_v', '2026-11-23', '2026-11-29']) -> 0 ->> 'period_from',
  '2026-11-23', 'PAYOUT_FOR_SQL: periods as dates');
select is(jsonb_array_length(pg_temp.w($sql$select id, vendor_id, period_from::text as period_from, period_to::text as period_to,
  amount_cents, stripe_transfer_id, status, created_at, sent_at, claimed_at from wallet.payouts
  where vendor_id = $1 and ($2::text[] is null or status = any($2))
    and ($3::date is null or period_to >= $3) and ($4::date is null or period_from <= $4)
    and ($5::uuid is null or id < $5)
  order by id desc limit $6$sql$, :'as_v', array[:'vendor_v', '{sent}', null, null, null, '50'])), 1,
  'PAYOUTS_SQL: the vendor lists its own');
select is(pg_temp.w($sql$select id, vendor_id, period_from::text as period_from, period_to::text as period_to,
  amount_cents, stripe_transfer_id, status, created_at, sent_at, claimed_at from wallet.payouts
  where vendor_id = $1 and ($2::text[] is null or status = any($2))
    and ($3::date is null or period_to >= $3) and ($4::date is null or period_from <= $4)
    and ($5::uuid is null or id < $5)
  order by id desc limit $6$sql$, :'as_w', array[:'vendor_v', null, null, null, null, '50']), '[]'::jsonb,
  'another vendor lists none of them');
-- The store's owner alone reads payouts, of an approved, paused or closed store (0051).
select is(jsonb_array_length(pg_temp.w('select id from wallet.payouts where vendor_id = $1',
    jsonb_build_object('actor_kind', 'vendor', 'vendor_id', :'vendor_v', 'vendor_role', c.role, 'vendor_status', c.status),
    array[:'vendor_v'])), c.rows, format('payouts: the %s of a store %s reads %s', c.role, c.status, c.rows))
from (values ('owner', 'approved', 1), ('owner', 'paused', 1), ('owner', 'closed', 1),
  ('owner', 'pending', 0), ('manager', 'approved', 0), ('manager', 'paused', 0),
  ('manager', 'closed', 0), ('staff', 'approved', 0)) as c(role, status, rows);
-- What a manager keeps: the sales behind the week's earnings, and the store's payable.
select is(jsonb_array_length(pg_temp.w('select id from wallet.holds where vendor_id = $1 and captured_at is not null',
    jsonb_build_object('actor_kind', 'vendor', 'vendor_id', :'vendor_v', 'vendor_role', 'manager', 'vendor_status', 'approved'),
    array[:'vendor_v'])), 1, 'a manager still reads the store''s sales');
-- The store's refund figure (the owner, 2026-12-23): what refunds took off its payable, no other posting.
select is(pg_temp.w($sql$insert into wallet.ledger_transactions (id, kind, ref_type, ref_id,
  entry_key, created_at) values ($1, $2, $3, $4, $5, $6)
  on conflict (entry_key) do nothing returning id$sql$, :'sys',
  array[:'tx_3', 'refund', 'order', :'order_1', 'refund:order:probe3', now()::text]) -> 0 ->> 'id', :'tx_3',
  'a refund''s posting');
select is(pg_temp.w($sql$insert into wallet.ledger_entries (transaction_id, account, amount_cents)
  select $1, l.account, l.amount_cents
  from jsonb_to_recordset($2::jsonb) as l(account text, amount_cents bigint)$sql$, :'sys', array[:'tx_3', jsonb_build_array(
    jsonb_build_object('account', 'vendor_payable:' || :'vendor_v', 'amount_cents', 1900),
    jsonb_build_object('account', 'refund_expense', 'amount_cents', 691),
    jsonb_build_object('account', 'stripe_clearing', 'amount_cents', -2591))::text]),
  '3'::jsonb, '... 1900 of its 2591 from the store');
select is(pg_temp.w($sql$select coalesce(sum(e.amount_cents), 0)::bigint as refunds
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where e.account = $1 and t.kind = 'refund' and t.created_at >= $2 and t.created_at <= $3$sql$,
    jsonb_build_object('actor_kind', 'vendor', 'vendor_id', c.vendor, 'vendor_role', c.role, 'vendor_status', c.status),
    array['vendor_payable:' || :'vendor_v', (now() + c.starts)::text, (now() + c.starts + interval '1 day')::text]) -> 0 ->> 'refunds',
  c.refunds, format('VENDOR_REFUNDS_SQL: %s', c.what))
from (values (:'vendor_v', 'owner', 'approved', interval '-1 hour', '1900', 'the owner reads the store''s share'),
  (:'vendor_v', 'manager', 'approved', interval '-1 hour', '1900', 'so does a manager (the week on Home)'),
  (:'vendor_v', 'owner', 'closed', interval '-1 hour', '1900', 'and a closed store''s owner (D-047)'),
  (:'vendor_v', 'staff', 'approved', interval '-1 hour', '0', 'staff read none'),
  (:'vendor_v', 'owner', 'pending', interval '-1 hour', '0', 'nor a vendor not yet approved'),
  (:'vendor_w', 'owner', 'approved', interval '-1 hour', '0', 'nor another store'),
  (:'vendor_v', 'owner', 'approved', interval '-2 days', '0', 'a period before it has none'))
  as c(vendor, role, status, starts, refunds, what);
select is(
  pg_temp.as_actor('svc_wallet_app', :'sys', format('delete from wallet.payouts where id = %L', :'payout_1')),
  '42501', 'a payout is never deleted');

-- Keyed answers, Stripe events, the context ----------------------------------------------------------
select is(pg_temp.w($sql$select pg_advisory_xact_lock(hashtextextended($1, 0))$sql$, :'sys', array['hold:probe-key-1']), '[{"pg_advisory_xact_lock": ""}]'::jsonb, 'KEY_LOCK_SQL');
select is(pg_temp.w($sql$insert into wallet.idempotency (method, idempotency_key,
  request_hash, response) values ($1, $2, $3, $4::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'sys', array['hold', 'probe-key-1', repeat('a', 64), '{"holdId": "x"}']),
  '[{"method": "hold"}]'::jsonb, 'KEYED_INSERT_SQL');
select is(pg_temp.w($sql$insert into wallet.idempotency (method, idempotency_key,
  request_hash, response) values ($1, $2, $3, $4::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'sys', array['hold', 'probe-key-1', repeat('b', 64), '{}']),
  '[]'::jsonb, 'KEYED_INSERT_SQL: the first answer stays');
select is(pg_temp.w($sql$select request_hash, response from wallet.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'sys', array['hold', 'probe-key-1']) -> 0 ->> 'request_hash', repeat('a', 64), 'KEYED_SQL');
select is(pg_temp.w($sql$insert into wallet.stripe_events (event_id, type) values ($1, $2)
  on conflict (event_id) do nothing returning event_id$sql$, :'sys', array['evt_probeEvent01', 'charge.refunded']),
  '[{"event_id": "evt_probeEvent01"}]'::jsonb, 'STRIPE_EVENT_SQL: first delivery');
select is(pg_temp.w($sql$insert into wallet.stripe_events (event_id, type) values ($1, $2)
  on conflict (event_id) do nothing returning event_id$sql$, :'sys', array['evt_probeEvent01', 'charge.refunded']),
  '[]'::jsonb, 'STRIPE_EVENT_SQL: a redelivery does nothing');
select is(pg_temp.w($sql$select set_config('app.actor_kind', $1, true),
  set_config('app.vendor_id', $2, true), set_config('app.vendor_role', $3, true),
  set_config('app.vendor_status', $4, true)$sql$, :'nobody', array['vendor', :'vendor_v', 'owner', 'approved']) -> 0 ->> 'set_config',
  'approved', 'SET_ACTOR_SQL');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$, :'nobody', array[:'hold_1']), '[]'::jsonb, 'no actor reads nothing');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$, :'user_ctx', array[:'hold_1']), '[]'::jsonb, 'a customer actor reads nothing here');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$, :'staff_ctx', array[:'hold_1']), '[]'::jsonb, 'nor staff (admin-service asks over RPC)');

-- Erasure (§22, D-091 item 4) ------------------------------------------------------------------------
select is(pg_temp.w($sql$delete from wallet.saved_cards where id = $1$sql$, :'as_v', array[:'card_1']), '0'::jsonb, 'a vendor removes no card');
select is(pg_temp.w($sql$delete from wallet.saved_cards where id = $1$sql$, :'sys', array[:'card_1']), '1'::jsonb, 'CARD_DELETE_SQL');
select is(pg_temp.w($sql$delete from wallet.saved_cards where user_id = $1$sql$, :'sys', array[:'user_a']), '1'::jsonb, 'VAULT_ERASE_CARDS_SQL');
select is(pg_temp.w($sql$delete from wallet.customers where user_id = $1$sql$, :'sys', array[:'user_a']), '1'::jsonb, 'VAULT_ERASE_CUSTOMER_SQL');
select is(pg_temp.w($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$, :'sys', array[:'hold_1']) -> 0 ->> 'status', 'captured',
  'the money records stay (financial records)');

-- Every statement of src/db.ts prepares as svc_wallet_app ----------------------------------------------
select is(jsonb_typeof(pg_temp.param_types($sql$select coalesce(sum(e.amount_cents), 0)::bigint as refunds
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where e.account = $1 and t.kind = 'refund' and t.created_at >= $2 and t.created_at <= $3$sql$)), 'array', 'VENDOR_REFUNDS_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select coalesce(sum(e.amount_cents), 0)::bigint as balance
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where e.account = $1 and ($2::timestamptz is null or t.created_at <= $2)$sql$)), 'array', 'BALANCE_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, user_id, payment_method_id, brand, last4, exp_month, exp_year,
  is_default, created_at from wallet.saved_cards
  where user_id = $1 order by created_at, id$sql$)), 'array', 'CARDS_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$update wallet.saved_cards set is_default = false
  where user_id = $1 and is_default and id <> $2$sql$)), 'array', 'CARD_DEFAULT_CLEAR_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$update wallet.saved_cards set is_default = true
  where user_id = $1 and id = $2 and not is_default$sql$)), 'array', 'CARD_DEFAULT_SET_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$delete from wallet.saved_cards where id = $1$sql$)), 'array', 'CARD_DELETE_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.saved_cards (id, user_id, payment_method_id,
  brand, last4, exp_month, exp_year, is_default, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict do nothing$sql$)), 'array', 'CARD_INSERT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, dispute_id, hold_id, user_id, ref_type, ref_id, vendor_id,
  amount_cents, status, evidence_due_at, opened_at, closed_at from wallet.chargebacks
  where dispute_id = $1$sql$)), 'array', 'CHARGEBACK_BY_DISPUTE_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.chargebacks (id, dispute_id, hold_id, user_id,
  ref_type, ref_id, vendor_id, amount_cents, status, evidence_due_at, opened_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$)), 'array', 'CHARGEBACK_INSERT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, dispute_id, hold_id, user_id, ref_type, ref_id, vendor_id,
  amount_cents, status, evidence_due_at, opened_at, closed_at from wallet.chargebacks where id = $1$sql$)), 'array', 'CHARGEBACK_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$update wallet.chargebacks set status = $2, closed_at = $3 where id = $1$sql$)), 'array', 'CHARGEBACK_STATUS_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.connect_accounts (vendor_id, stripe_account_id)
  values ($1, $2) on conflict (vendor_id) do nothing$sql$)), 'array', 'CONNECT_INSERT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select stripe_account_id from wallet.connect_accounts where vendor_id = $1$sql$)), 'array', 'CONNECT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.customers (user_id, stripe_customer_id)
  values ($1, $2) on conflict (user_id) do nothing$sql$)), 'array', 'CUSTOMER_INSERT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select stripe_customer_id from wallet.customers where user_id = $1$sql$)), 'array', 'CUSTOMER_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds
  where ref_type = $1 and ref_id = $2 order by part <> 'order', created_at, id for update$sql$)), 'array', 'HOLDS_FOR_LOCK_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds
  where ref_type = $1 and ref_id = $2 order by part <> 'order', created_at, id$sql$)), 'array', 'HOLDS_FOR_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds
  where stripe_payment_intent_id = $1$sql$)), 'array', 'HOLD_BY_PI_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind,
  held_cents, amount_cents, points_used, saved_card_id, stripe_payment_intent_id, status,
  created_at, capture_before) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)$sql$)), 'array', 'HOLD_INSERT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1 for update$sql$)), 'array', 'HOLD_LOCK_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$update wallet.holds set amount_cents = $2, status = $3, vendor_id = $4,
  captured_cents = $5, refunded_cents = $6, points_returned = $7, points_earned = $8,
  points_clawed_back = $9, items_subtotal_cents = $10, vendor_tax_cents = $11,
  commission_cents = $12, stripe_payment_intent_id = $13, captured_at = $14 where id = $1$sql$)), 'array', 'HOLD_SAVE_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds where id = $1$sql$)), 'array', 'HOLD_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select p.user_id from wallet.points_progress p
  where p.last_completed_at < $1
    and (select coalesce(sum(e.points), 0) from wallet.points_entries e where e.user_id = p.user_id) > 0
  order by p.last_completed_at limit $2$sql$)), 'array', 'INACTIVE_WITH_POINTS_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.idempotency (method, idempotency_key,
  request_hash, response) values ($1, $2, $3, $4::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$)), 'array', 'KEYED_INSERT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select request_hash, response from wallet.idempotency
  where method = $1 and idempotency_key = $2$sql$)), 'array', 'KEYED_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select pg_advisory_xact_lock(hashtextextended($1, 0))$sql$)), 'array', 'KEY_LOCK_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select e.id::text as id, t.id as transaction_id, t.kind, e.account,
  e.amount_cents, t.ref_type, t.ref_id, t.created_at
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where ($1::text is null or e.account = $1)
    and ($2::text is null or t.ref_type = $2)
    and ($3::uuid is null or t.ref_id = $3)
    and ($4::timestamptz is null or t.created_at >= $4)
    and ($5::timestamptz is null or t.created_at <= $5)
    and ($6::uuid is null or (t.ref_type, t.ref_id) in
         (select h.ref_type, h.ref_id from wallet.holds h where h.user_id = $6))
    and ($7::bigint is null or e.id > $7)
  order by e.id limit $8$sql$)), 'array', 'LEDGER_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select e.account, e.amount_cents from wallet.ledger_entries e
  join wallet.ledger_transactions t on t.id = e.transaction_id
  where t.entry_key = $1 order by e.id$sql$)), 'array', 'LINES_OF_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where session_id = $1$sql$)), 'array', 'LINK_BY_SESSION_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where ref_type = $1 and ref_id = $2 and part = $3 order by created_at desc, id desc limit 1$sql$)), 'array', 'LINK_FOR_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.payment_links (id, hold_id, user_id, ref_type,
  ref_id, part, amount_cents, session_id, url, status, expires_at, created_at, payment_intent_id,
  hold_kind, summary_hash) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
  $15)$sql$)), 'array', 'LINK_INSERT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$update wallet.payment_links set status = $2 where id = $1$sql$)), 'array', 'LINK_STATUS_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$update wallet.payment_links set status = $2
  where id = $1 and status = 'open' returning id$sql$)), 'array', 'LINK_CLOSE_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where payment_intent_id = $1$sql$)), 'array', 'LINK_BY_INTENT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$update wallet.payment_links set failed_attempts = failed_attempts + 1
  where id = $1 and status = 'open' returning failed_attempts$sql$)), 'array', 'LINK_FAILURE_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where user_id = $1 and payment_intent_id is not null and status <> 'paid' and expires_at > $2
    and created_at <= $3
  order by expires_at, id limit 50$sql$)), 'array', 'LINKS_LIVE_FOR_USER_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, hold_id, user_id, ref_type, ref_id, part, amount_cents, session_id, url,
  status, expires_at, created_at, payment_intent_id, hold_kind, failed_attempts, summary_hash from wallet.payment_links
  where status = 'open' and payment_intent_id is not null and expires_at < $1
  order by id <= $2, id limit $3$sql$)), 'array', 'LINKS_EXPIRED_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select coalesce(sum(amount_cents), 0)::bigint as cents
  from wallet.chargebacks where vendor_id = $1 and status in ('open', 'evidence_submitted')$sql$)), 'array', 'OPEN_CHARGEBACKS_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select count(*)::int as n from wallet.holds
  where user_id = $1 and status = 'held'$sql$)), 'array', 'OPEN_HOLDS_SQL prepares');
select is(pg_temp.param_types($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds,
  lateral (select coalesce(capture_before, created_at + $3 * interval '1 millisecond') as lapses_at) l
  where status = 'held' and (kind = 'link_auth' or (kind = 'card' and ref_type = 'order'))
    and lapses_at > $1 and lapses_at <= $2
  order by lapses_at, id limit $4$sql$),
  '["timestamp with time zone", "timestamp with time zone", "double precision", "bigint"]'::jsonb,
  'HOLDS_LAPSING_SQL prepares: its bounds as times, the life as a number of ms, the limit');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, vendor_id, period_from::text as period_from, period_to::text as period_to,
  amount_cents, stripe_transfer_id, status, created_at, sent_at, claimed_at from wallet.payouts
  where vendor_id = $1 and ($2::text[] is null or status = any($2))
    and ($3::date is null or period_to >= $3) and ($4::date is null or period_from <= $4)
    and ($5::uuid is null or id < $5)
  order by id desc limit $6$sql$)), 'array', 'PAYOUTS_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, vendor_id, period_from::text as period_from, period_to::text as period_to,
  amount_cents, stripe_transfer_id, status, created_at, sent_at, claimed_at from wallet.payouts
  where vendor_id = $1 and period_from = $2 and period_to = $3$sql$)), 'array', 'PAYOUT_FOR_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.payouts (id, vendor_id, period_from, period_to,
  amount_cents, status, created_at, claimed_at) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$)), 'array', 'PAYOUT_INSERT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$update wallet.payouts set status = $2, stripe_transfer_id = $3,
  sent_at = $4, amount_cents = $5, claimed_at = $6 where id = $1$sql$)), 'array', 'PAYOUT_SAVE_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select count(*)::int as count,
  coalesce(sum(amount_cents), 0)::bigint as cents from wallet.refunds
  where user_id = $1 and reason_kind = 'item_issue' and created_at >= $2$sql$)), 'array', 'PHOTO_REFUNDS_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select
  coalesce(sum(points) filter (where available_at <= $2), 0)::int as available,
  coalesce(sum(points) filter (where available_at > $2), 0)::int as arriving
  from wallet.points_entries where user_id = $1$sql$)), 'array', 'POINTS_BALANCE_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select sum(points)::int as points, available_at
  from wallet.points_entries where user_id = $1 and available_at > $2
  group by available_at having sum(points) > 0
  order by available_at limit 50$sql$)), 'array', 'POINTS_ARRIVING_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.points_entries (id, user_id, kind, points,
  ref_type, ref_id, entry_key, available_at, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (entry_key) do nothing returning id$sql$)), 'array', 'POINTS_INSERT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.ledger_entries (transaction_id, account, amount_cents)
  select $1, l.account, l.amount_cents
  from jsonb_to_recordset($2::jsonb) as l(account text, amount_cents bigint)$sql$)), 'array', 'POST_LINES_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.ledger_transactions (id, kind, ref_type, ref_id,
  entry_key, created_at) values ($1, $2, $3, $4, $5, $6)
  on conflict (entry_key) do nothing returning id$sql$)), 'array', 'POST_TX_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select user_id, carry_cents, completed_orders, last_completed_at
  from wallet.points_progress where user_id = $1 for update$sql$)), 'array', 'PROGRESS_LOCK_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.points_progress (user_id, carry_cents,
  completed_orders, last_completed_at) values ($1, $2, $3, $4)
  on conflict (user_id) do update set carry_cents = excluded.carry_cents,
  completed_orders = excluded.completed_orders, last_completed_at = excluded.last_completed_at$sql$)), 'array', 'PROGRESS_SAVE_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select user_id, carry_cents, completed_orders, last_completed_at
  from wallet.points_progress where user_id = $1$sql$)), 'array', 'PROGRESS_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, hold_id, user_id, ref_type, ref_id, item_id, part, reason_kind,
  amount_cents, points_returned, created_at from wallet.refunds
  where ref_type = $1 and ref_id = $2 order by created_at, id$sql$)), 'array', 'REFUNDS_FOR_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.refunds (id, hold_id, user_id, ref_type, ref_id,
  item_id, reason_kind, amount_cents, points_returned, created_at, part)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$)), 'array', 'REFUND_INSERT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select set_config('app.actor_kind', $1, true),
  set_config('app.vendor_id', $2, true), set_config('app.vendor_role', $3, true),
  set_config('app.vendor_status', $4, true)$sql$)), 'array', 'SET_ACTOR_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$insert into wallet.stripe_events (event_id, type) values ($1, $2)
  on conflict (event_id) do nothing returning event_id$sql$)), 'array', 'STRIPE_EVENT_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select user_id from wallet.customers where stripe_customer_id = $1$sql$)), 'array', 'USER_BY_CUSTOMER_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$delete from wallet.saved_cards where user_id = $1$sql$)), 'array', 'VAULT_ERASE_CARDS_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$delete from wallet.customers where user_id = $1$sql$)), 'array', 'VAULT_ERASE_CUSTOMER_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select distinct substr(account, 16) as vendor_id
  from wallet.ledger_entries where account like 'vendor\_payable:%' and account > $1
  order by 1 limit $2$sql$)), 'array', 'VENDORS_WITH_PAYABLE_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select coalesce(-sum(e.amount_cents), 0)::bigint as due
  from wallet.ledger_entries e join wallet.ledger_transactions t on t.id = e.transaction_id
  where e.account = $1 and (e.amount_cents > 0 or t.created_at <= $2)$sql$)), 'array', 'VENDOR_DUE_SQL prepares');
select is(jsonb_typeof(pg_temp.param_types($sql$select id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
  points_used, saved_card_id, stripe_payment_intent_id, status, vendor_id, captured_cents,
  refunded_cents, points_returned, points_earned, points_clawed_back, items_subtotal_cents,
  vendor_tax_cents, commission_cents, created_at, captured_at, capture_before from wallet.holds
  where vendor_id = $1 and status = 'captured' and captured_at >= $2 and captured_at <= $3
  order by captured_at, id$sql$)), 'array', 'VENDOR_SALES_SQL prepares');

select * from finish();
rollback;
