-- vendor-service, step 9 (0025): the vendors schema's tables. Shape, RLS (docs/RLS_POLICIES.md,
-- "vendors tables"), who can reach the tables, the constraints the service relies on, the PostGIS
-- candidate query (radius edges, service areas, timezones and DST, closures, pauses, documents),
-- the slot hold race, and every statement of services/vendor-service/src/db.ts run verbatim as
-- svc_vendor_app with the context withActor sets (test/db.test.ts keeps each text equal to the one
-- in src/db.ts). Parameters are put in as untyped literals, as node-postgres sends them. Every row
-- is added by this test and rolled back with it, and assertions are filtered to those rows, so it
-- can run on a database in use (--existing).
\ir helpers.psql
select plan(226);

\set va 00000000-0000-7000-8000-00000000d001
\set vb 00000000-0000-7000-8000-00000000d002
\set vc 00000000-0000-7000-8000-00000000d003
\set la 00000000-0000-7000-8000-00000000d011
\set lb 00000000-0000-7000-8000-00000000d012
\set lc 00000000-0000-7000-8000-00000000d013
\set sa_owner 00000000-0000-7000-8000-00000000d021
\set sa_mgr 00000000-0000-7000-8000-00000000d022
\set sb_owner 00000000-0000-7000-8000-00000000d023
\set sc_owner 00000000-0000-7000-8000-00000000d024
\set sa_staff 00000000-0000-7000-8000-00000000d025
\set person_1 00000000-0000-4000-8000-00000000d031
\set person_2 00000000-0000-4000-8000-00000000d032
\set person_3 00000000-0000-4000-8000-00000000d033
\set doc_a 00000000-0000-7000-8000-00000000d041
\set doc_b_ins 00000000-0000-7000-8000-00000000d042
\set doc_b_lic 00000000-0000-7000-8000-00000000d043
\set doc_c 00000000-0000-7000-8000-00000000d044
\set slot_1 00000000-0000-7000-8000-00000000d051
\set booking_1 00000000-0000-7000-8000-00000000d061
\set booking_2 00000000-0000-7000-8000-00000000d062
\set review_1 00000000-0000-7000-8000-00000000d071
\set review_2 00000000-0000-7000-8000-00000000d072
\set closure_1 00000000-0000-7000-8000-00000000d081

create temp table vendor_tables (name text primary key);
insert into vendor_tables values ('vendors'), ('vendor_categories'), ('required_documents'),
  ('vendor_locations'), ('vendor_hours'), ('vendor_closures'), ('vendor_documents'),
  ('vendor_staff'), ('staff_phones'), ('calendar_slots'), ('review_ratings'), ('idempotency');

-- Runs `p_sql` as svc_vendor_app with the context `p_ctx` (actor_kind, vendor_id, vendor_role,
-- vendor_status, staff_role), its $n replaced by the n-th of `p_args` as a quoted literal (NULL for
-- null). Returns the rows as a JSON array for a select or a statement with RETURNING (a select
-- that starts with WITH too), otherwise the number of rows changed, or the error's SQLSTATE as a
-- JSON string. Role and context are cleared afterwards either way.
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

-- A point `m` metres from (lat, lng) on bearing `deg`, as 'lng|lat' text.
create function pg_temp.away(lat float8, lng float8, m float8, deg float8) returns text[]
language sql as $$
  select array[extensions.st_x(p::extensions.geometry)::text, extensions.st_y(p::extensions.geometry)::text]
  from (select extensions.st_project(extensions.st_setsrid(extensions.st_makepoint(lng, lat), 4326)::extensions.geography,
          m, radians(deg)) as p) x
$$;

\set sys '{"actor_kind": "system"}'
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "approved"}', :'va') as a_owner \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "manager", "vendor_status": "approved"}', :'va') as a_mgr \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "staff", "vendor_status": "approved"}', :'va') as a_staff \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "approved"}', :'vb') as b_owner \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "applied"}', :'vc') as c_owner \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "manager", "vendor_status": "applied"}', :'vc') as c_mgr \gset
\set ops '{"actor_kind": "staff", "staff_role": "ops"}'
\set support '{"actor_kind": "staff", "staff_role": "support"}'
\set nobody '{}'

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from vendor_tables t
   join pg_class c on c.oid = to_regclass(format('vendors.%I', t.name))
   where pg_get_userbyid(c.relowner) = 'svc_vendor_owner' and c.relrowsecurity and c.relforcerowsecurity),
  12, 'the twelve tables exist in vendors, owned by svc_vendor_owner, RLS enabled and forced');

select is(
  (select count(*)::int from pg_indexes where schemaname = 'vendors'
     and indexname in ('vendor_locations_geom', 'vendor_locations_area') and indexdef like '%USING gist%'),
  2, 'GiST indexes on the location point and the service area');

select ok(
  (select not rolbypassrls and not rolsuper from pg_roles where rolname = 'svc_vendor_app'),
  'svc_vendor_app cannot bypass RLS');

select results_eq(
  $$ select t.name collate "default",
            array(select p from unnest(array['select', 'insert', 'update', 'delete', 'truncate',
                                             'references', 'trigger']) p
                  where has_table_privilege('svc_vendor_app', format('vendors.%I', t.name), p))
     from vendor_tables t order by 1 $$,
  $$ values ('calendar_slots', array['select', 'insert', 'update', 'delete']),
            ('idempotency', array['select', 'insert', 'delete']),
            ('required_documents', array['select']),
            ('review_ratings', array['select', 'insert', 'delete']),
            ('staff_phones', array['select', 'insert', 'delete']),
            ('vendor_categories', array['select', 'insert', 'update']),
            ('vendor_closures', array['select', 'insert', 'delete']),
            ('vendor_documents', array['select', 'insert', 'update', 'delete']),
            ('vendor_hours', array['select', 'insert', 'delete']),
            ('vendor_locations', array['select', 'insert', 'update']),
            ('vendor_staff', array['select', 'insert', 'update', 'delete']),
            ('vendors', array['select', 'insert', 'update']) $$,
  'svc_vendor_app''s rights: vendors, locations and categories never deleted, never truncate');

select is(
  (select count(*)::int from vendor_tables
   cross join (select app_role as role from svc where app_role <> 'svc_vendor_app'
               union all select owner_role from svc where owner_role <> 'svc_vendor_owner'
               union all values ('anon'), ('authenticated'), ('service_role'), ('authenticator'),
                                ('svc_monitor_app')) r
   cross join unnest(array['select', 'insert', 'update', 'delete']) p
   where has_table_privilege(r.role, format('vendors.%I', vendor_tables.name), p)),
  0, 'no other service role, Supabase API role or the monitor has any right on these tables');

select is(
  (select count(*)::int from pg_policies p join vendor_tables t on p.tablename = t.name
   where p.schemaname = 'vendors' and p.cmd in ('INSERT', 'UPDATE')
     and coalesce(p.with_check, '') !~ '(actor_kind|staff_role)'),
  0, 'every insert and update policy has a WITH CHECK on the actor');

