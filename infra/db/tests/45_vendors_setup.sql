-- vendor-service: Get started step 2 for a store not yet approved (0045, D-190). The first
-- location's ways, prep time and travel radius (columns, checks, the column guard) and its opening
-- hours, which an applicant (`applied` or `under_review`) now writes and reads for its own store
-- only; paused, rejected and closed stores, the staff role, another store and no context are
-- refused. Runs the new statements of services/vendor-service/src/db.ts verbatim as
-- svc_vendor_app (test/db.test.ts keeps each text equal). Every row is added here and rolled back.
\ir helpers.psql
select plan(47);

\set va 00000000-0000-7000-8000-00000000e001
\set vb 00000000-0000-7000-8000-00000000e002
\set vp 00000000-0000-7000-8000-00000000e003
\set vr 00000000-0000-7000-8000-00000000e004
\set la 00000000-0000-7000-8000-00000000e011
\set lb 00000000-0000-7000-8000-00000000e012
\set lp 00000000-0000-7000-8000-00000000e013
\set lr 00000000-0000-7000-8000-00000000e014

-- As 25_vendors.sql: `p_sql` as svc_vendor_app with the context `p_ctx`, $n from `p_args`; rows as
-- JSON for a select, else the row count, or the SQLSTATE as a JSON string.
create function pg_temp.v(p_sql text, p_ctx jsonb, p_args text[] default '{}') returns jsonb
language plpgsql as $$
declare
  s text := p_sql;
  i int;
  n bigint;
  out jsonb;
  k text;
begin
  for i in reverse coalesce(array_length(p_args, 1), 0)..1 loop
    s := regexp_replace(s, '\$' || i || '(?![0-9])', coalesce(quote_literal(p_args[i]), 'NULL'), 'g');
  end loop;
  begin
    execute 'set local role svc_vendor_app';
    foreach k in array array['actor_kind', 'vendor_id', 'vendor_role', 'vendor_status', 'staff_role'] loop
      perform set_config('app.' || k, coalesce(p_ctx ->> k, ''), true);
    end loop;
    if s ~* '^\s*(select|with)' or s ~* '\mreturning\M' then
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
  foreach k in array array['actor_kind', 'vendor_id', 'vendor_role', 'vendor_status', 'staff_role'] loop
    perform set_config('app.' || k, '', true);
  end loop;
  return out;
end
$$;

create function pg_temp.ctx(p_vendor text, p_role text, p_status text) returns jsonb
language sql as $$
  select jsonb_build_object('actor_kind', 'vendor', 'vendor_id', p_vendor, 'vendor_role', p_role,
    'vendor_status', p_status)
$$;

\set sys '{"actor_kind": "system"}'
select pg_temp.ctx(:'va', 'owner', 'applied') as a_owner \gset
select pg_temp.ctx(:'va', 'staff', 'applied') as a_staff \gset
select pg_temp.ctx(:'vb', 'manager', 'under_review') as b_mgr \gset
select pg_temp.ctx(:'vp', 'owner', 'paused') as p_owner \gset
select pg_temp.ctx(:'vr', 'owner', 'rejected') as r_owner \gset

-- Fixtures: an applied grocer A, a trade B under review, a paused store, a rejected one; no point.
select is(pg_temp.v($sql$insert into vendors.vendors (id, kind, legal_name, display_name, status)
  values ($1, $2, 'X Inc.', 'X', $3)$sql$, :'sys', array[v, k, s]), '1'::jsonb, 'seed vendor ' || s)
  from (values (:'va', 'product', 'applied'), (:'vb', 'service', 'under_review'),
               (:'vp', 'product', 'paused'), (:'vr', 'product', 'rejected')) x(v, k, s);
select is(pg_temp.v($sql$insert into vendors.vendor_locations (id, vendor_id, line1, city, province,
  postal_code, timezone) values ($1, $2, '1 Main St', 'Winnipeg', 'MB', 'R3C 1A1', 'America/Winnipeg')$sql$,
  :'sys', array[l, v]), '1'::jsonb, 'seed location of ' || v)
  from (values (:'la', :'va'), (:'lb', :'vb'), (:'lp', :'vp'), (:'lr', :'vr')) x(l, v);

