-- auth-security-service, trades bookings Task 3 PR 3b (D-169 M2, D-170): the statement src/db.ts
-- sends to end a booking's open links of one purpose, run verbatim as svc_auth_app with the context
-- withSystemActor sets (test/db.test.ts checks the text is the one in src/db.ts). Used up by
-- order-booking (`consumeSecureLinks`, $5 false) or voided by a revised price ($5 true). Every row
-- is added here and rolled back with it; the file is one transaction, so now() is the same
-- throughout and older rows are written with explicit times.
\ir helpers.psql
select plan(6);

\set u1 00000000-0000-4000-8000-0000000040c1
\set u2 00000000-0000-4000-8000-0000000040c2
\set b1 00000000-0000-7000-8000-0000000040d1
\set b2 00000000-0000-7000-8000-0000000040d2
\set l1 00000000-0000-7000-8000-0000000040e1
\set l2 00000000-0000-7000-8000-0000000040e2
\set l3 00000000-0000-7000-8000-0000000040e3
\set l4 00000000-0000-7000-8000-0000000040e4
\set l5 00000000-0000-7000-8000-0000000040e5
\set l6 00000000-0000-7000-8000-0000000040e6
\set hash 'abababababababababababababababababababababababababababababababab'

-- Runs `p_sql` as svc_auth_app with actor kind `p_kind` and returns its rows as a JSON array, or
-- the SQLSTATE as a JSON string (09's helper).
create function pg_temp.rows40(p_sql text, p_kind text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using p[1], p[2], p[3], p[4], p[5];
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- Rows are written and read as svc_auth_app in the system context (the runner owns no table).
set local role svc_auth_app;
do $$ begin perform set_config('app.actor_kind', 'system', true); end $$;
insert into authsec.secure_links (id, token_hash, user_id, purpose, ref_type, ref_id, amount_cents,
    summary_hash, created_at, expires_at)
  values
    -- The booking's open final price: the one that ends.
    (:'l1', repeat('1', 64), :'u1', 'final_price', 'booking', :'b1', 22700, :'hash', now(), now() + interval '24 hours'),
    -- Another booking's, a late cancel of the same booking, another person's: untouched.
    (:'l2', repeat('2', 64), :'u1', 'final_price', 'booking', :'b2', 22700, :'hash', now(), now() + interval '24 hours'),
    (:'l3', repeat('3', 64), :'u1', 'late_cancel', 'booking', :'b1', 9900, :'hash', now(), now() + interval '30 minutes'),
    (:'l4', repeat('4', 64), :'u2', 'final_price', 'booking', :'b1', null, :'hash', now(), now() + interval '24 hours'),
    -- Expired: already dead, never counted.
    (:'l5', repeat('5', 64), :'u1', 'final_price', 'booking', :'b1', null, :'hash',
      now() - interval '25 hours', now() - interval '1 hour');
reset role;
do $$ begin perform set_config('app.actor_kind', '', true); end $$;

select is(
  pg_temp.rows40($sql$update authsec.secure_links set used_at = now(),
    voided_at = case when $5::boolean then now() else null end
  where user_id = $1::uuid and purpose = $2::text and ref_type = $3::text and ref_id = $4::uuid
    and used_at is null and expires_at > now()
  returning id$sql$, null, array[:'u1', 'final_price', 'booking', :'b1', 'false']),
  '[]'::jsonb, 'LINKS_REF_END_SQL without the system context ends nothing');

select is(
  pg_temp.rows40($sql$update authsec.secure_links set used_at = now(),
    voided_at = case when $5::boolean then now() else null end
  where user_id = $1::uuid and purpose = $2::text and ref_type = $3::text and ref_id = $4::uuid
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'u1', 'final_price', 'booking', :'b1', 'false']),
  jsonb_build_array(jsonb_build_object('id', :'l1')),
  'LINKS_REF_END_SQL ends only that person''s live links of that purpose and booking');

set local role svc_auth_app;
do $$ begin perform set_config('app.actor_kind', 'system', true); end $$;
select is(
  (select jsonb_agg(jsonb_build_object('id', id, 'used', used_at is not null,
     'voided', voided_at is not null) order by id)
   from authsec.secure_links where id in (:'l1', :'l2', :'l3', :'l4', :'l5')),
  jsonb_build_array(
    jsonb_build_object('id', :'l1', 'used', true, 'voided', false),
    jsonb_build_object('id', :'l2', 'used', false, 'voided', false),
    jsonb_build_object('id', :'l3', 'used', false, 'voided', false),
    jsonb_build_object('id', :'l4', 'used', false, 'voided', false),
    jsonb_build_object('id', :'l5', 'used', false, 'voided', false)),
  'used up by order-booking: used, not voided; nothing else touched');
reset role;
do $$ begin perform set_config('app.actor_kind', '', true); end $$;

select is(
  pg_temp.rows40($sql$update authsec.secure_links set used_at = now(),
    voided_at = case when $5::boolean then now() else null end
  where user_id = $1::uuid and purpose = $2::text and ref_type = $3::text and ref_id = $4::uuid
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'u1', 'final_price', 'booking', :'b1', 'false']),
  '[]'::jsonb, 'a second call finds none open (idempotent by nature)');

set local role svc_auth_app;
do $$ begin perform set_config('app.actor_kind', 'system', true); end $$;
insert into authsec.secure_links (id, token_hash, user_id, purpose, ref_type, ref_id, amount_cents,
    summary_hash, created_at, expires_at)
  values (:'l6', repeat('6', 64), :'u1', 'final_price', 'booking', :'b1', 15000, :'hash', now(),
    now() + interval '24 hours');
reset role;
do $$ begin perform set_config('app.actor_kind', '', true); end $$;

select is(
  pg_temp.rows40($sql$update authsec.secure_links set used_at = now(),
    voided_at = case when $5::boolean then now() else null end
  where user_id = $1::uuid and purpose = $2::text and ref_type = $3::text and ref_id = $4::uuid
    and used_at is null and expires_at > now()
  returning id$sql$, 'system', array[:'u1', 'final_price', 'booking', :'b1', 'true']),
  jsonb_build_array(jsonb_build_object('id', :'l6')), 'a revised price voids the earlier page');

set local role svc_auth_app;
do $$ begin perform set_config('app.actor_kind', 'system', true); end $$;
select is(
  (select jsonb_build_object('used', used_at is not null, 'voided', voided_at is not null)
   from authsec.secure_links where id = :'l6'),
  '{"used": true, "voided": true}'::jsonb, 'a voided link is also used, so no single-use check takes it');
reset role;
do $$ begin perform set_config('app.actor_kind', '', true); end $$;

select * from finish();
rollback;