select is(
  (select count(*)::int from pg_policies p join vendor_tables t on p.tablename = t.name
   where p.schemaname = 'vendors' and p.roles <> array['svc_vendor_app']::name[]),
  0, 'every policy is for svc_vendor_app alone');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'vendors'
     and p.tablename in ('staff_phones', 'calendar_slots', 'review_ratings')
     and (coalesce(p.qual, '') || coalesce(p.with_check, '')) ~ '''(vendor|staff)''|staff_role'),
  0, 'the system-only tables name no vendor or staff actor');

select is(
  pg_temp.as_actor('svc_catalogue_app', '{"actor_kind": "system"}', 'select 1 from vendors.vendors'),
  '42501', 'catalogue''s runtime role cannot read vendors, even as system (it asks over RPC)');

-- The context --------------------------------------------------------------------------------------
select is(pg_temp.v($sql$select set_config('app.actor_kind', $1, true),
  set_config('app.vendor_id', $2, true), set_config('app.vendor_role', $3, true),
  set_config('app.vendor_status', $4, true), set_config('app.staff_role', $5, true)$sql$, :'nobody', array['vendor', :'va', 'owner', 'approved', '']),
  jsonb_build_array(jsonb_build_object('set_config', '')),
  'SET_ACTOR_SQL sets the five settings transaction-locally (the last one empty)');

-- vendors ----------------------------------------------------------------------------------------
select is(pg_temp.v($sql$insert into vendors.vendors (id, kind, legal_name, display_name,
  business_number, gst_hst_number, status, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'sys',
  array[:'va', 'product', 'Ama Foods Inc.', 'Ama Foods', null, null, 'approved', now()::text]),
  '1'::jsonb, 'VENDOR_INSERT_SQL: system adds vendor A (approved, for the fixtures)');
select is(pg_temp.v($sql$insert into vendors.vendors (id, kind, legal_name, display_name,
  business_number, gst_hst_number, status, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'sys',
  array[:'vb', 'service', 'Bo Plumbing Ltd.', 'Bo Plumbing', null, null, 'approved', now()::text]),
  '1'::jsonb, 'VENDOR_INSERT_SQL: system adds trade B');
select is(pg_temp.v($sql$insert into vendors.vendors (id, kind, legal_name, display_name,
  business_number, gst_hst_number, status, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'c_owner',
  array[:'vc', 'product', 'Cee Market Inc.', 'Cee', null, null, 'applied', now()::text]),
  '1'::jsonb, 'VENDOR_INSERT_SQL: an applicant owner creates its own applied vendor (D-023)');
select is(pg_temp.v($sql$insert into vendors.vendors (id, kind, legal_name, display_name,
  business_number, gst_hst_number, status, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'c_owner',
  array['00000000-0000-7000-8000-00000000d0ff', 'product', 'X', 'X', null, null, 'approved', now()::text]),
  '"42501"'::jsonb, 'VENDOR_INSERT_SQL: never an approved vendor, nor another id (WITH CHECK)');

select is(jsonb_array_length(pg_temp.v($sql$select id, kind, legal_name, display_name, business_number, gst_hst_number, status,
  status_reason, commission_bps_override, stripe_connect_account_id, rating_avg, rating_count,
  accept_rate, on_time_rate, legal_hold, closed_at, created_at, public_phone_e164 from vendors.vendors where id = $1$sql$, :'a_owner', array[:'va'])), 1,
  'VENDOR_SQL: a vendor reads itself');
select is(pg_temp.v($sql$select id, kind, legal_name, display_name, business_number, gst_hst_number, status,
  status_reason, commission_bps_override, stripe_connect_account_id, rating_avg, rating_count,
  accept_rate, on_time_rate, legal_hold, closed_at, created_at, public_phone_e164 from vendors.vendors where id = $1$sql$, :'a_owner', array[:'vb']), '[]'::jsonb,
  'VENDOR_SQL: vendor A reads nothing of vendor B');
select is(pg_temp.v($sql$select id, kind, legal_name, display_name, business_number, gst_hst_number, status,
  status_reason, commission_bps_override, stripe_connect_account_id, rating_avg, rating_count,
  accept_rate, on_time_rate, legal_hold, closed_at, created_at, public_phone_e164 from vendors.vendors where id = $1$sql$, :'nobody', array[:'va']), '[]'::jsonb,
  'VENDOR_SQL: nothing set reads no rows and raises no error');
select is(jsonb_array_length(pg_temp.v($sql$select id, kind, legal_name, display_name, business_number, gst_hst_number, status,
  status_reason, commission_bps_override, stripe_connect_account_id, rating_avg, rating_count,
  accept_rate, on_time_rate, legal_hold, closed_at, created_at, public_phone_e164 from vendors.vendors where id = $1 for update$sql$, :'ops', array[:'vb'])), 1,
  'VENDOR_LOCK_SQL: ops staff read and lock any vendor (review)');
select is(pg_temp.v($sql$select id, kind, legal_name, display_name, business_number, gst_hst_number, status,
  status_reason, commission_bps_override, stripe_connect_account_id, rating_avg, rating_count,
  accept_rate, on_time_rate, legal_hold, closed_at, created_at, public_phone_e164 from vendors.vendors where id = $1$sql$, :'support', array[:'vb']), '[]'::jsonb,
  'VENDOR_SQL: support staff do not');

select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'a_mgr', array[:'va', 'Ama''s', 'approved', null, null, null]),
  '1'::jsonb, 'VENDOR_SAVE_SQL: a manager renames its own vendor');
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'c_owner', array[:'vc', 'Cee', 'approved', null, null, null]),
  '"42501"'::jsonb, 'VENDOR_SAVE_SQL: an applicant cannot approve itself (status stays the context''s)');
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'a_owner', array[:'vb', 'Hijack', 'approved', null, null, null]),
  '0'::jsonb, 'VENDOR_SAVE_SQL: vendor A cannot touch vendor B');
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'a_staff', array[:'va', 'Staff', 'approved', null, null, null]),
  '0'::jsonb, 'VENDOR_SAVE_SQL: the staff role cannot change the profile');
select is(pg_temp.as_actor('svc_vendor_app', :'a_owner', format(
  'update vendors.vendors set commission_bps_override = 0 where id = %L', :'va')), '42501',
  'a vendor''s person changes only the display name of its vendor (not the commission)');
select is(pg_temp.as_actor('svc_vendor_app', :'a_owner', format(
  'update vendors.vendors set stripe_connect_account_id = %L where id = %L', 'acct_x', :'va')), '42501',
  'nor the payout account');
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'ops', array[:'vc', 'Cee', 'under_review', 'checking', null, null]),
  '1'::jsonb, 'VENDOR_SAVE_SQL: ops staff change the review status');
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'ops', array[:'vc', 'Cee', 'closed', 'x', null, null]),
  '"23514"'::jsonb, 'a closed vendor needs its closing date');
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'ops', array[:'vc', 'Cee', 'applied', null, null, null]),
  '1'::jsonb, 'VENDOR_SAVE_SQL: back to applied for the rest of the test');

-- the public phone (0031, D-128 item 1): the owner only, E.164, never a staff number (D-074)
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'a_owner', array[:'va', 'Ama''s', 'approved', null, null, '+12045550177']),
  '1'::jsonb, 'VENDOR_SAVE_SQL: the owner sets the public phone');
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'a_mgr', array[:'va', 'Ama''s', 'approved', null, null, '+12045550178']),
  '"42501"'::jsonb, 'VENDOR_SAVE_SQL: a manager cannot change the public phone');
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'a_mgr', array[:'va', 'Ama''s', 'approved', null, null, '+12045550177']),
  '1'::jsonb, 'VENDOR_SAVE_SQL: a manager still saves the profile when the phone is unchanged');
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'a_owner', array[:'va', 'Ama''s', 'approved', null, null, '204-555-0177']),
  '"23514"'::jsonb, 'the public phone is E.164');
select is(pg_temp.v($sql$select v.id from vendors.vendors v
  where v.public_phone_e164 = $1 and not exists (select 1 from vendors.vendor_staff s
    where s.vendor_id = v.id and s.role = 'owner' and s.auth_user_id = $2::uuid) limit 1$sql$, :'sys', array['+12045550177', :'person_2']),
  jsonb_build_array(jsonb_build_object('id', :'va')), 'PUBLIC_PHONE_TAKEN_SQL: system finds the vendor of a public phone');
select is(pg_temp.v($sql$select v.id from vendors.vendors v
  where v.public_phone_e164 = $1 and not exists (select 1 from vendors.vendor_staff s
    where s.vendor_id = v.id and s.role = 'owner' and s.auth_user_id = $2::uuid) limit 1$sql$, :'b_owner', array['+12045550177', :'person_2']),
  '[]'::jsonb, 'PUBLIC_PHONE_TAKEN_SQL: another vendor does not');
select is(pg_temp.v($sql$insert into vendors.staff_phones (phone_e164, auth_user_id)
  select $1::text, $2::uuid where not exists (select 1 from vendors.vendors v
    where v.public_phone_e164 = $1 and not exists (select 1 from vendors.vendor_staff s
      where s.vendor_id = v.id and s.role = 'owner' and s.auth_user_id = $2::uuid))
  on conflict (phone_e164) do nothing$sql$, :'sys', array['+12045550177', :'person_2']), '0'::jsonb,
  'PHONE_CLAIM_SQL: a vendor''s public phone is never claimed as another person''s staff number');
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'ops', array[:'va', 'Ama''s', 'approved', null, null, null]),
  '1'::jsonb, 'VENDOR_SAVE_SQL: ops staff may clear it (back to none for the rest of the test)');

-- categories and requirements --------------------------------------------------------------------
select is(pg_temp.v($sql$insert into vendors.vendor_categories (vendor_id, category)
  values ($1, $2)$sql$, :'sys', array[:'va', 'groceries_african']), '1'::jsonb,
  'CATEGORY_INSERT_SQL: system');
select is(pg_temp.v($sql$insert into vendors.vendor_categories (vendor_id, category)
  values ($1, $2)$sql$, :'sys', array[:'vb', 'plumbing']), '1'::jsonb,
  'CATEGORY_INSERT_SQL: system, trade');
select is(pg_temp.v($sql$insert into vendors.vendor_categories (vendor_id, category)
  values ($1, $2)$sql$, :'c_owner', array[:'vc', 'bakery']), '1'::jsonb,
  'CATEGORY_INSERT_SQL: an applicant owner, its own');
select is(pg_temp.v($sql$insert into vendors.vendor_categories (vendor_id, category)
  values ($1, $2)$sql$, :'c_owner', array[:'va', 'bakery']), '"42501"'::jsonb,
  'CATEGORY_INSERT_SQL: never for another vendor');
select is(pg_temp.v($sql$insert into vendors.vendor_categories (vendor_id, category)
  values ($1, $2)$sql$, :'sys', array[:'va', 'Bad Slug']), '"23514"'::jsonb,
  'a category is a slug');
select is(pg_temp.v($sql$select vendor_id, category, paused_at from vendors.vendor_categories
  where vendor_id = $1 order by category$sql$, :'a_owner', array[:'vb']), '[]'::jsonb,
  'CATEGORIES_SQL: not another vendor''s');
select is(pg_temp.v($sql$update vendors.vendor_categories set paused_at = $3
  where vendor_id = $1 and category = any($2::text[]) and (paused_at is null) <> ($3::timestamptz is null)
  returning category$sql$, :'a_owner', array[:'va', '{groceries_african}', now()::text]),
  '[]'::jsonb, 'CATEGORIES_PAUSE_SQL: a vendor cannot pause or lift its own categories');
select is(pg_temp.v($sql$update vendors.vendor_categories set paused_at = $3
  where vendor_id = $1 and category = any($2::text[]) and (paused_at is null) <> ($3::timestamptz is null)
  returning category$sql$, :'sys', array[:'va', '{groceries_african}', now()::text]),
  '[{"category": "groceries_african"}]'::jsonb, 'CATEGORIES_PAUSE_SQL: system pauses');
select is(pg_temp.v($sql$update vendors.vendor_categories set paused_at = $3
  where vendor_id = $1 and category = any($2::text[]) and (paused_at is null) <> ($3::timestamptz is null)
  returning category$sql$, :'sys', array[:'va', '{groceries_african}', now()::text]),
  '[]'::jsonb, 'CATEGORIES_PAUSE_SQL: a paused category is not paused twice');
select is(pg_temp.v($sql$update vendors.vendor_categories set paused_at = $3
  where vendor_id = $1 and category = any($2::text[]) and (paused_at is null) <> ($3::timestamptz is null)
  returning category$sql$, :'ops', array[:'va', '{groceries_african}', null]),
  '[{"category": "groceries_african"}]'::jsonb, 'CATEGORIES_PAUSE_SQL: ops staff lift it (a renewed document)');
select is(jsonb_array_length(pg_temp.v($sql$select vendor_id, category, paused_at from vendors.vendor_categories
  where vendor_id = $1 order by category$sql$, :'a_owner', array[:'va'])), 1,
  'CATEGORIES_SQL: its own');
select is(pg_temp.v($sql$select vendor_kind, category, doc_kind from vendors.required_documents
  where vendor_kind = $1 order by category nulls first, doc_kind$sql$, :'b_owner', array['service']),
  '[{"category": null, "doc_kind": "insurance_liability", "vendor_kind": "service"},
    {"category": "electrical", "doc_kind": "licence_electrical", "vendor_kind": "service"},
    {"category": "gas", "doc_kind": "licence_gas", "vendor_kind": "service"},
    {"category": "plumbing", "doc_kind": "licence_plumbing", "vendor_kind": "service"}]'::jsonb,
  'REQUIRED_SQL: a trade needs insurance, and its trade''s licence');
select is(pg_temp.v($sql$select vendor_kind, category, doc_kind from vendors.required_documents
  where vendor_kind = $1 order by category nulls first, doc_kind$sql$, :'nobody', array['service']), '[]'::jsonb,
  'REQUIRED_SQL: nothing set reads nothing');
select is(pg_temp.as_actor('svc_vendor_app', :'sys',
  'insert into vendors.required_documents (vendor_kind, doc_kind) values (''product'', ''id'')'),
  '42501', 'nobody changes the requirements through the service');

-- locations --------------------------------------------------------------------------------------
select is(pg_temp.v($sql$insert into vendors.vendor_locations (id, vendor_id, line1,
  line2, city, province, postal_code, geom, timezone, created_at) values ($1, $2, $3, $4, $5, $6, $7,
  case when $9::float8 is null then null else extensions.st_setsrid(extensions.st_makepoint($9::float8,
    $10::float8), 4326)::extensions.geography end, $8, $11)$sql$, :'sys',
  array[:'la', :'va', '100 Main St', null, 'Winnipeg', 'MB', 'R3C 1A1', 'America/Winnipeg', '-97.1384', '49.8951', now()::text]),
  '1'::jsonb, 'LOCATION_INSERT_SQL: system, with a point');
select is(pg_temp.v($sql$insert into vendors.vendor_locations (id, vendor_id, line1,
  line2, city, province, postal_code, geom, timezone, created_at) values ($1, $2, $3, $4, $5, $6, $7,
  case when $9::float8 is null then null else extensions.st_setsrid(extensions.st_makepoint($9::float8,
    $10::float8), 4326)::extensions.geography end, $8, $11)$sql$, :'sys',
  array[:'lb', :'vb', '5 Pipe Rd', null, 'Winnipeg', 'MB', 'R2C 0A1', 'America/Winnipeg', '-97.0500', '49.9000', now()::text]),
  '1'::jsonb, 'LOCATION_INSERT_SQL: the trade''s base');
select is(pg_temp.v($sql$insert into vendors.vendor_locations (id, vendor_id, line1,
  line2, city, province, postal_code, geom, timezone, created_at) values ($1, $2, $3, $4, $5, $6, $7,
  case when $9::float8 is null then null else extensions.st_setsrid(extensions.st_makepoint($9::float8,
    $10::float8), 4326)::extensions.geography end, $8, $11)$sql$, :'c_owner',
  array[:'lc', :'vc', '9 Elm St', null, 'Winnipeg', 'MB', 'R3C 1A1', 'America/Winnipeg', null, null, now()::text]),
  '1'::jsonb, 'LOCATION_INSERT_SQL: an applicant owner, without a point yet');
select is(pg_temp.v($sql$insert into vendors.vendor_locations (id, vendor_id, line1,
  line2, city, province, postal_code, geom, timezone, created_at) values ($1, $2, $3, $4, $5, $6, $7,
  case when $9::float8 is null then null else extensions.st_setsrid(extensions.st_makepoint($9::float8,
    $10::float8), 4326)::extensions.geography end, $8, $11)$sql$, :'sys',
  array['00000000-0000-7000-8000-00000000d0fe', :'va', '1 A St', null, 'Winnipeg', 'MB', 'R3C 1A1', 'Mars/Olympus', null, null, now()::text]),
  '"22023"'::jsonb, 'an unknown timezone is refused');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, self_delivery_enabled = $4, delivery_radius_m = $5,
  pickup_hold_minutes = $6, paused = $7, paused_at = $8,
  service_area = case when $9::text is null then null
    else extensions.st_multi(extensions.st_geomfromtext($9::text, 4326))::extensions.geography end
  where id = $1 and vendor_id = $10$sql$, :'a_owner',
  array[:'la', 'true', 'true', 'false', '5000', '120', 'false', null, null, :'va']),
  '1'::jsonb, 'LOCATION_SAVE_SQL: the owner turns on pickup and delivery within 5 km');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, self_delivery_enabled = $4, delivery_radius_m = $5,
  pickup_hold_minutes = $6, paused = $7, paused_at = $8,
  service_area = case when $9::text is null then null
    else extensions.st_multi(extensions.st_geomfromtext($9::text, 4326))::extensions.geography end
  where id = $1 and vendor_id = $10$sql$, :'b_owner',
  array[:'lb', 'false', 'false', 'false', '0', '120', 'false', null,
        'MULTIPOLYGON(((-97.2 49.8, -96.9 49.8, -96.9 50.0, -97.2 50.0, -97.2 49.8)))', :'vb']),
  '1'::jsonb, 'LOCATION_SAVE_SQL: a trade sets its service area');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, self_delivery_enabled = $4, delivery_radius_m = $5,
  pickup_hold_minutes = $6, paused = $7, paused_at = $8,
  service_area = case when $9::text is null then null
    else extensions.st_multi(extensions.st_geomfromtext($9::text, 4326))::extensions.geography end
  where id = $1 and vendor_id = $10$sql$, :'b_owner',
  array[:'lb', 'false', 'false', 'false', '0', '120', 'false', null,
        'MULTIPOLYGON(((0 0, 1 1, 1 0, 0 1, 0 0)))', :'vb']),
  '"23514"'::jsonb, 'a self-crossing service area is refused');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, self_delivery_enabled = $4, delivery_radius_m = $5,
  pickup_hold_minutes = $6, paused = $7, paused_at = $8,
  service_area = case when $9::text is null then null
    else extensions.st_multi(extensions.st_geomfromtext($9::text, 4326))::extensions.geography end
  where id = $1 and vendor_id = $10$sql$, :'a_owner',
  array[:'lb', 'true', 'true', 'false', '5000', '120', 'false', null, null, :'vb']),
  '0'::jsonb, 'LOCATION_SAVE_SQL: not another vendor''s location');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, self_delivery_enabled = $4, delivery_radius_m = $5,
  pickup_hold_minutes = $6, paused = $7, paused_at = $8,
  service_area = case when $9::text is null then null
    else extensions.st_multi(extensions.st_geomfromtext($9::text, 4326))::extensions.geography end
  where id = $1 and vendor_id = $10$sql$, :'a_owner',
  array[:'la', 'true', 'true', 'false', '5000', '120', 'true', null, null, :'va']),
  '"23514"'::jsonb, 'a paused location has its pause time');
select is((pg_temp.v($sql$select id, vendor_id, line1, line2, city, province, postal_code,
  extensions.st_y(geom::extensions.geometry) as lat, extensions.st_x(geom::extensions.geometry) as lng,
  timezone, pickup_enabled, delivery_enabled, self_delivery_enabled, delivery_radius_m,
  extensions.st_asgeojson(service_area) as service_area, pickup_hold_minutes, paused, paused_at,
  created_at from vendors.vendor_locations where id = $1$sql$, :'b_owner', array[:'lb']) -> 0 ->> 'service_area')::jsonb ->> 'type',
  'MultiPolygon', 'LOCATION_SQL: the service area reads back as GeoJSON');
select is((pg_temp.v($sql$select id, vendor_id, line1, line2, city, province, postal_code,
  extensions.st_y(geom::extensions.geometry) as lat, extensions.st_x(geom::extensions.geometry) as lng,
  timezone, pickup_enabled, delivery_enabled, self_delivery_enabled, delivery_radius_m,
  extensions.st_asgeojson(service_area) as service_area, pickup_hold_minutes, paused, paused_at,
  created_at from vendors.vendor_locations
  where id = $1 for update$sql$, :'a_owner', array[:'la']) -> 0 ->> 'lat')::numeric,
  49.8951, 'LOCATION_LOCK_SQL: the point reads back');
select is(pg_temp.v($sql$select id, vendor_id, line1, line2, city, province, postal_code,
  extensions.st_y(geom::extensions.geometry) as lat, extensions.st_x(geom::extensions.geometry) as lng,
  timezone, pickup_enabled, delivery_enabled, self_delivery_enabled, delivery_radius_m,
  extensions.st_asgeojson(service_area) as service_area, pickup_hold_minutes, paused, paused_at,
  created_at from vendors.vendor_locations
  where vendor_id = $1 order by created_at, id limit 50$sql$, :'a_owner', array[:'vb']), '[]'::jsonb,
  'LOCATIONS_SQL: not another vendor''s');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, line1, line2, city, province, postal_code,
  extensions.st_y(geom::extensions.geometry) as lat, extensions.st_x(geom::extensions.geometry) as lng,
  timezone, pickup_enabled, delivery_enabled, self_delivery_enabled, delivery_radius_m,
  extensions.st_asgeojson(service_area) as service_area, pickup_hold_minutes, paused, paused_at,
  created_at from vendors.vendor_locations
  where vendor_id = $1 order by created_at, id limit 50$sql$, :'c_owner', array[:'vc'])), 1,
  'LOCATIONS_SQL: an applicant reads its own (onboarding rows)');

-- hours and closures (approved vendors only) -----------------------------------------------------
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, :'a_mgr', array[:'la', g::text, '09:00', '21:00']),
  '1'::jsonb, format('HOURS_INSERT_SQL: a manager sets day %s', g))
  from generate_series(0, 6) g;
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, :'sys', array[:'la', '1', '21:00', '09:00']),
  '"42501"'::jsonb, 'HOURS_INSERT_SQL: system does not write hours (a person does)');
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, jsonb_set(:'c_owner'::jsonb, '{vendor_status}', '"rejected"'),
  array[:'lc', '1', '09:00', '17:00']),
  '"42501"'::jsonb, 'HOURS_INSERT_SQL: not a rejected store (applicants: 45_vendors_setup.sql, D-191)');
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, :'a_staff', array[:'la', '1', '06:00', '07:00']),
  '"42501"'::jsonb, 'HOURS_INSERT_SQL: not the staff role');
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, :'a_owner', array[:'lb', '1', '09:00', '17:00']),
  '"42501"'::jsonb, 'HOURS_INSERT_SQL: not on another vendor''s location');
select is(pg_temp.v($sql$insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)$sql$, :'b_owner', array[:'lb', g::text, '08:00', '17:00']),
  '1'::jsonb, format('HOURS_INSERT_SQL: the trade works day %s', g))
  from generate_series(1, 5) g;
select is(jsonb_array_length(pg_temp.v($sql$select location_id, weekday, to_char(opens, 'HH24:MI') as opens,
  to_char(closes, 'HH24:MI') as closes from vendors.vendor_hours
  where location_id = any($1::uuid[]) order by location_id, weekday, opens$sql$, :'a_owner', array['{' || :'la' || '}'])), 7,
  'HOURS_SQL: its own hours');
select is(pg_temp.v($sql$select location_id, weekday, to_char(opens, 'HH24:MI') as opens,
  to_char(closes, 'HH24:MI') as closes from vendors.vendor_hours
  where location_id = any($1::uuid[]) order by location_id, weekday, opens$sql$, :'a_owner', array['{' || :'lb' || '}']), '[]'::jsonb,
  'HOURS_SQL: not another vendor''s');
select is(pg_temp.v($sql$delete from vendors.vendor_hours where location_id = $1$sql$, :'a_owner', array[:'lb']), '0'::jsonb,
  'HOURS_DELETE_SQL: not another vendor''s');
select is(pg_temp.v($sql$insert into vendors.vendor_closures (id, location_id, starts_at,
  ends_at, reason) values ($1, $2, $3, $4, $5)$sql$, :'a_owner',
  array[:'closure_1', :'la', '2026-12-25 00:00+00', '2026-12-26 06:00+00', 'Christmas']),
  '1'::jsonb, 'CLOSURE_INSERT_SQL: the owner closes for a day');
select is(pg_temp.v($sql$insert into vendors.vendor_closures (id, location_id, starts_at,
  ends_at, reason) values ($1, $2, $3, $4, $5)$sql$, :'a_owner',
  array['00000000-0000-7000-8000-00000000d082', :'la', '2026-12-26 00:00+00', '2026-12-25 00:00+00', null]),
  '"23514"'::jsonb, 'a closure ends after it starts');
select is(jsonb_array_length(pg_temp.v($sql$select id, location_id, starts_at, ends_at, reason
  from vendors.vendor_closures where location_id = any($1::uuid[]) order by location_id, starts_at$sql$, :'a_owner', array['{' || :'la' || '}'])), 1,
  'CLOSURES_SQL: its own');
select is(pg_temp.v($sql$delete from vendors.vendor_closures where location_id = $1$sql$, :'b_owner', array[:'la']), '0'::jsonb,
  'CLOSURES_DELETE_SQL: not another vendor''s');

-- documents --------------------------------------------------------------------------------------
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7::date, $8, $9)$sql$, :'a_owner',
  array[:'doc_a', :'va', 'id', 'vendors/' || :'va' || '/documents/' || :'doc_a', 'application/pdf', '1000', null, 'pending', now()::text]),
  '1'::jsonb, 'DOCUMENT_INSERT_SQL: an owner adds a pending document');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7::date, $8, $9)$sql$, :'b_owner',
  array[:'doc_b_ins', :'vb', 'insurance_liability', 'vendors/' || :'vb' || '/documents/' || :'doc_b_ins', 'application/pdf', '1000', '2027-06-30', 'pending', now()::text]),
  '1'::jsonb, 'DOCUMENT_INSERT_SQL: the trade''s insurance');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7::date, $8, $9)$sql$, :'b_owner',
  array[:'doc_b_lic', :'vb', 'licence_plumbing', 'vendors/' || :'vb' || '/documents/' || :'doc_b_lic', 'image/png', '1000', '2027-06-30', 'pending', now()::text]),
  '1'::jsonb, 'DOCUMENT_INSERT_SQL: the trade''s licence');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7::date, $8, $9)$sql$, :'c_owner',
  array[:'doc_c', :'vc', 'business_reg', 'vendors/' || :'vc' || '/documents/' || :'doc_c', 'image/jpeg', '1000', null, 'pending', now()::text]),
  '1'::jsonb, 'DOCUMENT_INSERT_SQL: an applicant uploads (onboarding rows)');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7::date, $8, $9)$sql$, :'a_owner',
  array['00000000-0000-7000-8000-00000000d045', :'va', 'id', 'vendors/' || :'va' || '/documents/00000000-0000-7000-8000-00000000d045', 'application/pdf', '1000', null, 'approved', now()::text]),
  '"42501"'::jsonb, 'DOCUMENT_INSERT_SQL: a vendor never adds an approved document');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7::date, $8, $9)$sql$, :'a_staff',
  array['00000000-0000-7000-8000-00000000d046', :'va', 'id', 'vendors/' || :'va' || '/documents/00000000-0000-7000-8000-00000000d046', 'application/pdf', '1000', null, 'pending', now()::text]),
  '"42501"'::jsonb, 'DOCUMENT_INSERT_SQL: not the staff role');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7::date, $8, $9)$sql$, :'a_owner',
  array['00000000-0000-7000-8000-00000000d047', :'va', 'id', 'vendors/' || :'va' || '/documents/00000000-0000-7000-8000-00000000d047', 'text/html', '1000', null, 'pending', now()::text]),
  '"23514"'::jsonb, 'only PDF and images');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7::date, $8, $9)$sql$, :'a_owner',
  array['00000000-0000-7000-8000-00000000d048', :'va', 'id', 'vendors/' || :'va' || '/documents/00000000-0000-7000-8000-00000000d048', 'application/pdf', '10000001', null, 'pending', now()::text]),
  '"23514"'::jsonb, 'at most 10 MB');
select is(pg_temp.v($sql$update vendors.vendor_documents set status = $2, reason = $3,
  reviewed_by = $4, reviewed_at = $5, reminded_days = $6 where id = $1 and vendor_id = $7$sql$, :'a_owner', array[:'doc_a', 'approved', null, :'person_1', now()::text, null, :'va']),
  '0'::jsonb, 'DOCUMENT_SAVE_SQL: a vendor cannot approve its own document');
select is(pg_temp.v($sql$update vendors.vendor_documents set status = $2, reason = $3,
  reviewed_by = $4, reviewed_at = $5, reminded_days = $6 where id = $1 and vendor_id = $7$sql$, :'support', array[:'doc_a', 'approved', null, :'person_1', now()::text, null, :'va']),
  '0'::jsonb, 'DOCUMENT_SAVE_SQL: support staff cannot review');
select is(pg_temp.v($sql$update vendors.vendor_documents set status = $2, reason = $3,
  reviewed_by = $4, reviewed_at = $5, reminded_days = $6 where id = $1 and vendor_id = $7$sql$, :'ops', array[:'doc_b_ins', 'approved', null, :'person_1', now()::text, null, :'vb']),
  '1'::jsonb, 'DOCUMENT_SAVE_SQL: ops staff approve');
select is(pg_temp.v($sql$update vendors.vendor_documents set status = $2, reason = $3,
  reviewed_by = $4, reviewed_at = $5, reminded_days = $6 where id = $1 and vendor_id = $7$sql$, :'ops', array[:'doc_b_lic', 'approved', null, :'person_1', now()::text, null, :'vb']),
  '1'::jsonb, 'DOCUMENT_SAVE_SQL: and the licence');
select is(pg_temp.v($sql$update vendors.vendor_documents set status = $2, reason = $3,
  reviewed_by = $4, reviewed_at = $5, reminded_days = $6 where id = $1 and vendor_id = $7$sql$, :'ops', array[:'doc_a', 'approved', null, :'person_1', null, null, :'va']),
  '"23514"'::jsonb, 'a review has its reviewer and its time');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes,
  to_char(expires_at, 'YYYY-MM-DD') as expires_at, status, reason, reviewed_by, reviewed_at,
  reminded_days, created_at from vendors.vendor_documents
  where vendor_id = $1 order by created_at desc, id desc limit 50$sql$, :'c_owner', array[:'vc'])), 1,
  'DOCUMENTS_SQL: an applicant reads its own');
select is(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes,
  to_char(expires_at, 'YYYY-MM-DD') as expires_at, status, reason, reviewed_by, reviewed_at,
  reminded_days, created_at from vendors.vendor_documents where id = $1$sql$, :'c_owner', array[:'doc_a']), '[]'::jsonb,
  'DOCUMENT_SQL: never another vendor''s');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes,
  to_char(expires_at, 'YYYY-MM-DD') as expires_at, status, reason, reviewed_by, reviewed_at,
  reminded_days, created_at from vendors.vendor_documents
  where id = $1 for update$sql$, :'ops', array[:'doc_c'])), 1,
  'DOCUMENT_LOCK_SQL: ops staff read any');
select is((select count(*)::int from jsonb_array_elements(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes,
  to_char(expires_at, 'YYYY-MM-DD') as expires_at, status, reason, reviewed_by, reviewed_at,
  reminded_days, created_at from vendors.vendor_documents
  where status = 'approved' and expires_at <= $1::date order by expires_at, id limit 200$sql$, :'sys', array['2027-06-30'])) e
  where e ->> 'vendor_id' = :'vb'), 2, 'DOCUMENTS_EXPIRING_SQL: approved documents expiring by the date');
select is(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes,
  to_char(expires_at, 'YYYY-MM-DD') as expires_at, status, reason, reviewed_by, reviewed_at,
  reminded_days, created_at from vendors.vendor_documents
  where status = 'approved' and expires_at <= $1::date order by expires_at, id limit 200$sql$, :'a_owner', array['2099-01-01']), '[]'::jsonb,
  'DOCUMENTS_EXPIRING_SQL: a vendor never lists other vendors'' documents');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes,
  to_char(expires_at, 'YYYY-MM-DD') as expires_at, status, reason, reviewed_by, reviewed_at,
  reminded_days, created_at from vendors.vendor_documents
  where vendor_id = $1 and status = 'approved' and (expires_at is null or expires_at >= $2::date)
  order by created_at, id$sql$, :'sys', array[:'vb', '2027-06-30'])), 2,
  'DOCUMENTS_VALID_SQL: approved and valid through the day');
select is(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes,
  to_char(expires_at, 'YYYY-MM-DD') as expires_at, status, reason, reviewed_by, reviewed_at,
  reminded_days, created_at from vendors.vendor_documents
  where vendor_id = $1 and status = 'approved' and (expires_at is null or expires_at >= $2::date)
  order by created_at, id$sql$, :'sys', array[:'vb', '2027-07-01']), '[]'::jsonb,
  'DOCUMENTS_VALID_SQL: not after their printed date');
select is(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes,
  to_char(expires_at, 'YYYY-MM-DD') as expires_at, status, reason, reviewed_by, reviewed_at,
  reminded_days, created_at from vendors.vendor_documents
  where vendor_id = $1 and status = 'approved' and (expires_at is null or expires_at >= $2::date)
  order by created_at, id$sql$, :'a_owner', array[:'vb', '2027-06-30']), '[]'::jsonb,
  'DOCUMENTS_VALID_SQL: never another vendor''s');

-- staff and phones -------------------------------------------------------------------------------
select is(pg_temp.v($sql$insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role,
  location_ids, created_at) values ($1, $2, $3, $4, $5::uuid[], $6)$sql$, :'sys', array[:'sa_owner', :'va', :'person_1', 'owner', '{}', now()::text]),
  '1'::jsonb, 'STAFF_INSERT_SQL: system');
select is(pg_temp.v($sql$insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role,
  location_ids, created_at) values ($1, $2, $3, $4, $5::uuid[], $6)$sql$, :'a_owner', array[:'sa_mgr', :'va', :'person_2', 'manager', '{' || :'la' || '}', now()::text]),
  '1'::jsonb, 'STAFF_INSERT_SQL: an approved owner adds a manager');
select is(pg_temp.v($sql$insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role,
  location_ids, created_at) values ($1, $2, $3, $4, $5::uuid[], $6)$sql$, :'a_owner', array[:'sa_staff', :'va', :'person_3', 'staff', '{}', now()::text]),
  '1'::jsonb, 'STAFF_INSERT_SQL: and staff');
select is(pg_temp.v($sql$insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role,
  location_ids, created_at) values ($1, $2, $3, $4, $5::uuid[], $6)$sql$, :'c_owner', array[:'sc_owner', :'vc', :'person_3', 'owner', '{}', now()::text]),
  '1'::jsonb, 'STAFF_INSERT_SQL: an applicant makes itself owner (D-023)');
select is(pg_temp.v($sql$insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role,
  location_ids, created_at) values ($1, $2, $3, $4, $5::uuid[], $6)$sql$, :'c_owner', array['00000000-0000-7000-8000-00000000d026', :'vc', :'person_2', 'manager', '{}', now()::text]),
  '"42501"'::jsonb, 'STAFF_INSERT_SQL: no other staff before approval');
select is(pg_temp.v($sql$insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role,
  location_ids, created_at) values ($1, $2, $3, $4, $5::uuid[], $6)$sql$, :'a_mgr', array['00000000-0000-7000-8000-00000000d027', :'va', :'person_2', 'staff', '{}', now()::text]),
  '"42501"'::jsonb, 'STAFF_INSERT_SQL: only the owner manages the team');
select is(pg_temp.v($sql$insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role,
  location_ids, created_at) values ($1, $2, $3, $4, $5::uuid[], $6)$sql$, :'sys', array['00000000-0000-7000-8000-00000000d028', :'va', :'person_2', 'owner', '{}', now()::text]),
  '"23505"'::jsonb, 'one owner per vendor');
select is(pg_temp.v($sql$insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role,
  location_ids, created_at) values ($1, $2, $3, $4, $5::uuid[], $6)$sql$, :'sys', array[:'sb_owner', :'vb', :'person_2', 'owner', '{}', now()::text]),
  '1'::jsonb, 'STAFF_INSERT_SQL: the same person may be staff at two vendors (D-059)');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, auth_user_id, role, location_ids, phone_e164,
  phone_verified_at, pending_phone_e164, pending_challenge_id, pending_expires_at, created_at from vendors.vendor_staff where vendor_id = $1
  order by created_at, id limit 200$sql$, :'a_staff', array[:'va'])), 3,
  'STAFF_SQL: an approved vendor''s people see the team');
select is(pg_temp.v($sql$select id, vendor_id, auth_user_id, role, location_ids, phone_e164,
  phone_verified_at, pending_phone_e164, pending_challenge_id, pending_expires_at, created_at from vendors.vendor_staff where vendor_id = $1
  order by created_at, id limit 200$sql$, :'a_owner', array[:'vb']), '[]'::jsonb,
  'STAFF_SQL: not another vendor''s');
select is(pg_temp.v($sql$update vendors.vendor_staff set phone_e164 = $2,
  phone_verified_at = $3, pending_phone_e164 = $4, pending_challenge_id = $5,
  pending_expires_at = $6 where id = $1 and vendor_id = $7$sql$, :'c_owner', array[:'sc_owner', null, null, '+12045550133', '00000000-0000-4000-8000-00000000d091', now()::text, :'vc']),
  '1'::jsonb, 'STAFF_SAVE_SQL: an applicant owner verifies its own phone before approval');
select is(pg_temp.v($sql$update vendors.vendor_staff set phone_e164 = $2,
  phone_verified_at = $3, pending_phone_e164 = $4, pending_challenge_id = $5,
  pending_expires_at = $6 where id = $1 and vendor_id = $7$sql$, :'a_owner', array[:'sa_owner', '+12045550131', now()::text, null, null, null, :'va']),
  '1'::jsonb, 'STAFF_SAVE_SQL: the owner''s verified number');
select is(pg_temp.v($sql$update vendors.vendor_staff set phone_e164 = $2,
  phone_verified_at = $3, pending_phone_e164 = $4, pending_challenge_id = $5,
  pending_expires_at = $6 where id = $1 and vendor_id = $7$sql$, :'b_owner', array[:'sa_owner', '+12045550199', now()::text, null, null, null, :'va']),
  '0'::jsonb, 'STAFF_SAVE_SQL: never another vendor''s staff');
select is(pg_temp.v($sql$update vendors.vendor_staff set phone_e164 = $2,
  phone_verified_at = $3, pending_phone_e164 = $4, pending_challenge_id = $5,
  pending_expires_at = $6 where id = $1 and vendor_id = $7$sql$, :'a_owner', array[:'sa_mgr', '+12045550132', null, null, null, null, :'va']),
  '"23514"'::jsonb, 'a number is stored only verified');
select is(pg_temp.v($sql$update vendors.vendor_staff set phone_e164 = $2,
  phone_verified_at = $3, pending_phone_e164 = $4, pending_challenge_id = $5,
  pending_expires_at = $6 where id = $1 and vendor_id = $7$sql$, :'sys', array[:'sb_owner', '+12045550131', now()::text, null, null, null, :'vb']),
  '1'::jsonb, 'STAFF_SAVE_SQL: the same number at the person''s second vendor');
select is(pg_temp.as_actor('svc_vendor_app', :'a_owner', format(
  'update vendors.vendor_staff set role = %L where id = %L', 'owner', :'sa_mgr')), '42501',
  'a vendor''s person changes only phone columns of a staff row (not the role)');
select is(pg_temp.as_actor('svc_vendor_app', :'a_owner', format(
  'update vendors.vendor_locations set timezone = %L where id = %L', 'America/Toronto', :'la')), '42501',
  'nor a location''s address or timezone');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, auth_user_id, role, location_ids, phone_e164,
  phone_verified_at, pending_phone_e164, pending_challenge_id, pending_expires_at, created_at from vendors.vendor_staff where id = $1$sql$, :'c_owner', array[:'sc_owner'])), 1,
  'STAFF_MEMBER_SQL: the applicant owner reads its own row');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, auth_user_id, role, location_ids, phone_e164,
  phone_verified_at, pending_phone_e164, pending_challenge_id, pending_expires_at, created_at from vendors.vendor_staff
  where id = $1 for update$sql$, :'a_mgr', array[:'sa_owner'])), 1,
  'STAFF_MEMBER_LOCK_SQL: an approved vendor''s manager');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, auth_user_id, role, location_ids, phone_e164,
  phone_verified_at, pending_phone_e164, pending_challenge_id, pending_expires_at, created_at from vendors.vendor_staff
  where auth_user_id = $1 order by created_at, id limit 50$sql$, :'sys', array[:'person_2'])), 2,
  'STAFF_BY_AUTH_SQL: system finds a person''s memberships');
select is(pg_temp.v($sql$select id, vendor_id, auth_user_id, role, location_ids, phone_e164,
  phone_verified_at, pending_phone_e164, pending_challenge_id, pending_expires_at, created_at from vendors.vendor_staff
  where auth_user_id = $1 order by created_at, id limit 50$sql$, :'a_owner', array[:'person_3']) -> 0 ->> 'vendor_id', :'va',
  'STAFF_BY_AUTH_SQL: a vendor sees only its own memberships');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, auth_user_id, role, location_ids, phone_e164,
  phone_verified_at, pending_phone_e164, pending_challenge_id, pending_expires_at, created_at from vendors.vendor_staff
  where phone_e164 = $1 order by created_at, id limit 10$sql$, :'sys', array['+12045550131'])), 2,
  'STAFF_BY_PHONE_SQL: one number, two vendors');
select is(pg_temp.v($sql$insert into vendors.staff_phones (phone_e164, auth_user_id)
  select $1::text, $2::uuid where not exists (select 1 from vendors.vendors v
    where v.public_phone_e164 = $1 and not exists (select 1 from vendors.vendor_staff s
      where s.vendor_id = v.id and s.role = 'owner' and s.auth_user_id = $2::uuid))
  on conflict (phone_e164) do nothing$sql$, :'sys', array['+12045550131', :'person_1']), '1'::jsonb,
  'PHONE_CLAIM_SQL: system claims a number for a person');
select is(pg_temp.v($sql$insert into vendors.staff_phones (phone_e164, auth_user_id)
  select $1::text, $2::uuid where not exists (select 1 from vendors.vendors v
    where v.public_phone_e164 = $1 and not exists (select 1 from vendors.vendor_staff s
      where s.vendor_id = v.id and s.role = 'owner' and s.auth_user_id = $2::uuid))
  on conflict (phone_e164) do nothing$sql$, :'sys', array['+12045550131', :'person_2']), '0'::jsonb,
  'PHONE_CLAIM_SQL: another person''s claim changes nothing');
select is(pg_temp.v($sql$select auth_user_id from vendors.staff_phones where phone_e164 = $1$sql$, :'sys', array['+12045550131']),
  jsonb_build_array(jsonb_build_object('auth_user_id', :'person_1')), 'PHONE_HOLDER_SQL');
select is(pg_temp.v($sql$select auth_user_id from vendors.staff_phones where phone_e164 = $1$sql$, :'a_owner', array['+12045550131']), '[]'::jsonb,
  'PHONE_HOLDER_SQL: system only');
select is(pg_temp.as_actor('svc_vendor_app', :'sys', format(
  'update vendors.vendors set public_phone_e164 = %L where id = %L', '+12045550166', :'va')), 'ok:1',
  'a public phone (fixture)');
select is(pg_temp.as_actor('svc_vendor_app', :'sys', format(
  'insert into vendors.staff_phones (phone_e164, auth_user_id) values (%L, %L)', '+12045550166', :'person_2')), '23505',
  'a public phone cannot be claimed as a staff number, even by a plain insert (trigger)');
select is(pg_temp.v($sql$select v.id from vendors.vendors v
  where v.public_phone_e164 = $1 and not exists (select 1 from vendors.vendor_staff s
    where s.vendor_id = v.id and s.role = 'owner' and s.auth_user_id = $2::uuid) limit 1$sql$, :'sys', array['+12045550166', :'person_1']),
  '[]'::jsonb, 'PUBLIC_PHONE_TAKEN_SQL: the owner''s own number is not taken (D-132)');
select is(pg_temp.v($sql$insert into vendors.staff_phones (phone_e164, auth_user_id)
  select $1::text, $2::uuid where not exists (select 1 from vendors.vendors v
    where v.public_phone_e164 = $1 and not exists (select 1 from vendors.vendor_staff s
      where s.vendor_id = v.id and s.role = 'owner' and s.auth_user_id = $2::uuid))
  on conflict (phone_e164) do nothing$sql$, :'sys', array['+12045550166', :'person_1']), '1'::jsonb,
  'PHONE_CLAIM_SQL: the vendor''s owner may claim the public phone as their own number (D-132)');
select is(pg_temp.v($sql$delete from vendors.staff_phones where phone_e164 = $1$sql$, :'sys', array['+12045550166']), '1'::jsonb,
  'release the owner''s claim (fixture)');
select is(pg_temp.as_actor('svc_vendor_app', :'sys', format(
  'update vendors.vendors set public_phone_e164 = null where id = %L', :'va')), 'ok:1',
  'back to none');
select is(pg_temp.v($sql$delete from vendors.staff_phones p where p.phone_e164 = $1
  and p.auth_user_id = $2 and not exists (select 1 from vendors.vendor_staff s
    where s.phone_e164 = p.phone_e164 and s.auth_user_id = p.auth_user_id)$sql$, :'sys', array['+12045550131', :'person_1']), '0'::jsonb,
  'PHONE_RELEASE_SQL: a number still in use stays held');

-- slots (system only) and the hold race -----------------------------------------------------------
select is(pg_temp.as_actor('svc_vendor_app', :'sys', format(
  'insert into vendors.calendar_slots (id, vendor_id, starts_at, ends_at) values (%L, %L, %L, %L)',
  :'slot_1', :'vb', '2026-12-05 15:00+00', '2026-12-05 16:00+00')), 'ok:1', 'a free slot (fixture)');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, starts_at, ends_at, status, booking_id, hold_expires_at from vendors.calendar_slots
  where vendor_id = $1 and starts_at >= $2 and starts_at < $3
    and (status = 'free' or (status = 'held' and hold_expires_at <= $4))
  order by starts_at limit 200$sql$, :'sys',
  array[:'vb', '2026-12-05 00:00+00', '2026-12-06 00:00+00', '2026-12-03 12:00+00'])), 1, 'SLOTS_FREE_SQL');
select is(jsonb_array_length(pg_temp.v($sql$update vendors.calendar_slots set status = 'held', booking_id = $4,
  hold_expires_at = $5
  where vendor_id = $1 and starts_at = $2 and ends_at = $3
    and (status = 'free' or (status = 'held' and (hold_expires_at <= $6 or booking_id = $4)))
  returning id, vendor_id, starts_at, ends_at, status, booking_id, hold_expires_at$sql$, :'sys',
  array[:'vb', '2026-12-05 15:00+00', '2026-12-05 16:00+00', :'booking_1', '2026-12-03 12:30+00', '2026-12-03 12:00+00'])),
  1, 'SLOT_HOLD_SQL: the first hold wins');
select is(pg_temp.v($sql$update vendors.calendar_slots set status = 'held', booking_id = $4,
  hold_expires_at = $5
  where vendor_id = $1 and starts_at = $2 and ends_at = $3
    and (status = 'free' or (status = 'held' and (hold_expires_at <= $6 or booking_id = $4)))
  returning id, vendor_id, starts_at, ends_at, status, booking_id, hold_expires_at$sql$, :'sys',
  array[:'vb', '2026-12-05 15:00+00', '2026-12-05 16:00+00', :'booking_2', '2026-12-03 12:31+00', '2026-12-03 12:01+00']),
  '[]'::jsonb, 'SLOT_HOLD_SQL: a second hold before it expires changes nothing');
select is(pg_temp.v($sql$select id, vendor_id, starts_at, ends_at, status, booking_id, hold_expires_at from vendors.calendar_slots
  where vendor_id = $1 and starts_at = $2 and ends_at = $3$sql$, :'sys', array[:'vb', '2026-12-05 15:00+00', '2026-12-05 16:00+00']) -> 0 ->> 'booking_id',
  :'booking_1', 'SLOT_FIND_SQL: still the first booking''s');
select is(pg_temp.v($sql$update vendors.calendar_slots set status = 'held', booking_id = $4,
  hold_expires_at = $5
  where vendor_id = $1 and starts_at = $2 and ends_at = $3
    and (status = 'free' or (status = 'held' and (hold_expires_at <= $6 or booking_id = $4)))
  returning id, vendor_id, starts_at, ends_at, status, booking_id, hold_expires_at$sql$, :'sys',
  array[:'vb', '2026-12-05 15:00+00', '2026-12-05 16:00+00', :'booking_1', '2026-12-03 12:20+00', '2026-12-03 12:05+00']) -> 0 ->> 'booking_id',
  :'booking_1', 'SLOT_HOLD_SQL: the same booking re-holds its slot, extending the hold');
select is(jsonb_array_length(pg_temp.v($sql$update vendors.calendar_slots set status = 'held', booking_id = $4,
  hold_expires_at = $5
  where vendor_id = $1 and starts_at = $2 and ends_at = $3
    and (status = 'free' or (status = 'held' and (hold_expires_at <= $6 or booking_id = $4)))
  returning id, vendor_id, starts_at, ends_at, status, booking_id, hold_expires_at$sql$, :'sys',
  array[:'vb', '2026-12-05 15:00+00', '2026-12-05 16:00+00', :'booking_2', '2026-12-03 13:00+00', '2026-12-03 12:30+00'])),
  1, 'SLOT_HOLD_SQL: an expired hold can be taken');
select is(pg_temp.v($sql$update vendors.calendar_slots set status = 'free',
  booking_id = null, hold_expires_at = null where id = $1 and status = 'held'$sql$, :'sys', array[:'slot_1']), '1'::jsonb, 'SLOT_RELEASE_SQL');
select is(pg_temp.v($sql$select id, vendor_id, starts_at, ends_at, status, booking_id, hold_expires_at from vendors.calendar_slots where id = $1$sql$, :'sys', array[:'slot_1']) -> 0 ->> 'status', 'free', 'SLOT_SQL: free again');
select is(pg_temp.v($sql$select id, vendor_id, starts_at, ends_at, status, booking_id, hold_expires_at from vendors.calendar_slots where id = $1$sql$, :'b_owner', array[:'slot_1']), '[]'::jsonb, 'SLOT_SQL: system only');
select is(pg_temp.v($sql$update vendors.calendar_slots set status = 'held', booking_id = $4,
  hold_expires_at = $5
  where vendor_id = $1 and starts_at = $2 and ends_at = $3
    and (status = 'free' or (status = 'held' and (hold_expires_at <= $6 or booking_id = $4)))
  returning id, vendor_id, starts_at, ends_at, status, booking_id, hold_expires_at$sql$, :'b_owner',
  array[:'vb', '2026-12-05 15:00+00', '2026-12-05 16:00+00', :'booking_1', '2026-12-03 12:30+00', '2026-12-03 12:00+00']),
  '[]'::jsonb, 'SLOT_HOLD_SQL: not as a vendor');
select is(pg_temp.as_actor('svc_vendor_app', :'sys', format(
  'update vendors.calendar_slots set status = %L where id = %L', 'held', :'slot_1')), '23514',
  'a held slot has its booking and its expiry');

-- the paid slot (D-166 items 14, 22): booked on booking.confirmed, freed only by its own booking ---
select is(pg_temp.as_actor('svc_vendor_app', :'sys', format(
  'update vendors.calendar_slots set status = %L, booking_id = %L, hold_expires_at = %L where id = %L',
  'held', :'booking_1', '2026-12-03 12:30+00', :'slot_1')), 'ok:1', 'booking 1 holds the slot (fixture)');
select is(pg_temp.v($sql$update vendors.calendar_slots set status = 'free',
  booking_id = null, hold_expires_at = null
  where id = $1 and booking_id = $2 and status in ('held', 'booked') returning id$sql$, :'sys', array[:'slot_1', :'booking_2']),
  '[]'::jsonb, 'SLOT_RELEASE_BOOKING_SQL: another booking''s late release frees nothing');
select is(pg_temp.v($sql$update vendors.calendar_slots set status = 'booked',
  hold_expires_at = null
  where vendor_id = $1 and starts_at = $2 and ends_at = $3 and booking_id = $4
    and status in ('held', 'booked') returning id$sql$, :'sys',
  array[:'vb', '2026-12-05 15:00+00', '2026-12-05 16:00+00', :'booking_2']),
  '[]'::jsonb, 'SLOT_BOOK_SQL: never books a slot another booking holds');
select is(jsonb_array_length(pg_temp.v($sql$update vendors.calendar_slots set status = 'booked',
  hold_expires_at = null
  where vendor_id = $1 and starts_at = $2 and ends_at = $3 and booking_id = $4
    and status in ('held', 'booked') returning id$sql$, :'sys',
  array[:'vb', '2026-12-05 15:00+00', '2026-12-05 16:00+00', :'booking_1'])),
  1, 'SLOT_BOOK_SQL: books its own booking''s hold');
select is(pg_temp.v($sql$update vendors.calendar_slots set status = 'held', booking_id = $4,
  hold_expires_at = $5
  where vendor_id = $1 and starts_at = $2 and ends_at = $3
    and (status = 'free' or (status = 'held' and (hold_expires_at <= $6 or booking_id = $4)))
  returning id, vendor_id, starts_at, ends_at, status, booking_id, hold_expires_at$sql$, :'sys',
  array[:'vb', '2026-12-05 15:00+00', '2026-12-05 16:00+00', :'booking_1', '2026-12-04 13:00+00', '2026-12-04 12:30+00']),
  '[]'::jsonb, 'SLOT_HOLD_SQL: a booked slot is never held again, even by its own booking');
select is(pg_temp.v($sql$update vendors.calendar_slots set status = 'free',
  booking_id = null, hold_expires_at = null where id = $1 and status = 'held'$sql$, :'sys', array[:'slot_1']),
  '0'::jsonb, 'SLOT_RELEASE_SQL: a booked slot is left alone without the booking');
select is(pg_temp.v($sql$update vendors.calendar_slots set status = 'free',
  booking_id = null, hold_expires_at = null
  where booking_id = $1 and status in ('held', 'booked')$sql$, :'b_owner', array[:'booking_1']),
  '0'::jsonb, 'SLOT_FREE_BOOKING_SQL: not as a vendor');
select is(pg_temp.v($sql$update vendors.calendar_slots set status = 'free',
  booking_id = null, hold_expires_at = null
  where booking_id = $1 and status in ('held', 'booked')$sql$, :'sys', array[:'booking_1']),
  '1'::jsonb, 'SLOT_FREE_BOOKING_SQL: booking.cancelled frees the booked slot');
select is(pg_temp.as_actor('svc_vendor_app', :'sys', format(
  'update vendors.calendar_slots set status = %L, booking_id = %L, hold_expires_at = null where id = %L',
  'booked', :'booking_1', :'slot_1')), 'ok:1', 'booked again (fixture)');
select is(jsonb_array_length(pg_temp.v($sql$update vendors.calendar_slots set status = 'free',
  booking_id = null, hold_expires_at = null
  where id = $1 and booking_id = $2 and status in ('held', 'booked') returning id$sql$, :'sys', array[:'slot_1', :'booking_1'])),
  1, 'SLOT_RELEASE_BOOKING_SQL: its own booking frees its booked slot');

-- listCandidates (docs/ALGORITHMS.md §1) ---------------------------------------------------------
-- Thursday 2026-12-03 18:00 UTC is 12:00 in Winnipeg (CST, UTC-6).
create temp table q (name text primary key, args text[]);
insert into q values
  ('a_4990_delivery', pg_temp.away(49.8951, -97.1384, 4990, 0) || array['product', null, 'delivery', '2026-12-03 18:00+00', '25000']),
  ('a_5010_delivery', pg_temp.away(49.8951, -97.1384, 5010, 0) || array['product', null, 'delivery', '2026-12-03 18:00+00', '25000']),
  ('a_5010_pickup', pg_temp.away(49.8951, -97.1384, 5010, 0) || array['product', null, 'pickup', '2026-12-03 18:00+00', '25000']),
  ('a_5010_any', pg_temp.away(49.8951, -97.1384, 5010, 0) || array['product', null, null, '2026-12-03 18:00+00', '25000']),
  ('a_26k_pickup', pg_temp.away(49.8951, -97.1384, 26000, 90) || array['product', null, 'pickup', '2026-12-03 18:00+00', '25000']),
  ('a_night', pg_temp.away(49.8951, -97.1384, 100, 0) || array['product', null, null, '2026-12-04 05:00+00', '25000']),
  ('a_dst_open', pg_temp.away(49.8951, -97.1384, 100, 0) || array['product', null, null, '2026-07-02 14:00+00', '25000']),
  ('a_dst_closed', pg_temp.away(49.8951, -97.1384, 100, 0) || array['product', null, null, '2026-07-02 13:59+00', '25000']),
  ('a_closed_day', pg_temp.away(49.8951, -97.1384, 100, 0) || array['product', null, null, '2026-12-25 18:00+00', '25000']),
  ('a_category', pg_temp.away(49.8951, -97.1384, 100, 0) || array['product', 'groceries_african', null, '2026-12-03 18:00+00', '25000']),
  ('a_other_category', pg_temp.away(49.8951, -97.1384, 100, 0) || array['product', 'bakery', null, '2026-12-03 18:00+00', '25000']),
  ('b_inside', array['-97.1', '49.95', 'service', 'plumbing', null, '2026-12-03 18:00+00', '25000']),
  ('b_inside_delivery', array['-97.1', '49.95', 'service', 'plumbing', 'delivery', '2026-12-03 18:00+00', '25000']),
  ('b_outside', array['-97.5', '49.95', 'service', 'plumbing', null, '2026-12-03 18:00+00', '25000']),
  ('b_saturday', array['-97.1', '49.95', 'service', 'plumbing', null, '2026-12-05 17:30+00', '25000']),
  ('b_after_expiry', array['-97.1', '49.95', 'service', 'plumbing', null, '2027-07-01 18:00+00', '25000']),
  ('b_electrical', array['-97.1', '49.95', 'service', 'electrical', null, '2026-12-03 18:00+00', '25000']),
  ('b_any', array['-97.1', '49.95', 'service', null, null, '2026-12-03 18:00+00', '25000']),
  -- The documents print 2027-06-30: 03:30 UTC on 1 July is 22:30 on 30 June in Winnipeg (CDT).
  ('b_last_local_day', array['-97.1', '49.95', 'service', 'plumbing', null, '2027-07-01 03:30+00', '25000']),
  ('b_next_local_day', array['-97.1', '49.95', 'service', 'plumbing', null, '2027-07-01 05:30+00', '25000']);

create function pg_temp.cand(p_name text, p_ctx jsonb default '{"actor_kind": "system"}') returns jsonb
language sql as $$ select pg_temp.v($sql$with q as (
    select extensions.st_setsrid(extensions.st_makepoint($1::float8, $2::float8), 4326)::extensions.geography as pt,
      $6::timestamptz as at)
  select v.id as vendor_id, l.id as location_id,
    round(extensions.st_distance(l.geom, q.pt))::int as distance_m
  from q, vendors.vendors v
  join vendors.vendor_locations l on l.vendor_id = v.id
  where v.status = 'approved' and v.kind = $3 and not l.paused and l.geom is not null
    and exists (select 1 from vendors.vendor_categories c where c.vendor_id = v.id
      and c.paused_at is null and ($4::text is null or c.category = $4)
      and not exists (select 1 from vendors.required_documents r
        where r.vendor_kind = v.kind and (r.category is null or r.category = c.category)
          and not exists (select 1 from vendors.vendor_documents d
            where d.vendor_id = v.id and d.kind = r.doc_kind and d.status = 'approved'
              and (d.expires_at is null
                or d.expires_at >= (q.at at time zone l.timezone)::date))))
    and case when v.kind = 'service' then
          l.service_area is not null and extensions.st_covers(l.service_area, q.pt)
        else
          (($5::text is null or $5 = 'delivery') and l.delivery_enabled
            and extensions.st_dwithin(l.geom, q.pt, l.delivery_radius_m))
          or (($5::text is null or $5 = 'pickup') and l.pickup_enabled
            and extensions.st_dwithin(l.geom, q.pt, $7::float8))
        end
    and not exists (select 1 from vendors.vendor_closures x where x.location_id = l.id
      and x.starts_at <= q.at and q.at < x.ends_at)
    and (exists (select 1 from vendors.vendor_hours h where h.location_id = l.id
          and h.weekday = extract(dow from (q.at at time zone l.timezone))
          and (q.at at time zone l.timezone)::time >= h.opens
          and (q.at at time zone l.timezone)::time < h.closes)
      or (v.kind = 'service' and exists (select 1 from vendors.calendar_slots s
          where s.vendor_id = v.id and s.starts_at <= q.at and q.at < s.ends_at
            and (s.status = 'free' or (s.status = 'held' and s.hold_expires_at <= $8::timestamptz)))))
  order by distance_m, v.id, l.id
  limit 100$sql$, p_ctx, (select args from q where name = p_name) || array['2026-12-03 12:00+00']) $$;
create function pg_temp.hit(p_name text, p_vendor text) returns boolean language sql as $$
  select exists (select 1 from jsonb_array_elements(pg_temp.cand(p_name)) e where e ->> 'vendor_id' = p_vendor) $$;

select ok(pg_temp.hit('a_4990_delivery', :'va'), 'CANDIDATES_SQL: delivery 4,990 m away, inside a 5 km radius');
select is((select (e ->> 'distance_m')::int from jsonb_array_elements(pg_temp.cand('a_4990_delivery')) e where e ->> 'vendor_id' = :'va'),
  4990, 'the straight-line distance in metres');
select ok(not pg_temp.hit('a_5010_delivery', :'va'), 'delivery 5,010 m away is outside the radius');
select ok(pg_temp.hit('a_5010_pickup', :'va'), 'pickup at 5,010 m is within the pickup distance');
select ok(pg_temp.hit('a_5010_any', :'va'), 'no fulfilment asked: either one serves');
select ok(not pg_temp.hit('a_26k_pickup', :'va'), 'pickup beyond the pickup distance');
select ok(not pg_temp.hit('a_night', :'va'), '23:00 in Winnipeg: closed');
select ok(pg_temp.hit('a_dst_open', :'va'), 'summer (CDT, UTC-5): 14:00 UTC is 09:00, open');
select ok(not pg_temp.hit('a_dst_closed', :'va'), 'summer: 13:59 UTC is 08:59, closed');
select ok(not pg_temp.hit('a_closed_day', :'va'), 'a closure covers the time');
select ok(pg_temp.hit('a_category', :'va'), 'its category');
select ok(not pg_temp.hit('a_other_category', :'va'), 'not a category it does not have');
select is(pg_temp.cand('a_4990_delivery', :'b_owner'), '[]'::jsonb,
  'CANDIDATES_SQL as another vendor finds nothing of vendor A (listCandidates runs as system)');

select ok(pg_temp.hit('b_inside', :'vb'), 'a trade inside its service area, licence and insurance valid');
select ok(pg_temp.hit('b_inside_delivery', :'vb'), 'a trade ignores the fulfilment');
select ok(not pg_temp.hit('b_outside', :'vb'), 'outside the service area');
select ok(not pg_temp.hit('b_saturday', :'vb'), 'a Saturday with no hours and no free slot');
select ok(not pg_temp.hit('b_after_expiry', :'vb'), 'after the licence and insurance expire');
select ok(pg_temp.hit('b_electrical', :'vb') = false, 'a category the trade does not have');
select ok(pg_temp.hit('b_any', :'vb'), 'no category asked: a trade with one fully covered category');
select is(pg_temp.as_actor('svc_vendor_app', :'sys', format(
  'insert into vendors.calendar_slots (id, vendor_id, starts_at, ends_at) values (%L, %L, %L, %L), (%L, %L, %L, %L)',
  '00000000-0000-7000-8000-00000000d053', :'vb', '2027-07-01 03:00+00', '2027-07-01 04:00+00',
  '00000000-0000-7000-8000-00000000d054', :'vb', '2027-07-01 05:00+00', '2027-07-01 06:00+00')), 'ok:2',
  'two free slots around midnight in Winnipeg (fixture)');
select ok(pg_temp.hit('b_last_local_day', :'vb'), 'a document is valid through its printed date in the location''s timezone');
select ok(not pg_temp.hit('b_next_local_day', :'vb'), 'and not the next local day');

select is(pg_temp.as_actor('svc_vendor_app', :'sys', format(
  'insert into vendors.calendar_slots (id, vendor_id, starts_at, ends_at) values (%L, %L, %L, %L)',
  '00000000-0000-7000-8000-00000000d052', :'vb', '2026-12-05 17:00+00', '2026-12-05 18:00+00')), 'ok:1',
  'a Saturday free slot (fixture)');
select ok(pg_temp.hit('b_saturday', :'vb'), 'a trade with a free slot at the time is a candidate outside its hours');

select is(pg_temp.v($sql$update vendors.vendor_categories set paused_at = $3
  where vendor_id = $1 and category = any($2::text[]) and (paused_at is null) <> ($3::timestamptz is null)
  returning category$sql$, :'sys', array[:'vb', '{plumbing}', now()::text]),
  '[{"category": "plumbing"}]'::jsonb, 'the expiry job pauses plumbing');
select ok(not pg_temp.hit('b_inside', :'vb'), 'a paused category is not a candidate');
select is(pg_temp.v($sql$update vendors.vendor_categories set paused_at = $3
  where vendor_id = $1 and category = any($2::text[]) and (paused_at is null) <> ($3::timestamptz is null)
  returning category$sql$, :'sys', array[:'vb', '{plumbing}', null]),
  '[{"category": "plumbing"}]'::jsonb, 'lifted again');
select is(pg_temp.v($sql$update vendors.vendor_documents set status = $2, reason = $3,
  reviewed_by = $4, reviewed_at = $5, reminded_days = $6 where id = $1 and vendor_id = $7$sql$, :'ops', array[:'doc_b_lic', 'rejected', 'blurry', :'person_1', now()::text, null, :'vb']),
  '1'::jsonb, 'the licence is no longer approved');
select ok(not pg_temp.hit('b_inside', :'vb'), 'a trade without its approved licence is not a candidate');
select ok(not pg_temp.hit('b_any', :'vb'),
  'no category asked: the licence of its only category still counts');
select is(pg_temp.v($sql$update vendors.vendor_documents set status = $2, reason = $3,
  reviewed_by = $4, reviewed_at = $5, reminded_days = $6 where id = $1 and vendor_id = $7$sql$, :'ops', array[:'doc_b_lic', 'approved', null, :'person_1', now()::text, null, :'vb']),
  '1'::jsonb, 'approved again');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, self_delivery_enabled = $4, delivery_radius_m = $5,
  pickup_hold_minutes = $6, paused = $7, paused_at = $8,
  service_area = case when $9::text is null then null
    else extensions.st_multi(extensions.st_geomfromtext($9::text, 4326))::extensions.geography end
  where id = $1 and vendor_id = $10$sql$, :'a_owner',
  array[:'la', 'true', 'true', 'false', '5000', '120', 'true', now()::text, null, :'va']),
  '1'::jsonb, 'LOCATION_SAVE_SQL: PAUSE');
select ok(not pg_temp.hit('a_4990_delivery', :'va'), 'a paused location is not a candidate');
select is(pg_temp.v($sql$update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, self_delivery_enabled = $4, delivery_radius_m = $5,
  pickup_hold_minutes = $6, paused = $7, paused_at = $8,
  service_area = case when $9::text is null then null
    else extensions.st_multi(extensions.st_geomfromtext($9::text, 4326))::extensions.geography end
  where id = $1 and vendor_id = $10$sql$, :'a_owner',
  array[:'la', 'true', 'true', 'false', '5000', '120', 'false', null, null, :'va']),
  '1'::jsonb, 'LOCATION_SAVE_SQL: RESUME');
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'ops', array[:'va', 'Ama''s', 'paused', 'review', null, null]),
  '1'::jsonb, 'staff pause vendor A');
select ok(not pg_temp.hit('a_4990_delivery', :'va'), 'a vendor that is not approved is not a candidate');

-- ratings ----------------------------------------------------------------------------------------
select is(pg_temp.v($sql$insert into vendors.review_ratings (review_id, vendor_id, rating)
  values ($1, $2, $3) on conflict (review_id) do nothing returning review_id$sql$, :'sys', array[:'review_1', :'vb', '5']),
  jsonb_build_array(jsonb_build_object('review_id', :'review_1')), 'RATING_ADD_SQL');
select is(pg_temp.v($sql$insert into vendors.review_ratings (review_id, vendor_id, rating)
  values ($1, $2, $3) on conflict (review_id) do nothing returning review_id$sql$, :'sys', array[:'review_1', :'vb', '5']), '[]'::jsonb,
  'RATING_ADD_SQL: a review counts once');
select is(pg_temp.v($sql$insert into vendors.review_ratings (review_id, vendor_id, rating)
  values ($1, $2, $3) on conflict (review_id) do nothing returning review_id$sql$, :'sys', array[:'review_2', :'vb', '2']),
  jsonb_build_array(jsonb_build_object('review_id', :'review_2')), 'RATING_ADD_SQL: a second');
select is(pg_temp.v($sql$update vendors.vendors v set
  rating_count = (select count(*) from vendors.review_ratings r where r.vendor_id = v.id),
  rating_avg = (select round(avg(r.rating), 2) from vendors.review_ratings r where r.vendor_id = v.id)
  where v.id = $1$sql$, :'sys', array[:'vb']), '1'::jsonb, 'RATING_REFRESH_SQL');
select is((pg_temp.v($sql$select id, kind, legal_name, display_name, business_number, gst_hst_number, status,
  status_reason, commission_bps_override, stripe_connect_account_id, rating_avg, rating_count,
  accept_rate, on_time_rate, legal_hold, closed_at, created_at, public_phone_e164 from vendors.vendors where id = $1$sql$, :'sys', array[:'vb']) -> 0 ->> 'rating_avg')::numeric, 3.50,
  'the average of what counts');
select is(pg_temp.v($sql$delete from vendors.review_ratings where review_id = $1
  returning vendor_id$sql$, :'sys', array[:'review_1']),
  jsonb_build_array(jsonb_build_object('vendor_id', :'vb')), 'RATING_REMOVE_SQL');
select is(pg_temp.v($sql$insert into vendors.review_ratings (review_id, vendor_id, rating)
  values ($1, $2, $3) on conflict (review_id) do nothing returning review_id$sql$, :'b_owner', array['00000000-0000-7000-8000-00000000d073', :'vb', '5']),
  '"42501"'::jsonb, 'RATING_ADD_SQL: a vendor never rates itself');

-- retention (§22) --------------------------------------------------------------------------------
select is(pg_temp.v($sql$update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1$sql$, :'ops', array[:'vb', 'Bo Plumbing', 'closed', 'left', '2025-01-01 00:00+00', null]),
  '1'::jsonb, 'trade B closed long ago');
select ok(exists (select 1 from jsonb_array_elements(pg_temp.v($sql$select v.id from vendors.vendors v
  where v.status = 'closed' and v.closed_at < $1 and not v.legal_hold
    and (exists (select 1 from vendors.vendor_documents d where d.vendor_id = v.id)
      or exists (select 1 from vendors.vendor_staff s where s.vendor_id = v.id
        and (s.phone_e164 is not null or s.pending_phone_e164 is not null)))
  order by v.closed_at limit $2$sql$, :'sys', array['2025-12-01 00:00+00', '100'])) e
  where e ->> 'id' = :'vb'), 'RETENTION_DUE_SQL: closed more than 12 months ago, with documents');
select ok(not exists (select 1 from jsonb_array_elements(pg_temp.v($sql$select v.id from vendors.vendors v
  where v.status = 'closed' and v.closed_at < $1 and not v.legal_hold
    and (exists (select 1 from vendors.vendor_documents d where d.vendor_id = v.id)
      or exists (select 1 from vendors.vendor_staff s where s.vendor_id = v.id
        and (s.phone_e164 is not null or s.pending_phone_e164 is not null)))
  order by v.closed_at limit $2$sql$, :'sys', array['2024-12-01 00:00+00', '100'])) e
  where e ->> 'id' = :'vb'), 'RETENTION_DUE_SQL: not before the 12 months');
select is(pg_temp.v($sql$delete from vendors.vendor_documents where vendor_id = $1
  returning r2_key$sql$, :'b_owner', array[:'vb']), '[]'::jsonb,
  'DOCUMENTS_DELETE_SQL: a vendor deletes nothing');
select is(jsonb_array_length(pg_temp.v($sql$select r2_key from vendors.vendor_documents where vendor_id = $1
  order by created_at, id$sql$, :'sys', array[:'vb'])), 2,
  'DOCUMENT_KEYS_SQL: every key of the vendor');
select is(pg_temp.v($sql$select r2_key from vendors.vendor_documents where vendor_id = $1
  order by created_at, id$sql$, :'a_owner', array[:'vb']), '[]'::jsonb,
  'DOCUMENT_KEYS_SQL: never another vendor''s');
select is(jsonb_array_length(pg_temp.v($sql$delete from vendors.vendor_documents where vendor_id = $1
  returning r2_key$sql$, :'sys', array[:'vb'])), 2,
  'DOCUMENTS_DELETE_SQL: system deletes them and returns the R2 keys');
select is(jsonb_array_length(pg_temp.v($sql$update vendors.vendor_staff set phone_e164 = null,
  phone_verified_at = null, pending_phone_e164 = null, pending_challenge_id = null,
  pending_expires_at = null where vendor_id = $1 returning auth_user_id$sql$, :'sys', array[:'vb'])), 1,
  'STAFF_PHONES_ERASE_SQL');
select is(pg_temp.v($sql$delete from vendors.staff_phones p
  where p.auth_user_id = any($1::uuid[]) and not exists (select 1 from vendors.vendor_staff s
    where s.phone_e164 = p.phone_e164 and s.auth_user_id = p.auth_user_id)$sql$, :'sys', array['{' || :'person_2' || '}']), '0'::jsonb,
  'PHONES_ORPHANED_DELETE_SQL: nothing of person 2 held');
select is(pg_temp.v($sql$update vendors.vendor_staff set phone_e164 = $2,
  phone_verified_at = $3, pending_phone_e164 = $4, pending_challenge_id = $5,
  pending_expires_at = $6 where id = $1 and vendor_id = $7$sql$, :'a_owner', array[:'sa_owner', null, null, null, null, null, :'va']),
  '1'::jsonb, 'vendor A''s owner drops the number');
select is(pg_temp.v($sql$delete from vendors.staff_phones p
  where p.auth_user_id = any($1::uuid[]) and not exists (select 1 from vendors.vendor_staff s
    where s.phone_e164 = p.phone_e164 and s.auth_user_id = p.auth_user_id)$sql$, :'sys', array['{' || :'person_1' || '}']), '1'::jsonb,
  'PHONES_ORPHANED_DELETE_SQL: a number no membership uses is freed');

-- keyed answers ----------------------------------------------------------------------------------
select is(pg_temp.v($sql$select pg_advisory_xact_lock(hashtextextended($1, 0))$sql$, :'a_owner', array['updateProfile:key-1']) -> 0 ? 'pg_advisory_xact_lock',
  true, 'KEY_LOCK_SQL');
select is(pg_temp.v($sql$insert into vendors.idempotency (method, idempotency_key, vendor_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'a_owner', array['updateProfile', 'key-vendor-a-1', :'va', repeat('a', 64), '{}']),
  '[{"method": "updateProfile"}]'::jsonb, 'KEYED_INSERT_SQL: a vendor''s own answer');
select is(pg_temp.v($sql$insert into vendors.idempotency (method, idempotency_key, vendor_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'a_owner', array['updateProfile', 'key-vendor-a-2', :'vb', repeat('a', 64), '{}']),
  '"42501"'::jsonb, 'KEYED_INSERT_SQL: never under another vendor');
select is(pg_temp.v($sql$select request_hash, response from vendors.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'b_owner', array['updateProfile', 'key-vendor-a-1']), '[]'::jsonb,
  'KEYED_SQL: another vendor cannot read it');
select is(pg_temp.v($sql$insert into vendors.idempotency (method, idempotency_key, vendor_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'b_owner', array['updateProfile', 'key-vendor-a-1', :'vb', repeat('b', 64), '{}']),
  '[]'::jsonb, 'KEYED_INSERT_SQL: a key already taken inserts nothing (IDEMPOTENCY_KEY_REUSED)');
select is(jsonb_array_length(pg_temp.v($sql$select request_hash, response from vendors.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'sys', array['updateProfile', 'key-vendor-a-1'])), 1,
  'KEYED_SQL: system reads it (apply''s replay)');
select is(pg_temp.v($sql$select request_hash, response from vendors.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'ops', array['updateProfile', 'key-vendor-a-1']), '[]'::jsonb,
  'KEYED_SQL: staff never read a vendor''s answers (an upload URL)');
select is(pg_temp.v($sql$insert into vendors.idempotency (method, idempotency_key, vendor_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'ops', array['setStatus', 'key-ops-1', :'va', repeat('c', 64), '{}']),
  '[{"method": "setStatus"}]'::jsonb, 'KEYED_INSERT_SQL: a staff decision''s answer');
select is(pg_temp.v($sql$insert into vendors.idempotency (method, idempotency_key, vendor_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'ops', array['getUploadUrl', 'key-ops-2', :'va', repeat('c', 64), '{}']),
  '"42501"'::jsonb, 'KEYED_INSERT_SQL: staff write no other method''s answer');

select * from finish();
rollback;