-- Columns and their checks ----------------------------------------------------------------------
select is(
  (select array_agg(column_name::text || ':' || data_type || ':' || is_nullable order by column_name)
   from information_schema.columns where table_schema = 'vendors' and table_name = 'vendor_locations'
     and column_name in ('service_places', 'prep_minutes', 'travel_radius_m')),
  array['prep_minutes:integer:YES', 'service_places:ARRAY:NO', 'travel_radius_m:integer:YES'],
  'vendor_locations has service_places (not null), prep_minutes and travel_radius_m');
select is((select service_places from vendors.vendor_locations where id = :'la'), '{}'::text[],
  'service_places is empty by default');

-- SETUP_SAVE_SQL ---------------------------------------------------------------------------------
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, service_places = $4::text[], prep_minutes = $5, travel_radius_m = $6
  where id = $1 and vendor_id = $7$sql$, :'a_owner',
  array[:'la', 'true', 'false', '{}', '20', null, :'va']),
  '1'::jsonb, 'SETUP_SAVE_SQL: an applicant owner sets its own location');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, service_places = $4::text[], prep_minutes = $5, travel_radius_m = $6
  where id = $1 and vendor_id = $7$sql$, :'b_mgr',
  array[:'lb', 'false', 'false', '{vendor_place,customer_place}', null, '15000', :'vb']),
  '1'::jsonb, 'SETUP_SAVE_SQL: a manager of a trade under review sets both places and a radius');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, service_places = $4::text[], prep_minutes = $5, travel_radius_m = $6
  where id = $1 and vendor_id = $7$sql$, :'a_owner',
  array[:'lb', 'true', 'true', '{}', null, null, :'vb']),
  '0'::jsonb, 'SETUP_SAVE_SQL: not another store''s location, even naming its vendor');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, service_places = $4::text[], prep_minutes = $5, travel_radius_m = $6
  where id = $1 and vendor_id = $7$sql$, '{}'::jsonb,
  array[:'la', 'true', 'true', '{}', null, null, :'va']),
  '0'::jsonb, 'SETUP_SAVE_SQL: nothing set changes nothing');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, service_places = $4::text[], prep_minutes = $5, travel_radius_m = $6
  where id = $1 and vendor_id = $7$sql$, :'b_mgr',
  array[:'lb', 'false', 'false', '{at_home}', null, null, :'vb']),
  '"23514"'::jsonb, 'a place outside vendor_place and customer_place is refused');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, service_places = $4::text[], prep_minutes = $5, travel_radius_m = $6
  where id = $1 and vendor_id = $7$sql$, :'b_mgr',
  array[:'lb', 'false', 'false', '{vendor_place,vendor_place}', null, null, :'vb']),
  '"23514"'::jsonb, 'a place given twice is refused');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, service_places = $4::text[], prep_minutes = $5, travel_radius_m = $6
  where id = $1 and vendor_id = $7$sql$, :'a_owner',
  array[:'la', 'true', 'false', '{}', '1', null, :'va']),
  '"23514"'::jsonb, 'a prep time under 5 minutes is refused');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, service_places = $4::text[], prep_minutes = $5, travel_radius_m = $6
  where id = $1 and vendor_id = $7$sql$, :'b_mgr',
  array[:'lb', 'false', 'false', '{customer_place}', null, '200000', :'vb']),
  '"23514"'::jsonb, 'a travel radius over 100 km is refused');
-- The column guard: a vendor's person may write the new columns and still nothing else.
select is(pg_temp.v($sql$update vendors.vendor_locations set line1 = '9 Other St' where id = $1$sql$,
  :'a_owner', array[:'la']), '"42501"'::jsonb, 'the column guard still refuses the address');

-- SETUP_SQL and SETUP_LOCK_SQL -------------------------------------------------------------------
select is(pg_temp.v($sql$select id, vendor_id, pickup_enabled, delivery_enabled, service_places,
  prep_minutes, travel_radius_m from vendors.vendor_locations
  where vendor_id = $1 order by created_at, id limit 1$sql$, :'b_mgr', array[:'vb']),
  jsonb_build_array(jsonb_build_object('id', :'lb', 'vendor_id', :'vb', 'pickup_enabled', false,
    'delivery_enabled', false, 'service_places', jsonb_build_array('vendor_place', 'customer_place'),
    'prep_minutes', null, 'travel_radius_m', 15000)),
  'SETUP_SQL: the store''s first location as saved, without a point');
select is(pg_temp.v($sql$select id, vendor_id, pickup_enabled, delivery_enabled, service_places,
  prep_minutes, travel_radius_m from vendors.vendor_locations
  where vendor_id = $1 order by created_at, id limit 1$sql$, :'a_owner', array[:'vb']), '[]'::jsonb,
  'SETUP_SQL: not another store''s');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, pickup_enabled, delivery_enabled, service_places,
  prep_minutes, travel_radius_m from vendors.vendor_locations
  where vendor_id = $1 order by created_at, id limit 1 for update$sql$, :'a_owner', array[:'va'])), 1,
  'SETUP_LOCK_SQL: its own, locked');
select is(pg_temp.v($sql$select id, vendor_id, pickup_enabled, delivery_enabled, service_places,
  prep_minutes, travel_radius_m from vendors.vendor_locations
  where vendor_id = $1 order by created_at, id limit 1 for update$sql$, '{}'::jsonb, array[:'va']),
  '[]'::jsonb, 'SETUP_LOCK_SQL: nothing set reads nothing');

-- Hours before approval (the statements of 25_vendors.sql) --------------------------------------
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, :'a_owner', array[:'la', '1', '09:00', '18:00']),
  '1'::jsonb, 'HOURS_INSERT_SQL: an applied owner sets its hours');
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, :'b_mgr', array[:'lb', '2', '08:00', '23:59']),
  '1'::jsonb, 'HOURS_INSERT_SQL: a manager of a store under review sets its hours');
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, :'a_staff', array[:'la', '3', '09:00', '18:00']),
  '"42501"'::jsonb, 'HOURS_INSERT_SQL: not the staff role');
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, :'a_owner', array[:'lb', '3', '09:00', '18:00']),
  '"42501"'::jsonb, 'HOURS_INSERT_SQL: not on another applicant''s location');
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, :'p_owner', array[:'lp', '1', '09:00', '18:00']),
  '"42501"'::jsonb, 'HOURS_INSERT_SQL: not a paused store');
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, :'r_owner', array[:'lr', '1', '09:00', '18:00']),
  '"42501"'::jsonb, 'HOURS_INSERT_SQL: not a rejected store');
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, pg_temp.ctx(:'va', 'owner', 'closed'),
  array[:'la', '4', '09:00', '18:00']),
  '"42501"'::jsonb, 'HOURS_INSERT_SQL: not a closed store');
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, '{}'::jsonb, array[:'la', '5', '09:00', '18:00']),
  '"42501"'::jsonb, 'HOURS_INSERT_SQL: nothing set is refused');
select is(pg_temp.v($sql$select location_id, weekday, to_char(opens, 'HH24:MI') as opens,
  to_char(closes, 'HH24:MI') as closes from vendors.vendor_hours
  where location_id = any($1::uuid[]) order by location_id, weekday, opens$sql$, :'a_owner',
  array['{' || :'la' || ',' || :'lb' || '}']),
  jsonb_build_array(jsonb_build_object('location_id', :'la', 'weekday', 1, 'opens', '09:00',
    'closes', '18:00')),
  'HOURS_SQL: an applicant reads its own hours, never another''s');
select is(pg_temp.v($sql$select location_id, weekday, to_char(opens, 'HH24:MI') as opens,
  to_char(closes, 'HH24:MI') as closes from vendors.vendor_hours
  where location_id = any($1::uuid[]) order by location_id, weekday, opens$sql$, :'a_staff',
  array['{' || :'la' || '}'])::text <> '[]', true,
  'HOURS_SQL: the staff role of an applicant still reads');
select is(pg_temp.v($sql$select location_id, weekday, to_char(opens, 'HH24:MI') as opens,
  to_char(closes, 'HH24:MI') as closes from vendors.vendor_hours
  where location_id = any($1::uuid[]) order by location_id, weekday, opens$sql$,
  pg_temp.ctx(:'va', 'owner', 'rejected'), array['{' || :'la' || '}']), '[]'::jsonb,
  'HOURS_SQL: a store whose status is no longer applied or under review reads nothing');
select is(pg_temp.v($sql$delete from vendors.vendor_hours where location_id = $1$sql$, :'a_owner',
  array[:'lb']), '0'::jsonb, 'HOURS_DELETE_SQL: not another applicant''s');
select is(pg_temp.v($sql$delete from vendors.vendor_hours where location_id = $1$sql$, :'a_staff',
  array[:'la']), '0'::jsonb, 'HOURS_DELETE_SQL: not the staff role');
select is(pg_temp.v($sql$delete from vendors.vendor_hours where location_id = $1$sql$, :'b_mgr',
  array[:'lb']), '1'::jsonb, 'HOURS_DELETE_SQL: a manager of a store under review replaces its own');
select is(pg_temp.v($sql$delete from vendors.vendor_hours where location_id = $1$sql$, :'a_owner',
  array[:'la']), '1'::jsonb, 'HOURS_DELETE_SQL: an applied owner replaces its own');
-- Hours that exist on a paused and a rejected store (written while each was approved): neither
-- reads nor removes them now.
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, pg_temp.ctx(v, 'owner', 'approved'),
  array[l, '1', '09:00', '18:00']), '1'::jsonb, 'seed hours of ' || v)
  from (values (:'lp', :'vp'), (:'lr', :'vr')) x(l, v);
select is(pg_temp.v($sql$select location_id, weekday, to_char(opens, 'HH24:MI') as opens,
  to_char(closes, 'HH24:MI') as closes from vendors.vendor_hours
  where location_id = any($1::uuid[]) order by location_id, weekday, opens$sql$, :'p_owner',
  array['{' || :'lp' || '}']), '[]'::jsonb, 'HOURS_SQL: a paused store reads none of its hours');
select is(pg_temp.v($sql$delete from vendors.vendor_hours where location_id = $1$sql$, :'p_owner',
  array[:'lp']), '0'::jsonb, 'HOURS_DELETE_SQL: a paused store removes none');
select is(pg_temp.v($sql$delete from vendors.vendor_hours where location_id = $1$sql$, :'r_owner',
  array[:'lr']), '0'::jsonb, 'HOURS_DELETE_SQL: a rejected store removes none');

-- Closures stay an approved store's ------------------------------------------------------------
select is(pg_temp.v($sql$insert into vendors.vendor_closures (id, location_id, starts_at,
  ends_at, reason) values ($1, $2, $3, $4, $5)$sql$, :'a_owner',
  array['00000000-0000-7000-8000-00000000e081', :'la', '2026-12-25 00:00+00', '2026-12-26 00:00+00', null]),
  '"42501"'::jsonb, 'CLOSURE_INSERT_SQL: still not before approval');

-- The policies' text: an approved store keeps exactly its rights, applicants gain only these.
select is(
  (select array_agg(policyname::text order by policyname) from pg_policies
   where schemaname = 'vendors' and tablename = 'vendor_hours'),
  array['vendor_hours_delete', 'vendor_hours_insert', 'vendor_hours_select'],
  'vendor_hours keeps one policy per command');
select ok(
  (select bool_and(coalesce(qual, '') || coalesce(with_check, '') like '%under_review%')
   from pg_policies where schemaname = 'vendors' and tablename = 'vendor_hours'),
  'each vendor_hours policy names under_review');
select ok(
  (select bool_and(coalesce(qual, '') || coalesce(with_check, '') not like '%paused%')
   from pg_policies where schemaname = 'vendors' and tablename = 'vendor_hours'),
  'no vendor_hours policy lets a paused store in');

select * from finish();
rollback;
