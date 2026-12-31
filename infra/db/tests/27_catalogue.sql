-- catalogue-quotes-service, step 11 (0027): the catalogue schema's tables. Shape, RLS
-- (docs/RLS_POLICIES.md, "catalogue tables"), who can reach the tables, the constraints the service
-- relies on, search relevance (English, French, synonyms' terms, vectors), and every statement of
-- services/catalogue-quotes-service/src/db.ts (but closed_users', in 50_catalogue_closed_users.sql)
-- run verbatim as svc_catalogue_app with the context withActor sets (test/db.test.ts keeps each text
-- equal to the one in src/db.ts). Parameters are put in as untyped literals, as node-postgres sends
-- them. Every row is added by this test (ids below) and rolled back with it, and assertions are
-- filtered to those rows where the database may hold others, so it can run on a database in use
-- (--existing). One exception: before the
-- system claim, other due embedding jobs are moved out of the window, undone by the rollback.
\ir helpers.psql
select plan(147);

\set va 00000000-0000-7000-8000-0000000b0001
\set vb 00000000-0000-7000-8000-0000000b0002
\set vp 00000000-0000-7000-8000-0000000b0003
\set vt 00000000-0000-7000-8000-0000000b0004
\set loc_a 00000000-0000-7000-8000-0000000b0011
\set loc_b 00000000-0000-7000-8000-0000000b0012
\set loc_p 00000000-0000-7000-8000-0000000b0013
\set a1 00000000-0000-7000-8000-0000000b0021
\set a2 00000000-0000-7000-8000-0000000b0022
\set a3 00000000-0000-7000-8000-0000000b0023
\set b1 00000000-0000-7000-8000-0000000b0024
\set p1 00000000-0000-7000-8000-0000000b0025
\set t1 00000000-0000-7000-8000-0000000b0031
\set user_a 00000000-0000-7000-8000-0000000b0041
\set user_b 00000000-0000-7000-8000-0000000b0042
\set q1 00000000-0000-7000-8000-0000000b0051
\set q2 00000000-0000-7000-8000-0000000b0052
\set q3 00000000-0000-7000-8000-0000000b0053
\set j1 00000000-0000-7000-8000-0000000b0061
\set j2 00000000-0000-7000-8000-0000000b0062
\set j3 00000000-0000-7000-8000-0000000b0063
\set ev1 00000000-0000-7000-8000-0000000b0071

create temp table cat_tables (name text primary key);
insert into cat_tables values ('vendor_signals_cache'), ('products'), ('services_offered'),
  ('embeddings'), ('embedding_jobs'), ('quote_requests'), ('synonyms'), ('ranking_weights'),
  ('idempotency');

-- Runs `p_sql` as svc_catalogue_app with the context `p_ctx` (the keys of docs/RLS_POLICIES.md),
-- its $n replaced by the n-th of `p_args` as a quoted literal (NULL for null). Returns the rows as
-- a JSON array for a select or a statement with RETURNING, otherwise the number of rows changed,
-- or the error's SQLSTATE as a JSON string. Role and context are cleared afterwards either way.
create function pg_temp.c(p_sql text, p_ctx jsonb, p_args text[] default '{}') returns jsonb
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
    execute 'set local role svc_catalogue_app';
    foreach k in array array['actor_kind', 'user_id', 'vendor_id', 'vendor_role', 'vendor_status',
                             'staff_role'] loop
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
  foreach k in array array['actor_kind', 'user_id', 'vendor_id', 'vendor_role', 'vendor_status',
                           'staff_role'] loop
    perform set_config('app.' || k, '', true);
  end loop;
  return out;
end
$$;

-- The ids in a result, sorted, as one text (for comparing sets of rows).
create function pg_temp.ids(p jsonb) returns text language sql as $$
  select coalesce(string_agg(x ->> 'id', ',' order by x ->> 'id'), '')
  from jsonb_array_elements(case jsonb_typeof(p) when 'array' then p else '[]' end) x $$;
-- The ids in a result, in its order.
create function pg_temp.order_of(p jsonb) returns text language sql as $$
  select coalesce(string_agg(x.v ->> 'id', ',' order by x.n), '')
  from jsonb_array_elements(case jsonb_typeof(p) when 'array' then p else '[]' end)
    with ordinality x(v, n) $$;

\set sys '{"actor_kind": "system"}'
\set anon '{"actor_kind": "user"}'
\set nobody '{}'
\set ops '{"actor_kind": "staff", "staff_role": "ops"}'
\set finance '{"actor_kind": "staff", "staff_role": "finance"}'
select format('{"actor_kind": "user", "user_id": "%s"}', :'user_a') as as_a \gset
select format('{"actor_kind": "user", "user_id": "%s"}', :'user_b') as as_b \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "manager", "vendor_status": "approved"}', :'va') as ven_a \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "staff", "vendor_status": "approved"}', :'va') as ven_a_staff \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "paused"}', :'va') as ven_a_paused \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "approved"}', :'vb') as ven_b \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "approved"}', :'vp') as ven_p \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "approved"}', :'vt') as ven_t \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "paused"}', :'vt') as ven_t_paused \gset
select format('{%s,%s,%s}', :'loc_a', :'loc_b', :'loc_p') as locs \gset

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from cat_tables t
   join pg_class c on c.oid = to_regclass(format('catalogue.%I', t.name))
   where pg_get_userbyid(c.relowner) = 'svc_catalogue_owner' and c.relrowsecurity
     and c.relforcerowsecurity),
  9, 'the nine tables exist in catalogue, owned by svc_catalogue_owner, RLS enabled and forced');

select ok(
  (select count(*) = 2 from pg_indexes where schemaname = 'catalogue'
     and indexname in ('products_search', 'services_search') and indexdef like '%USING gin (search_tsv)%'),
  'full-text search is indexed (GIN) on products and services');

select is(
  (select format_type(atttypid, atttypmod) from pg_attribute
   where attrelid = 'catalogue.embeddings'::regclass and attname = 'embedding'),
  'vector', 'embeddings are pgvector vectors of no fixed size until the model is chosen');

-- Policies and privileges -------------------------------------------------------------------------
select results_eq(
  $$ select t.name collate "default", string_agg(p.cmd::text, ',' order by p.cmd::text)
     from cat_tables t left join pg_policies p
       on p.schemaname = 'catalogue' and p.tablename = t.name
          and p.roles = array['svc_catalogue_app']::name[] and p.permissive = 'PERMISSIVE'
     group by t.name order by 1 $$,
  $$ values ('embedding_jobs', 'DELETE,INSERT,SELECT,UPDATE'),
            ('embeddings', 'DELETE,INSERT,SELECT,UPDATE'),
            ('idempotency', 'DELETE,INSERT,SELECT'),
            ('products', 'DELETE,INSERT,SELECT,UPDATE'),
            ('quote_requests', 'INSERT,SELECT,UPDATE'),
            ('ranking_weights', 'INSERT,SELECT'),
            ('services_offered', 'DELETE,INSERT,SELECT,UPDATE'),
            ('synonyms', 'INSERT,SELECT'),
            ('vendor_signals_cache', 'INSERT,SELECT,UPDATE') $$,
  'svc_catalogue_app: exactly these policies, one per command');

select is(
  (select count(*)::int from pg_policies p join cat_tables t on p.tablename = t.name
   where p.schemaname = 'catalogue' and p.roles <> array['svc_catalogue_app']::name[]),
  0, 'no policy for any other role');

select results_eq(
  $$ select t.name collate "default", string_agg(p, ',' order by p)
     from cat_tables t cross join unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p
     where has_table_privilege('svc_catalogue_app', format('catalogue.%I', t.name), p)
     group by t.name order by 1 $$,
  $$ values ('embedding_jobs', 'delete,insert,select,update'),
            ('embeddings', 'delete,insert,select,update'),
            ('idempotency', 'delete,insert,select'),
            ('products', 'delete,insert,select,update'),
            ('quote_requests', 'insert,select,update'),
            ('ranking_weights', 'insert,select'),
            ('services_offered', 'delete,insert,select,update'),
            ('synonyms', 'insert,select'),
            ('vendor_signals_cache', 'insert,select,update') $$,
  'svc_catalogue_app''s rights: quotes never deleted, settings append-only, never truncate');

select is(
  (select count(*)::int from cat_tables
   cross join (select app_role as role from svc where app_role <> 'svc_catalogue_app'
               union all select owner_role from svc where owner_role <> 'svc_catalogue_owner'
               union all values ('anon'), ('authenticated'), ('service_role'), ('authenticator'),
                                ('svc_monitor_app')) r
   cross join unnest(array['select', 'insert', 'update', 'delete']) p
   where has_table_privilege(r.role, format('catalogue.%I', cat_tables.name), p)),
  0, 'no other service role, Supabase API role or the monitor has any right on these tables');

select is(
  pg_temp.as_actor('svc_vendor_app', '{"actor_kind": "system"}', 'select 1 from catalogue.products'),
  '42501', 'vendor-service''s runtime role cannot read the catalogue, even as system');

-- The context -------------------------------------------------------------------------------------
select is(pg_temp.c($sql$select set_config('app.actor_kind', $1, true),
  set_config('app.user_id', $2, true), set_config('app.vendor_id', $3, true),
  set_config('app.vendor_role', $4, true), set_config('app.vendor_status', $5, true)$sql$, :'nobody', array['vendor', '', :'va', 'manager', 'approved']) -> 0,
  jsonb_build_object('set_config', 'approved'),
  'SET_ACTOR_SQL sets the five values transaction-locally');

-- The vendor status cache --------------------------------------------------------------------------
select is(pg_temp.c($sql$insert into catalogue.vendor_signals_cache
  (vendor_id, kind, status, status_at) values ($1, $2, $3, $4)
  on conflict (vendor_id) do update set kind = excluded.kind, status = excluded.status,
    status_at = excluded.status_at, updated_at = now()
  where catalogue.vendor_signals_cache.status_at < excluded.status_at
    or (catalogue.vendor_signals_cache.status_at = excluded.status_at
      and excluded.status <> 'approved')$sql$, :'sys', array[:'va', 'product', 'approved', '2026-12-01T10:00:00Z']),
  '1'::jsonb, 'VENDOR_STATUS_SET_SQL: the event consumer (system) records a status');
select is(pg_temp.c($sql$insert into catalogue.vendor_signals_cache
  (vendor_id, kind, status, status_at) values ($1, $2, $3, $4)
  on conflict (vendor_id) do update set kind = excluded.kind, status = excluded.status,
    status_at = excluded.status_at, updated_at = now()
  where catalogue.vendor_signals_cache.status_at < excluded.status_at
    or (catalogue.vendor_signals_cache.status_at = excluded.status_at
      and excluded.status <> 'approved')$sql$, :'sys', array[:'vb', 'product', 'approved', '2026-12-01T10:00:00Z']),
  '1'::jsonb, 'VENDOR_STATUS_SET_SQL: a second vendor');
select is(pg_temp.c($sql$insert into catalogue.vendor_signals_cache
  (vendor_id, kind, status, status_at) values ($1, $2, $3, $4)
  on conflict (vendor_id) do update set kind = excluded.kind, status = excluded.status,
    status_at = excluded.status_at, updated_at = now()
  where catalogue.vendor_signals_cache.status_at < excluded.status_at
    or (catalogue.vendor_signals_cache.status_at = excluded.status_at
      and excluded.status <> 'approved')$sql$, :'sys', array[:'vp', 'product', 'approved', '2026-12-01T10:00:00Z']),
  '1'::jsonb, 'VENDOR_STATUS_SET_SQL: a third, approved first');
select is(pg_temp.c($sql$insert into catalogue.vendor_signals_cache
  (vendor_id, kind, status, status_at) values ($1, $2, $3, $4)
  on conflict (vendor_id) do update set kind = excluded.kind, status = excluded.status,
    status_at = excluded.status_at, updated_at = now()
  where catalogue.vendor_signals_cache.status_at < excluded.status_at
    or (catalogue.vendor_signals_cache.status_at = excluded.status_at
      and excluded.status <> 'approved')$sql$, :'sys', array[:'vt', 'service', 'approved', '2026-12-01T10:00:00Z']),
  '1'::jsonb, 'VENDOR_STATUS_SET_SQL: a trade');
select is(pg_temp.c($sql$insert into catalogue.vendor_signals_cache
  (vendor_id, kind, status, status_at) values ($1, $2, $3, $4)
  on conflict (vendor_id) do update set kind = excluded.kind, status = excluded.status,
    status_at = excluded.status_at, updated_at = now()
  where catalogue.vendor_signals_cache.status_at < excluded.status_at
    or (catalogue.vendor_signals_cache.status_at = excluded.status_at
      and excluded.status <> 'approved')$sql$, :'as_a', array[:'vb', 'product', 'closed', '2026-12-02T10:00:00Z']),
  '"42501"'::jsonb, 'VENDOR_STATUS_SET_SQL: a user cannot write the cache');
select is(pg_temp.c($sql$insert into catalogue.vendor_signals_cache
  (vendor_id, kind, status, status_at) values ($1, $2, $3, $4)
  on conflict (vendor_id) do update set kind = excluded.kind, status = excluded.status,
    status_at = excluded.status_at, updated_at = now()
  where catalogue.vendor_signals_cache.status_at < excluded.status_at
    or (catalogue.vendor_signals_cache.status_at = excluded.status_at
      and excluded.status <> 'approved')$sql$, :'ven_b', array[:'vb', 'product', 'approved', '2026-12-02T10:00:00Z']),
  '"42501"'::jsonb, 'VENDOR_STATUS_SET_SQL: nor a vendor its own status');
select is(pg_temp.c($sql$select status from catalogue.vendor_signals_cache where vendor_id = $1$sql$, :'anon', array[:'va']),
  '[{"status": "approved"}]'::jsonb, 'VENDOR_STATUS_SQL: any actor reads a vendor''s status');

-- Listings ----------------------------------------------------------------------------------------
select is(pg_temp.c($sql$insert into catalogue.products (id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text[], $18,
    $19, $20)$sql$, :'ven_a', array[:'a1', :'va', :'loc_a', 'Garri (white)',
  'Cassava flakes, fine grain', 'groceries', 'Ola', '1 kg', 'bag', '899', null, null, null,
  'basic_grocery', 'true', '12', '{}', 'true', now()::text, now()::text]),
  '1'::jsonb, 'PRODUCT_INSERT_SQL: the approved vendor''s manager lists a product');
select is(pg_temp.c($sql$insert into catalogue.products (id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text[], $18,
    $19, $20)$sql$, :'ven_a', array[:'a2', :'va', :'loc_a', 'Riz basmati',
  'Riz parfumé, long grain', 'groceries', null, '2 kg', null, '1299', '999', null, null,
  'basic_grocery', 'true', null, '{}', 'true', now()::text, now()::text]),
  '1'::jsonb, 'PRODUCT_INSERT_SQL: a French listing on sale');
select is(pg_temp.c($sql$insert into catalogue.products (id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text[], $18,
    $19, $20)$sql$, :'ven_a', array[:'a3', :'va', :'loc_a', 'Garri (yellow)',
  null, 'groceries', null, null, null, '950', null, null, null,
  'basic_grocery', 'true', null, '{}', 'false', (now() - interval '1 hour')::text, (now() - interval '1 hour')::text]),
  '1'::jsonb, 'PRODUCT_INSERT_SQL: an inactive listing');
select is(pg_temp.c($sql$insert into catalogue.products (id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text[], $18,
    $19, $20)$sql$, :'ven_b', array[:'b1', :'vb', :'loc_b', 'Gari Ijebu',
  'Sour and crisp, like garri from Ijebu', 'groceries', null, null, null, '799', null, null, null,
  'basic_grocery', 'true', null, '{}', 'true', now()::text, now()::text]),
  '1'::jsonb, 'PRODUCT_INSERT_SQL: another vendor');
select is(pg_temp.c($sql$insert into catalogue.products (id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text[], $18,
    $19, $20)$sql$, :'ven_p', array[:'p1', :'vp', :'loc_p', 'Garri premium',
  null, 'groceries', null, null, null, '999', null, null, null,
  'basic_grocery', 'true', null, '{}', 'true', now()::text, now()::text]),
  '1'::jsonb, 'PRODUCT_INSERT_SQL: a third vendor, paused below');
select is(pg_temp.c($sql$insert into catalogue.vendor_signals_cache
  (vendor_id, kind, status, status_at) values ($1, $2, $3, $4)
  on conflict (vendor_id) do update set kind = excluded.kind, status = excluded.status,
    status_at = excluded.status_at, updated_at = now()
  where catalogue.vendor_signals_cache.status_at < excluded.status_at
    or (catalogue.vendor_signals_cache.status_at = excluded.status_at
      and excluded.status <> 'approved')$sql$, :'sys', array[:'vp', 'product', 'paused', '2026-12-02T10:00:00Z']),
  '1'::jsonb, 'VENDOR_STATUS_SET_SQL: a later event moves the status forward');
select is(pg_temp.c($sql$insert into catalogue.vendor_signals_cache
  (vendor_id, kind, status, status_at) values ($1, $2, $3, $4)
  on conflict (vendor_id) do update set kind = excluded.kind, status = excluded.status,
    status_at = excluded.status_at, updated_at = now()
  where catalogue.vendor_signals_cache.status_at < excluded.status_at
    or (catalogue.vendor_signals_cache.status_at = excluded.status_at
      and excluded.status <> 'approved')$sql$, :'sys', array[:'vp', 'product', 'approved', '2026-12-01T12:00:00Z']),
  '0'::jsonb, 'VENDOR_STATUS_SET_SQL: an older event never moves it back');
select is(pg_temp.c($sql$insert into catalogue.vendor_signals_cache
  (vendor_id, kind, status, status_at) values ($1, $2, $3, $4)
  on conflict (vendor_id) do update set kind = excluded.kind, status = excluded.status,
    status_at = excluded.status_at, updated_at = now()
  where catalogue.vendor_signals_cache.status_at < excluded.status_at
    or (catalogue.vendor_signals_cache.status_at = excluded.status_at
      and excluded.status <> 'approved')$sql$, :'sys', array[:'vp', 'product', 'approved', '2026-12-02T10:00:00Z']),
  '0'::jsonb, 'VENDOR_STATUS_SET_SQL: at the same instant approved does not win');
select is(pg_temp.c($sql$insert into catalogue.vendor_signals_cache
  (vendor_id, kind, status, status_at) values ($1, $2, $3, $4)
  on conflict (vendor_id) do update set kind = excluded.kind, status = excluded.status,
    status_at = excluded.status_at, updated_at = now()
  where catalogue.vendor_signals_cache.status_at < excluded.status_at
    or (catalogue.vendor_signals_cache.status_at = excluded.status_at
      and excluded.status <> 'approved')$sql$, :'sys', array[:'vp', 'product', 'closed', '2026-12-02T10:00:00Z']),
  '1'::jsonb, 'VENDOR_STATUS_SET_SQL: at the same instant a status that is not approved wins');

select is(pg_temp.c($sql$insert into catalogue.products (id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text[], $18,
    $19, $20)$sql$, :'ven_a_staff', array['00000000-0000-7000-8000-0000000b0029', :'va', :'loc_a', 'x',
  null, 'groceries', null, null, null, '100', null, null, null,
  'basic_grocery', 'true', null, '{}', 'true', now()::text, now()::text]),
  '"42501"'::jsonb, 'PRODUCT_INSERT_SQL: vendor staff cannot list (owner or manager)');
select is(pg_temp.c($sql$insert into catalogue.products (id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text[], $18,
    $19, $20)$sql$, :'ven_a_paused', array['00000000-0000-7000-8000-0000000b0029', :'va', :'loc_a', 'x',
  null, 'groceries', null, null, null, '100', null, null, null,
  'basic_grocery', 'true', null, '{}', 'true', now()::text, now()::text]),
  '"42501"'::jsonb, 'PRODUCT_INSERT_SQL: nor a vendor that is not approved');
select is(pg_temp.c($sql$insert into catalogue.products (id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text[], $18,
    $19, $20)$sql$, :'ven_a', array['00000000-0000-7000-8000-0000000b0029', :'vb', :'loc_b', 'x',
  null, 'groceries', null, null, null, '100', null, null, null,
  'basic_grocery', 'true', null, '{}', 'true', now()::text, now()::text]),
  '"42501"'::jsonb, 'PRODUCT_INSERT_SQL: nor for another vendor (WITH CHECK)');
select is(pg_temp.c($sql$insert into catalogue.products (id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text[], $18,
    $19, $20)$sql$, :'ven_a', array['00000000-0000-7000-8000-0000000b0029', :'va', :'loc_a', 'x',
  null, 'groceries', null, null, null, '100', '100', null, null,
  'basic_grocery', 'true', null, '{}', 'true', now()::text, now()::text]),
  '"23514"'::jsonb, 'PRODUCT_INSERT_SQL: a sale price not below the price is refused');

select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products where id = any($1::uuid[])$sql$, :'anon', array[format('{%s,%s,%s,%s,%s}', :'a1', :'a2', :'a3', :'b1', :'p1')])),
  format('%s,%s,%s', :'a1', :'a2', :'b1'),
  'PRODUCTS_SQL: a customer sees active listings of approved vendors only');
select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products where id = any($1::uuid[])$sql$, :'ven_a', array[format('{%s,%s,%s,%s,%s}', :'a1', :'a2', :'a3', :'b1', :'p1')])),
  format('%s,%s,%s,%s', :'a1', :'a2', :'a3', :'b1'),
  'PRODUCTS_SQL: a vendor also sees its own inactive listing, not another''s');
select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products where id = any($1::uuid[])$sql$, :'ven_a_paused', array[format('{%s,%s,%s}', :'a1', :'a2', :'a3')])),
  format('%s,%s', :'a1', :'a2'),
  'PRODUCTS_SQL: a vendor whose context is not approved sees only what customers see');
select is(jsonb_array_length(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products where id = any($1::uuid[])$sql$, :'ops', array[format('{%s,%s}', :'a3', :'p1')])),
  2, 'PRODUCTS_SQL: ops staff see everything');
select is(jsonb_array_length(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products where id = any($1::uuid[])$sql$, :'finance', array[format('{%s,%s}', :'a3', :'p1')])),
  0, 'PRODUCTS_SQL: finance staff see only public listings');
select is(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products where id = $1$sql$, :'anon', array[:'a1']) -> 0 ->> 'name',
  'Garri (white)', 'PRODUCT_SQL: one listing');
select is(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products where id = $1$sql$, :'ven_b', array[:'a3']),
  '[]'::jsonb, 'PRODUCT_SQL: never another vendor''s inactive listing');
select is(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products where id = $1 for update$sql$, :'ven_a', array[:'a3']) -> 0 ->> 'id',
  :'a3', 'PRODUCT_LOCK_SQL: the vendor''s own, locked');
select is(pg_temp.c($sql$update catalogue.products set location_id = $2, name = $3,
  description = $4, category = $5, brand = $6, size_label = $7, unit = $8, price_cents = $9,
  sale_price_cents = $10, sale_starts_at = $11, sale_ends_at = $12, tax_category = $13,
  in_stock = $14, stock_qty = $15, image_keys = $16::text[], active = $17, updated_at = $18
  where id = $1$sql$, :'ven_a', array[:'a1', :'loc_a', 'Garri (white)',
  'Cassava flakes, fine grain', 'groceries', 'Ola', '1 kg', 'bag', '849', null, null, null,
  'basic_grocery', 'false', '0', '{}', 'true', now()::text]),
  '1'::jsonb, 'PRODUCT_SAVE_SQL: the vendor saves its own');
select is(pg_temp.c($sql$update catalogue.products set location_id = $2, name = $3,
  description = $4, category = $5, brand = $6, size_label = $7, unit = $8, price_cents = $9,
  sale_price_cents = $10, sale_starts_at = $11, sale_ends_at = $12, tax_category = $13,
  in_stock = $14, stock_qty = $15, image_keys = $16::text[], active = $17, updated_at = $18
  where id = $1$sql$, :'ven_b', array[:'a1', :'loc_a', 'Mine now',
  null, 'groceries', null, null, null, '1', null, null, null,
  'basic_grocery', 'true', null, '{}', 'true', now()::text]),
  '0'::jsonb, 'PRODUCT_SAVE_SQL: another vendor changes nothing');
select is(pg_temp.c($sql$update catalogue.products set location_id = $2, name = $3,
  description = $4, category = $5, brand = $6, size_label = $7, unit = $8, price_cents = $9,
  sale_price_cents = $10, sale_starts_at = $11, sale_ends_at = $12, tax_category = $13,
  in_stock = $14, stock_qty = $15, image_keys = $16::text[], active = $17, updated_at = $18
  where id = $1$sql$, :'ven_a', array[:'a1', :'loc_a', 'Garri (white)',
  'Cassava flakes, fine grain', 'groceries', 'Ola', '1 kg', 'bag', '899', null, null, null,
  'basic_grocery', 'true', '12', '{}', 'true', now()::text]),
  '1'::jsonb, 'PRODUCT_SAVE_SQL: back in stock');

select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products
  where vendor_id = $1
    and ($2::text[] is null or (active and in_stock and 'active' = any($2::text[]))
      or (not active and 'inactive' = any($2::text[]))
      or (active and not in_stock and 'out_of_stock' = any($2::text[])))
    and ($3::uuid is null or location_id = $3)
    and ($4::timestamptz is null or updated_at >= $4) and ($5::timestamptz is null or updated_at < $5)
    and ($6::timestamptz is null or (updated_at, id) < ($6, $7::uuid))
    and ($9::uuid[] is null or location_id = any($9::uuid[]))
  order by updated_at desc, id desc limit $8$sql$, :'ven_a', array[:'va', null, null, null, null, null, null, '50', null])),
  format('%s,%s,%s', :'a1', :'a2', :'a3'), 'PRODUCTS_LIST_SQL: all of the vendor''s listings');
select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products
  where vendor_id = $1
    and ($2::text[] is null or (active and in_stock and 'active' = any($2::text[]))
      or (not active and 'inactive' = any($2::text[]))
      or (active and not in_stock and 'out_of_stock' = any($2::text[])))
    and ($3::uuid is null or location_id = $3)
    and ($4::timestamptz is null or updated_at >= $4) and ($5::timestamptz is null or updated_at < $5)
    and ($6::timestamptz is null or (updated_at, id) < ($6, $7::uuid))
    and ($9::uuid[] is null or location_id = any($9::uuid[]))
  order by updated_at desc, id desc limit $8$sql$, :'ven_a', array[:'va', '{inactive}', null, null, null, null, null, '50', null])),
  :'a3', 'PRODUCTS_LIST_SQL: filtered by status');
select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products
  where vendor_id = $1
    and ($2::text[] is null or (active and in_stock and 'active' = any($2::text[]))
      or (not active and 'inactive' = any($2::text[]))
      or (active and not in_stock and 'out_of_stock' = any($2::text[])))
    and ($3::uuid is null or location_id = $3)
    and ($4::timestamptz is null or updated_at >= $4) and ($5::timestamptz is null or updated_at < $5)
    and ($6::timestamptz is null or (updated_at, id) < ($6, $7::uuid))
    and ($9::uuid[] is null or location_id = any($9::uuid[]))
  order by updated_at desc, id desc limit $8$sql$, :'ven_a', array[:'va', null, :'loc_b', null, null, null, null, '50', null])),
  '', 'PRODUCTS_LIST_SQL: filtered by location');
select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products
  where vendor_id = $1
    and ($2::text[] is null or (active and in_stock and 'active' = any($2::text[]))
      or (not active and 'inactive' = any($2::text[]))
      or (active and not in_stock and 'out_of_stock' = any($2::text[])))
    and ($3::uuid is null or location_id = $3)
    and ($4::timestamptz is null or updated_at >= $4) and ($5::timestamptz is null or updated_at < $5)
    and ($6::timestamptz is null or (updated_at, id) < ($6, $7::uuid))
    and ($9::uuid[] is null or location_id = any($9::uuid[]))
  order by updated_at desc, id desc limit $8$sql$, :'ven_a', array[:'va', null, null, null, null, now()::text, :'a2', '50', null])),
  format('%s,%s', :'a1', :'a3'), 'PRODUCTS_LIST_SQL: the page after a cursor (newest first, then id)');
select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products
  where vendor_id = $1
    and ($2::text[] is null or (active and in_stock and 'active' = any($2::text[]))
      or (not active and 'inactive' = any($2::text[]))
      or (active and not in_stock and 'out_of_stock' = any($2::text[])))
    and ($3::uuid is null or location_id = $3)
    and ($4::timestamptz is null or updated_at >= $4) and ($5::timestamptz is null or updated_at < $5)
    and ($6::timestamptz is null or (updated_at, id) < ($6, $7::uuid))
    and ($9::uuid[] is null or location_id = any($9::uuid[]))
  order by updated_at desc, id desc limit $8$sql$, :'ven_a', array[:'va', null, null, (now() - interval '30 minutes')::text, null, null, null, '50', null])),
  format('%s,%s', :'a1', :'a2'), 'PRODUCTS_LIST_SQL: changed from a time');
select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products
  where vendor_id = $1
    and ($2::text[] is null or (active and in_stock and 'active' = any($2::text[]))
      or (not active and 'inactive' = any($2::text[]))
      or (active and not in_stock and 'out_of_stock' = any($2::text[])))
    and ($3::uuid is null or location_id = $3)
    and ($4::timestamptz is null or updated_at >= $4) and ($5::timestamptz is null or updated_at < $5)
    and ($6::timestamptz is null or (updated_at, id) < ($6, $7::uuid))
    and ($9::uuid[] is null or location_id = any($9::uuid[]))
  order by updated_at desc, id desc limit $8$sql$, :'ven_b', array[:'va', null, null, null, null, null, null, '50', null])),
  format('%s,%s', :'a1', :'a2'), 'PRODUCTS_LIST_SQL: another vendor''s id shows only public rows');
select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products
  where vendor_id = $1
    and ($2::text[] is null or (active and in_stock and 'active' = any($2::text[]))
      or (not active and 'inactive' = any($2::text[]))
      or (active and not in_stock and 'out_of_stock' = any($2::text[])))
    and ($3::uuid is null or location_id = $3)
    and ($4::timestamptz is null or updated_at >= $4) and ($5::timestamptz is null or updated_at < $5)
    and ($6::timestamptz is null or (updated_at, id) < ($6, $7::uuid))
    and ($9::uuid[] is null or location_id = any($9::uuid[]))
  order by updated_at desc, id desc limit $8$sql$, :'ven_a', array[:'va', null, null, null, null, null, null, '50', format('{%s}', :'loc_b')])),
  '', 'PRODUCTS_LIST_SQL: only the actor''s locations (a1..a3 are at loc_a)');

select is(pg_temp.c($sql$insert into catalogue.services_offered (id, vendor_id, category, name, description, pricing_type, price_cents,
  hourly_rate_cents, min_hours, callout_fee_cents, emergency_callout_fee_cents,
  after_hours_multiplier_bps, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)$sql$, :'ven_t', array[:'t1', :'vt', 'plumbing', 'Emergency plumber',
  'Plombier d''urgence: fuites, tuyaux bouchés', 'hourly', null, '9500', '1', '4000', '8000', '15000',
  'true', now()::text, now()::text]),
  '1'::jsonb, 'SERVICE_INSERT_SQL: a trade lists a service');
select is(pg_temp.c($sql$insert into catalogue.services_offered (id, vendor_id, category, name, description, pricing_type, price_cents,
  hourly_rate_cents, min_hours, callout_fee_cents, emergency_callout_fee_cents,
  after_hours_multiplier_bps, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)$sql$, :'ven_t', array['00000000-0000-7000-8000-0000000b0039', :'vt', 'plumbing', 'x',
  null, 'fixed', null, null, null, '0', null, null, 'true', now()::text, now()::text]),
  '"23514"'::jsonb, 'SERVICE_INSERT_SQL: a fixed price needs its price');
select is(pg_temp.c($sql$insert into catalogue.services_offered (id, vendor_id, category, name, description, pricing_type, price_cents,
  hourly_rate_cents, min_hours, callout_fee_cents, emergency_callout_fee_cents,
  after_hours_multiplier_bps, active, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)$sql$, :'ven_a_staff', array['00000000-0000-7000-8000-0000000b0039', :'va', 'plumbing', 'x',
  null, 'quote', null, null, null, '0', null, null, 'true', now()::text, now()::text]),
  '"42501"'::jsonb, 'SERVICE_INSERT_SQL: vendor staff cannot list');
select is(pg_temp.c($sql$select id, vendor_id, category, name, description, pricing_type, price_cents,
  hourly_rate_cents, min_hours, callout_fee_cents, emergency_callout_fee_cents,
  after_hours_multiplier_bps, active, created_at, updated_at from catalogue.services_offered where id = $1$sql$, :'anon', array[:'t1']) -> 0 ->> 'pricing_type',
  'hourly', 'SERVICE_SQL: a customer reads an approved trade''s service');
select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, category, name, description, pricing_type, price_cents,
  hourly_rate_cents, min_hours, callout_fee_cents, emergency_callout_fee_cents,
  after_hours_multiplier_bps, active, created_at, updated_at from catalogue.services_offered where id = any($1::uuid[])$sql$, :'anon', array[format('{%s}', :'t1')])),
  :'t1', 'SERVICES_SQL: several at once');
select is(pg_temp.c($sql$select id, vendor_id, category, name, description, pricing_type, price_cents,
  hourly_rate_cents, min_hours, callout_fee_cents, emergency_callout_fee_cents,
  after_hours_multiplier_bps, active, created_at, updated_at from catalogue.services_offered where id = $1 for update$sql$, :'ven_t', array[:'t1']) -> 0 ->> 'id',
  :'t1', 'SERVICE_LOCK_SQL: its own, locked');
select is(pg_temp.c($sql$update catalogue.services_offered set category = $2, name = $3,
  description = $4, pricing_type = $5, price_cents = $6, hourly_rate_cents = $7, min_hours = $8,
  callout_fee_cents = $9, emergency_callout_fee_cents = $10, after_hours_multiplier_bps = $11,
  active = $12, updated_at = $13 where id = $1$sql$, :'ven_t', array[:'t1', 'plumbing', 'Emergency plumber',
  'Plombier d''urgence: fuites, tuyaux bouchés', 'hourly', null, '9900', '1', '4000', '8000', '15000',
  'true', now()::text]),
  '1'::jsonb, 'SERVICE_SAVE_SQL: the trade saves its own');
select is(pg_temp.c($sql$update catalogue.services_offered set category = $2, name = $3,
  description = $4, pricing_type = $5, price_cents = $6, hourly_rate_cents = $7, min_hours = $8,
  callout_fee_cents = $9, emergency_callout_fee_cents = $10, after_hours_multiplier_bps = $11,
  active = $12, updated_at = $13 where id = $1$sql$, :'ven_b', array[:'t1', 'plumbing', 'x', null, 'quote', null,
  null, null, '0', null, null, 'true', now()::text]),
  '0'::jsonb, 'SERVICE_SAVE_SQL: another vendor changes nothing');
select is(pg_temp.ids(pg_temp.c($sql$select id, vendor_id, category, name, description, pricing_type, price_cents,
  hourly_rate_cents, min_hours, callout_fee_cents, emergency_callout_fee_cents,
  after_hours_multiplier_bps, active, created_at, updated_at from catalogue.services_offered
  where vendor_id = $1
    and ($2::text[] is null or (active and 'active' = any($2::text[]))
      or (not active and 'inactive' = any($2::text[])))
    and ($3::timestamptz is null or updated_at >= $3) and ($4::timestamptz is null or updated_at < $4)
    and ($5::timestamptz is null or (updated_at, id) < ($5, $6::uuid))
  order by updated_at desc, id desc limit $7$sql$, :'ven_t', array[:'vt', '{active}', null, null, null, null, '50'])),
  :'t1', 'SERVICES_LIST_SQL: the trade''s services, by status');

-- Search: full text -----------------------------------------------------------------------------
select is(pg_temp.c($sql$select term, equivalents from catalogue.synonyms where term = any($1::text[])$sql$, :'anon', array['{garri,yam flour,rice}']),
  '[{"term": "garri", "equivalents": ["gari"]}, {"term": "yam flour", "equivalents": ["elubo"]}]'::jsonb,
  'SYNONYMS_SQL: the seeded synonyms, by term');
select is(pg_temp.order_of(pg_temp.c($sql$select l.id from catalogue.products l, (select websearch_to_tsquery('english', $2) || websearch_to_tsquery('french', $2)
    || websearch_to_tsquery('simple', $2) as q) w
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved')
    and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $3$sql$, :'anon', array[:'locs', 'garri', '50'])),
  format('%s,%s', :'a1', :'b1'),
  'PRODUCTS_TEXT_SQL: a name match ranks above a description match; inactive and paused stores left out');
select is(pg_temp.ids(pg_temp.c($sql$select l.id from catalogue.products l, (select websearch_to_tsquery('english', $2) || websearch_to_tsquery('french', $2)
    || websearch_to_tsquery('simple', $2) as q) w
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved')
    and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $3$sql$, :'anon', array[:'locs', 'garri or gari', '50'])),
  format('%s,%s', :'a1', :'b1'),
  'PRODUCTS_TEXT_SQL: a synonym expanded query finds both spellings');
select is(pg_temp.ids(pg_temp.c($sql$select l.id from catalogue.products l, (select websearch_to_tsquery('english', $2) || websearch_to_tsquery('french', $2)
    || websearch_to_tsquery('simple', $2) as q) w
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved')
    and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $3$sql$, :'anon', array[:'locs', 'parfumés', '50'])),
  :'a2', 'PRODUCTS_TEXT_SQL: French stemming (parfumés finds parfumé)');
select is(pg_temp.ids(pg_temp.c($sql$select l.id from catalogue.products l, (select websearch_to_tsquery('english', $2) || websearch_to_tsquery('french', $2)
    || websearch_to_tsquery('simple', $2) as q) w
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved')
    and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $3$sql$, :'anon', array[:'locs', 'flake', '50'])),
  :'a1', 'PRODUCTS_TEXT_SQL: English stemming (flake finds flakes)');
select is(pg_temp.ids(pg_temp.c($sql$select l.id from catalogue.products l, (select websearch_to_tsquery('english', $2) || websearch_to_tsquery('french', $2)
    || websearch_to_tsquery('simple', $2) as q) w
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved')
    and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $3$sql$, :'anon', array[:'locs', 'ola', '50'])),
  :'a1', 'PRODUCTS_TEXT_SQL: the brand is searched');
select is(pg_temp.ids(pg_temp.c($sql$select l.id from catalogue.products l, (select websearch_to_tsquery('english', $2) || websearch_to_tsquery('french', $2)
    || websearch_to_tsquery('simple', $2) as q) w
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved')
    and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $3$sql$, :'anon', array[format('{%s}', :'loc_b'), 'garri', '50'])),
  :'b1', 'PRODUCTS_TEXT_SQL: only the shortlisted locations');
select is(pg_temp.c($sql$select l.id from catalogue.products l, (select websearch_to_tsquery('english', $2) || websearch_to_tsquery('french', $2)
    || websearch_to_tsquery('simple', $2) as q) w
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved')
    and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $3$sql$, :'anon', array[:'locs', ''')); drop table catalogue.products; --', '50']),
  '[]'::jsonb, 'PRODUCTS_TEXT_SQL: the words are only a parameter of websearch_to_tsquery');
select is(pg_temp.ids(pg_temp.c($sql$select l.id from catalogue.services_offered l, (select websearch_to_tsquery('english', $3) || websearch_to_tsquery('french', $3)
    || websearch_to_tsquery('simple', $3) as q) w
  where l.vendor_id = any($1::uuid[]) and ($2::text is null or l.category = $2) and l.active
    and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved') and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $4$sql$, :'anon', array[format('{%s}', :'vt'), 'plumbing', 'plombiers', '50'])),
  :'t1', 'SERVICES_TEXT_SQL: French stemming, in the category');
select is(pg_temp.ids(pg_temp.c($sql$select l.id from catalogue.services_offered l, (select websearch_to_tsquery('english', $3) || websearch_to_tsquery('french', $3)
    || websearch_to_tsquery('simple', $3) as q) w
  where l.vendor_id = any($1::uuid[]) and ($2::text is null or l.category = $2) and l.active
    and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved') and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $4$sql$, :'anon', array[format('{%s}', :'vt'), 'electrical', 'plumber', '50'])),
  '', 'SERVICES_TEXT_SQL: another category finds nothing');
select is(pg_temp.ids(pg_temp.c($sql$select l.id from catalogue.services_offered l, (select websearch_to_tsquery('english', $3) || websearch_to_tsquery('french', $3)
    || websearch_to_tsquery('simple', $3) as q) w
  where l.vendor_id = any($1::uuid[]) and ($2::text is null or l.category = $2) and l.active
    and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved') and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $4$sql$, :'anon', array[format('{%s}', :'vt'), null, 'plumber', '50'])),
  :'t1', 'SERVICES_TEXT_SQL: any category');

-- Search: embeddings and their jobs ---------------------------------------------------------------
select is(pg_temp.c($sql$insert into catalogue.embedding_jobs (id, entity, entity_id,
  vendor_id, requested_at, next_at) values ($1, $2, $3, $4, $5, $5)$sql$, :'ven_a', array[:'j1', 'product', :'a1', :'va', (now() - interval '2 minutes')::text]),
  '1'::jsonb, 'JOB_INSERT_SQL: the vendor''s write queues its listing''s embedding');
select is(pg_temp.c($sql$insert into catalogue.embedding_jobs (id, entity, entity_id,
  vendor_id, requested_at, next_at) values ($1, $2, $3, $4, $5, $5)$sql$, :'ven_a', array[:'j2', 'product', :'a1', :'va', (now() - interval '1 minute')::text]),
  '1'::jsonb, 'JOB_INSERT_SQL: a second change of the same listing');
select is(pg_temp.c($sql$insert into catalogue.embedding_jobs (id, entity, entity_id,
  vendor_id, requested_at, next_at) values ($1, $2, $3, $4, $5, $5)$sql$, :'ven_a', array['00000000-0000-7000-8000-0000000b0069', 'product', :'b1', :'vb', now()::text]),
  '"42501"'::jsonb, 'JOB_INSERT_SQL: never for another vendor');
select is(pg_temp.c($sql$delete from catalogue.embedding_jobs j
  using catalogue.embedding_jobs n
  where n.entity = j.entity and n.entity_id = j.entity_id
    and (n.requested_at, n.id) > (j.requested_at, j.id)
  returning j.id$sql$, :'ven_a', array[]::text[]),
  '[]'::jsonb, 'JOBS_SUPERSEDED_SQL: a vendor drops nothing');
select is(pg_temp.c($sql$update catalogue.embedding_jobs j
  set attempts = j.attempts + 1,
    next_at = $1::timestamptz + interval '10 minutes' * power(4, j.attempts)
  from (select entity, entity_id from catalogue.embedding_jobs
    where next_at <= $1 and attempts < $2 group by entity, entity_id
    order by min(next_at), entity, entity_id limit $3) d
  where j.entity = d.entity and j.entity_id = d.entity_id and j.next_at <= $1 and j.attempts < $2
  returning j.entity, j.entity_id, j.requested_at, j.attempts$sql$, :'ven_a', array[now()::text, '5', '20']),
  '[]'::jsonb, 'JOBS_CLAIM_SQL: a vendor claims nothing');
-- On a database in use (--existing), other due jobs (staging's seeded listings, D-139) would fill
-- the claim's limit: move them out of the window; the rollback undoes it.
select ok(pg_temp.as_actor('svc_catalogue_app', :'sys', format(
  'update catalogue.embedding_jobs set next_at = now() + interval ''1 day'' where id not in (%L, %L)',
  :'j1', :'j2')) like 'ok:%', 'other due jobs are moved out of the claim window');
select is(jsonb_array_length(pg_temp.c($sql$select id from catalogue.embedding_jobs
  where next_at <= $1 and id not in ($2, $3)$sql$, :'sys', array[now()::text, :'j1', :'j2'])),
  0, 'only this test''s jobs are due before the system claims');
select is(jsonb_array_length(pg_temp.c($sql$update catalogue.embedding_jobs j
  set attempts = j.attempts + 1,
    next_at = $1::timestamptz + interval '10 minutes' * power(4, j.attempts)
  from (select entity, entity_id from catalogue.embedding_jobs
    where next_at <= $1 and attempts < $2 group by entity, entity_id
    order by min(next_at), entity, entity_id limit $3) d
  where j.entity = d.entity and j.entity_id = d.entity_id and j.next_at <= $1 and j.attempts < $2
  returning j.entity, j.entity_id, j.requested_at, j.attempts$sql$, :'sys', array[now()::text, '5', '20'])),
  2, 'JOBS_CLAIM_SQL: the system claims every due job of a listing at once');
select is(pg_temp.c($sql$update catalogue.embedding_jobs j
  set attempts = j.attempts + 1,
    next_at = $1::timestamptz + interval '10 minutes' * power(4, j.attempts)
  from (select entity, entity_id from catalogue.embedding_jobs
    where next_at <= $1 and attempts < $2 group by entity, entity_id
    order by min(next_at), entity, entity_id limit $3) d
  where j.entity = d.entity and j.entity_id = d.entity_id and j.next_at <= $1 and j.attempts < $2
  returning j.entity, j.entity_id, j.requested_at, j.attempts$sql$, :'sys', array[now()::text, '5', '20']),
  '[]'::jsonb, 'JOBS_CLAIM_SQL: a claimed job is not claimed again before its retry time');
select is(pg_temp.c($sql$select distinct attempts, next_at - now() as wait
  from catalogue.embedding_jobs where id in ($1, $2)$sql$, :'sys', array[:'j1', :'j2']),
  '[{"wait": "00:10:00", "attempts": 1}]'::jsonb, 'the first retry waits 10 minutes');
select is(jsonb_array_length(pg_temp.c($sql$update catalogue.embedding_jobs j
  set attempts = j.attempts + 1,
    next_at = $1::timestamptz + interval '10 minutes' * power(4, j.attempts)
  from (select entity, entity_id from catalogue.embedding_jobs
    where next_at <= $1 and attempts < $2 group by entity, entity_id
    order by min(next_at), entity, entity_id limit $3) d
  where j.entity = d.entity and j.entity_id = d.entity_id and j.next_at <= $1 and j.attempts < $2
  returning j.entity, j.entity_id, j.requested_at, j.attempts$sql$, :'sys',
  array[(now() + interval '11 minutes')::text, '5', '20'])),
  2, 'JOBS_CLAIM_SQL: it is claimed again after it');
select is(pg_temp.c($sql$select distinct attempts, next_at - now() as wait
  from catalogue.embedding_jobs where id in ($1, $2)$sql$, :'sys', array[:'j1', :'j2']),
  '[{"wait": "00:51:00", "attempts": 2}]'::jsonb, 'the second waits 40 minutes');
select is(pg_temp.c($sql$update catalogue.embedding_jobs j
  set attempts = j.attempts + 1,
    next_at = $1::timestamptz + interval '10 minutes' * power(4, j.attempts)
  from (select entity, entity_id from catalogue.embedding_jobs
    where next_at <= $1 and attempts < $2 group by entity, entity_id
    order by min(next_at), entity, entity_id limit $3) d
  where j.entity = d.entity and j.entity_id = d.entity_id and j.next_at <= $1 and j.attempts < $2
  returning j.entity, j.entity_id, j.requested_at, j.attempts$sql$, :'sys',
  array[(now() + interval '20 hours')::text, '2', '20']),
  '[]'::jsonb, 'JOBS_CLAIM_SQL: a job out of tries is never claimed again');
select is(pg_temp.c($sql$select concat_ws('. ', name, brand, size_label, category,
  description) as text from catalogue.products where id = $1 and active$sql$, :'sys', array[:'a1']) -> 0 ->> 'text',
  'Garri (white). Ola. 1 kg. groceries. Cassava flakes, fine grain', 'EMBED_PRODUCT_TEXT_SQL: the words embedded');
select is(pg_temp.c($sql$select concat_ws('. ', name, brand, size_label, category,
  description) as text from catalogue.products where id = $1 and active$sql$, :'sys', array[:'a3']),
  '[]'::jsonb, 'EMBED_PRODUCT_TEXT_SQL: nothing for an inactive listing');
select is(pg_temp.c($sql$select concat_ws('. ', name, category, description) as text
  from catalogue.services_offered where id = $1 and active$sql$, :'sys', array[:'t1']) -> 0 ->> 'text',
  'Emergency plumber. plumbing. Plombier d''urgence: fuites, tuyaux bouchés', 'EMBED_SERVICE_TEXT_SQL: a service''s words');
select is(pg_temp.c($sql$insert into catalogue.embeddings (entity, entity_id, model,
  embedding) values ($1, $2, $3, $4::extensions.vector)
  on conflict (entity, entity_id) do update set model = excluded.model,
    embedding = excluded.embedding, embedded_at = now()$sql$, :'ven_a', array['product', :'a1', 'm1', '[1,0,0]']),
  '"42501"'::jsonb, 'EMBEDDING_PUT_SQL: a vendor cannot write an embedding');
select is(pg_temp.c($sql$insert into catalogue.embeddings (entity, entity_id, model,
  embedding) values ($1, $2, $3, $4::extensions.vector)
  on conflict (entity, entity_id) do update set model = excluded.model,
    embedding = excluded.embedding, embedded_at = now()$sql$, :'sys', array['product', :'a1', 'm1', '[1,0,0]'])
  || pg_temp.c($sql$insert into catalogue.embeddings (entity, entity_id, model,
  embedding) values ($1, $2, $3, $4::extensions.vector)
  on conflict (entity, entity_id) do update set model = excluded.model,
    embedding = excluded.embedding, embedded_at = now()$sql$, :'sys', array['product', :'a2', 'm1', '[0.9,0.1,0]'])
  || pg_temp.c($sql$insert into catalogue.embeddings (entity, entity_id, model,
  embedding) values ($1, $2, $3, $4::extensions.vector)
  on conflict (entity, entity_id) do update set model = excluded.model,
    embedding = excluded.embedding, embedded_at = now()$sql$, :'sys', array['product', :'b1', 'm1', '[0,1,0]'])
  || pg_temp.c($sql$insert into catalogue.embeddings (entity, entity_id, model,
  embedding) values ($1, $2, $3, $4::extensions.vector)
  on conflict (entity, entity_id) do update set model = excluded.model,
    embedding = excluded.embedding, embedded_at = now()$sql$, :'sys', array['product', :'p1', 'm1', '[1,0,0]'])
  || pg_temp.c($sql$insert into catalogue.embeddings (entity, entity_id, model,
  embedding) values ($1, $2, $3, $4::extensions.vector)
  on conflict (entity, entity_id) do update set model = excluded.model,
    embedding = excluded.embedding, embedded_at = now()$sql$, :'sys', array['service', :'t1', 'm1', '[0,0,1]']),
  '[1, 1, 1, 1, 1]'::jsonb, 'EMBEDDING_PUT_SQL: the system writes them');
select is(pg_temp.c($sql$insert into catalogue.embeddings (entity, entity_id, model,
  embedding) values ($1, $2, $3, $4::extensions.vector)
  on conflict (entity, entity_id) do update set model = excluded.model,
    embedding = excluded.embedding, embedded_at = now()$sql$, :'sys', array['product', :'a2', 'm1', '[0.8,0.2,0]']),
  '1'::jsonb, 'EMBEDDING_PUT_SQL: and replaces one');
select is(pg_temp.c($sql$delete from catalogue.embedding_jobs
  where entity = $1 and entity_id = $2 and requested_at <= $3$sql$, :'sys', array['product', :'a1', (now() - interval '1 minute')::text]),
  '2'::jsonb, 'JOBS_FINISH_SQL: the jobs up to the one made are done');
select ok(pg_temp.as_actor('svc_catalogue_app', :'ven_a', format(
  'insert into catalogue.embedding_jobs (id, entity, entity_id, vendor_id, requested_at, next_at)
    values (%1$L, ''product'', %4$L, %6$L, now() - interval ''2 minutes'', now()),
      (%2$L, ''product'', %4$L, %6$L, now() - interval ''1 minute'', now()),
      (%3$L, ''product'', %5$L, %6$L, now() - interval ''3 minutes'', now())',
  :'j1', :'j2', :'j3', :'a1', :'a2', :'va')) = 'ok:3', 'two jobs of one listing, one of another');
-- On a database in use (--existing) other listings' older jobs go too: only this test's are checked.
select ok(pg_temp.c($sql$delete from catalogue.embedding_jobs j
  using catalogue.embedding_jobs n
  where n.entity = j.entity and n.entity_id = j.entity_id
    and (n.requested_at, n.id) > (j.requested_at, j.id)
  returning j.id$sql$, :'sys', array[]::text[])
  @> jsonb_build_array(jsonb_build_object('id', :'j1')),
  'JOBS_SUPERSEDED_SQL: the older job of a listing goes');
select is(pg_temp.c($sql$select id from catalogue.embedding_jobs where id in ($1, $2, $3)
  order by id$sql$, :'sys', array[:'j1', :'j2', :'j3']),
  jsonb_build_array(jsonb_build_object('id', :'j2'), jsonb_build_object('id', :'j3')),
  'JOBS_SUPERSEDED_SQL: its newest stays, and so does another listing''s, however old');
select is(pg_temp.order_of(pg_temp.c($sql$select l.id from catalogue.products l
  join catalogue.embeddings e on e.entity = 'product' and e.entity_id = l.id
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved')
    and e.model = $2
    and extensions.vector_dims(e.embedding) = extensions.vector_dims($3::extensions.vector)
  order by e.embedding operator(extensions.<=>) $3::extensions.vector, l.id limit $4$sql$, :'anon', array[:'locs', 'm1', '[1,0,0]', '50'])),
  format('%s,%s,%s', :'a1', :'a2', :'b1'),
  'PRODUCTS_VECTOR_SQL: nearest first; a paused store''s listing left out');
select is(pg_temp.c($sql$select l.id from catalogue.products l
  join catalogue.embeddings e on e.entity = 'product' and e.entity_id = l.id
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved')
    and e.model = $2
    and extensions.vector_dims(e.embedding) = extensions.vector_dims($3::extensions.vector)
  order by e.embedding operator(extensions.<=>) $3::extensions.vector, l.id limit $4$sql$, :'anon', array[:'locs', 'm2', '[1,0,0]', '50']),
  '[]'::jsonb, 'PRODUCTS_VECTOR_SQL: never compared with another model''s vectors');
select is(pg_temp.c($sql$select l.id from catalogue.products l
  join catalogue.embeddings e on e.entity = 'product' and e.entity_id = l.id
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved')
    and e.model = $2
    and extensions.vector_dims(e.embedding) = extensions.vector_dims($3::extensions.vector)
  order by e.embedding operator(extensions.<=>) $3::extensions.vector, l.id limit $4$sql$, :'anon', array[:'locs', 'm1', '[1,0]', '50']),
  '[]'::jsonb, 'PRODUCTS_VECTOR_SQL: nor with vectors of another size');
select is(pg_temp.ids(pg_temp.c($sql$select l.id from catalogue.services_offered l
  join catalogue.embeddings e on e.entity = 'service' and e.entity_id = l.id
  where l.vendor_id = any($1::uuid[]) and ($2::text is null or l.category = $2) and l.active
    and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved') and e.model = $3
    and extensions.vector_dims(e.embedding) = extensions.vector_dims($4::extensions.vector)
  order by e.embedding operator(extensions.<=>) $4::extensions.vector, l.id limit $5$sql$, :'anon', array[format('{%s}', :'vt'), 'plumbing', 'm1', '[0,0,1]', '50'])),
  :'t1', 'SERVICES_VECTOR_SQL: a service by meaning');
select is(pg_temp.c($sql$select l.id from catalogue.services_offered l
  join catalogue.embeddings e on e.entity = 'service' and e.entity_id = l.id
  where l.vendor_id = any($1::uuid[]) and ($2::text is null or l.category = $2) and l.active
    and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved') and e.model = $3
    and extensions.vector_dims(e.embedding) = extensions.vector_dims($4::extensions.vector)
  order by e.embedding operator(extensions.<=>) $4::extensions.vector, l.id limit $5$sql$, :'anon', array[format('{%s}', :'vt'), 'cleaning', 'm1', '[0,0,1]', '50']),
  '[]'::jsonb, 'SERVICES_VECTOR_SQL: in the category asked');

-- Ranking weights -------------------------------------------------------------------------------
select is(pg_temp.as_actor('svc_catalogue_app', :'sys',
  'insert into catalogue.ranking_weights (category, version, weights, updated_by) values
     (''zz_probe'', 1, ''{"distance": 1}'', ''pgtap''), (''zz_probe'', 2, ''{"distance": 2}'', ''pgtap'')'),
  'ok:2', 'ranking_weights: the system writes a new version');
select is(pg_temp.c($sql$select version, weights, emergency_weights from catalogue.ranking_weights
  where category = $1 order by version desc limit 1$sql$, :'anon', array['zz_probe']) -> 0 ->> 'version',
  '2', 'WEIGHTS_SQL: the latest version of a category');
select is(pg_temp.as_actor('svc_catalogue_app', :'ven_a',
  'insert into catalogue.ranking_weights (category, version, weights) values (''zz_probe'', 3, ''{}'')'),
  '42501', 'ranking_weights: only the system writes them');

-- Quotes ------------------------------------------------------------------------------------------
select is(pg_temp.c($sql$insert into catalogue.quote_requests (id, user_id, vendor_id,
  service_id, description, photo_keys, status, created_at)
  values ($1, $2, $3, $4, $5, $6::text[], $7, $8)$sql$, :'as_a', array[:'q1', :'user_a', :'vt', :'t1',
  'Leak under the kitchen sink', '{media/one.jpg}', 'requested', now()::text]),
  '1'::jsonb, 'QUOTE_INSERT_SQL: a customer asks a trade for a quote');
select is(pg_temp.c($sql$insert into catalogue.quote_requests (id, user_id, vendor_id,
  service_id, description, photo_keys, status, created_at)
  values ($1, $2, $3, $4, $5, $6::text[], $7, $8)$sql$, :'as_a', array['00000000-0000-7000-8000-0000000b0059', :'user_b', :'vt', null,
  'x', '{}', 'requested', now()::text]),
  '"42501"'::jsonb, 'QUOTE_INSERT_SQL: never in another user''s name');
select is(pg_temp.c($sql$insert into catalogue.quote_requests (id, user_id, vendor_id,
  service_id, description, photo_keys, status, created_at)
  values ($1, $2, $3, $4, $5, $6::text[], $7, $8)$sql$, :'ven_t', array['00000000-0000-7000-8000-0000000b0059', :'user_a', :'vt', null,
  'x', '{}', 'requested', now()::text]),
  '"42501"'::jsonb, 'QUOTE_INSERT_SQL: nor by a vendor');
select is(pg_temp.c($sql$insert into catalogue.quote_requests (id, user_id, vendor_id,
  service_id, description, photo_keys, status, created_at)
  values ($1, $2, $3, $4, $5, $6::text[], $7, $8)$sql$, :'as_b', array[:'q2', :'user_b', :'vt', null,
  'Old request', '{media/two.jpg}', 'requested', (now() - interval '400 days')::text]),
  '1'::jsonb, 'QUOTE_INSERT_SQL: a second customer''s, over a year old');
select is(pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests where id = $1$sql$, :'as_a', array[:'q1']) -> 0 ->> 'description',
  'Leak under the kitchen sink', 'QUOTE_SQL: the customer reads their own');
select is(pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests where id = $1$sql$, :'as_b', array[:'q1']),
  '[]'::jsonb, 'QUOTE_SQL: never another customer''s');
select is(pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests where id = $1$sql$, :'ven_t', array[:'q1']) -> 0 ->> 'id',
  :'q1', 'QUOTE_SQL: the vendor asked reads it');
select is(pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests where id = $1$sql$, :'ven_b', array[:'q1']),
  '[]'::jsonb, 'QUOTE_SQL: never another vendor');
select is(pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests where id = $1$sql$, :'ven_t_paused', array[:'q1']),
  '[]'::jsonb, 'QUOTE_SQL: nor the vendor while not approved');
select is(pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests where id = $1$sql$, :'ops', array[:'q1']),
  '[]'::jsonb, 'QUOTE_SQL: nor staff (no staff method reads quotes)');
select is(pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests where id = $1 for update$sql$, :'ven_t', array[:'q1']) -> 0 ->> 'id',
  :'q1', 'QUOTE_LOCK_SQL: locked by the vendor quoting');
select is(pg_temp.c($sql$update catalogue.quote_requests set status = $2, amount_cents = $3,
  valid_until = $4, vendor_note = $5, quoted_at = $6, decided_at = $7 where id = $1$sql$, :'ven_t', array[:'q1', 'quoted', '15000', null,
  'Can come Tuesday', now()::text, null]),
  '"23514"'::jsonb, 'QUOTE_SAVE_SQL: a quote carries its amount, validity and time together');
select is(pg_temp.c($sql$update catalogue.quote_requests set status = $2, amount_cents = $3,
  valid_until = $4, vendor_note = $5, quoted_at = $6, decided_at = $7 where id = $1$sql$, :'ven_t', array[:'q1', 'quoted', '15000',
  (now() - interval '1 minute')::text, 'Can come Tuesday', now()::text, null]),
  '1'::jsonb, 'QUOTE_SAVE_SQL: the vendor quotes');
select is(pg_temp.c($sql$update catalogue.quote_requests set status = $2, amount_cents = $3,
  valid_until = $4, vendor_note = $5, quoted_at = $6, decided_at = $7 where id = $1$sql$, :'ven_b', array[:'q1', 'quoted', '1', now()::text, null, now()::text, null]),
  '0'::jsonb, 'QUOTE_SAVE_SQL: another vendor changes nothing');
select is(pg_temp.ids(pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests
  where status = 'quoted' and valid_until < $1 order by valid_until limit $2 for update skip locked$sql$, :'sys', array[now()::text, '100'])) ~ :'q1',
  true, 'QUOTES_EXPIRED_SQL: a quote past its validity is due to expire');
select is(pg_temp.ids(pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests
  where status = 'quoted' and valid_until < $1 order by valid_until limit $2 for update skip locked$sql$, :'sys', array[(now() - interval '1 hour')::text, '100'])) ~ :'q1',
  false, 'QUOTES_EXPIRED_SQL: not before');
select is(pg_temp.as_actor('svc_catalogue_app', :'sys', format('delete from catalogue.quote_requests where id = %L', :'q1')),
  '42501', 'quote_requests: never deleted, even by the system');
select is(pg_temp.as_actor('svc_catalogue_app', :'as_a', format('insert into catalogue.quote_requests
  (id, user_id, vendor_id, description, status, amount_cents, valid_until, vendor_note, quoted_at, decided_at)
  values (%L, %L, %L, ''Fix a tap'', ''accepted'', 9000, ''2026-12-05T10:00:00Z'', ''Ask for Ada'',
    ''2026-12-03T10:00:00Z'', ''2026-12-04T10:00:00Z'')', :'q3', :'user_a', :'vt')),
  'ok:1', 'a quote the same customer accepted');
select is(pg_temp.ids(pg_temp.c($sql$update catalogue.quote_requests
  set description = null, photo_keys = '{}', vendor_note = null, erased_at = $2,
    status = case when status in ('requested', 'quoted') then 'expired' else status end,
    decided_at = case when status in ('requested', 'quoted') then $2 else decided_at end
  where user_id = $1 and erased_at is null returning id$sql$, :'sys', array[:'user_a', now()::text])),
  :'q1' || ',' || :'q3', 'QUOTES_ERASE_USER_SQL: a closed account''s quotes erased, all of them');
select pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests where id = $1$sql$, :'sys', array[:'q1']) -> 0 as q1_left,
  pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests where id = $1$sql$, :'sys', array[:'q3']) -> 0 as q3_left \gset
select ok(:'q1_left'::jsonb @> '{"description": null, "photo_keys": [], "vendor_note": null}'
    and :'q3_left'::jsonb @> '{"description": null, "photo_keys": [], "vendor_note": null}',
  'QUOTES_ERASE_USER_SQL: the words, the photo keys and the vendor''s note are gone');
select ok(:'q1_left'::jsonb @> '{"amount_cents": 15000}' and :'q1_left'::jsonb ->> 'valid_until' is not null
    and :'q1_left'::jsonb ->> 'quoted_at' is not null,
  'QUOTES_ERASE_USER_SQL: the amount and the dates stay');
select ok(:'q1_left'::jsonb ->> 'status' = 'expired'
    and :'q1_left'::jsonb ->> 'decided_at' = :'q1_left'::jsonb ->> 'erased_at',
  'QUOTES_ERASE_USER_SQL: a quote still open ends as it is erased');
select ok(:'q3_left'::jsonb ->> 'status' = 'accepted'
    and (:'q3_left'::jsonb ->> 'decided_at')::timestamptz = '2026-12-04T10:00:00Z',
  'QUOTES_ERASE_USER_SQL: one already decided keeps its status and when');
select is(pg_temp.ids(pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests
  where status = 'quoted' and valid_until < $1 order by valid_until limit $2 for update skip locked$sql$, :'sys', array[(now() + interval '1 year')::text, '100'])) ~ :'q1',
  false, 'QUOTES_EXPIRED_SQL: an erased quote never comes due, so no quote.expired names its user');
select is(pg_temp.c($sql$update catalogue.quote_requests
  set description = null, photo_keys = '{}', vendor_note = null, erased_at = $2,
    status = case when status in ('requested', 'quoted') then 'expired' else status end,
    decided_at = case when status in ('requested', 'quoted') then $2 else decided_at end
  where user_id = $1 and erased_at is null returning id$sql$, :'sys', array[:'user_a', now()::text]),
  '[]'::jsonb, 'QUOTES_ERASE_USER_SQL: erasing twice changes nothing');
select is(pg_temp.ids(pg_temp.c($sql$update catalogue.quote_requests
  set description = null, photo_keys = '{}', vendor_note = null, erased_at = $2,
    status = case when status in ('requested', 'quoted') then 'expired' else status end,
    decided_at = case when status in ('requested', 'quoted') then $2 else decided_at end
  where created_at < $1 and erased_at is null returning id$sql$, :'sys', array[(now() - interval '365 days')::text, now()::text])),
  :'q2', 'QUOTES_ERASE_OLD_SQL: requests over 12 months old erased, newer ones kept');
select ok(pg_temp.c($sql$select id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at from catalogue.quote_requests where id = $1$sql$, :'sys', array[:'q2']) -> 0
    @> '{"description": null, "photo_keys": [], "vendor_note": null, "status": "expired", "amount_cents": null}',
  'QUOTES_ERASE_OLD_SQL: a request nobody quoted ends too');

-- Keyed answers ---------------------------------------------------------------------------------
select is(jsonb_array_length(pg_temp.c($sql$select pg_advisory_xact_lock(hashtextextended($1, 0))$sql$, :'as_a', array['acceptQuote:probe-key-1'])),
  1, 'KEY_LOCK_SQL: a transaction lock on the key');
select is(pg_temp.c($sql$insert into catalogue.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'as_a', array['acceptQuote', 'probe-key-1', :'user_a', null, repeat('a', 64), '{"ok": true}']),
  '[{"method": "acceptQuote"}]'::jsonb, 'KEYED_INSERT_SQL: the customer''s answer kept');
select is(pg_temp.c($sql$insert into catalogue.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'as_a', array['acceptQuote', 'probe-key-1', :'user_a', null, repeat('b', 64), '{}']),
  '[]'::jsonb, 'KEYED_INSERT_SQL: a key already taken inserts nothing');
select is(pg_temp.c($sql$insert into catalogue.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'as_a', array['acceptQuote', 'probe-key-2', :'user_b', null, repeat('a', 64), '{}']),
  '"42501"'::jsonb, 'KEYED_INSERT_SQL: never in another user''s name');
select is(pg_temp.c($sql$insert into catalogue.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'ven_t', array['submitQuote', 'probe-key-3', null, :'vt', repeat('a', 64), '{}']),
  '[{"method": "submitQuote"}]'::jsonb, 'KEYED_INSERT_SQL: a vendor''s');
select is(pg_temp.c($sql$insert into catalogue.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'ven_t', array['submitQuote', 'probe-key-4', :'user_a', :'vt', repeat('a', 64), '{}']),
  '"42501"'::jsonb, 'KEYED_INSERT_SQL: a vendor''s answer names no user');
select is(pg_temp.c($sql$select request_hash, response from catalogue.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'as_a', array['acceptQuote', 'probe-key-1']) -> 0 ->> 'request_hash',
  repeat('a', 64), 'KEYED_SQL: the customer reads their own');
select is(pg_temp.c($sql$select request_hash, response from catalogue.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'as_b', array['acceptQuote', 'probe-key-1']),
  '[]'::jsonb, 'KEYED_SQL: never another''s');
select is(pg_temp.c($sql$select request_hash, response from catalogue.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'ven_b', array['submitQuote', 'probe-key-3']),
  '[]'::jsonb, 'KEYED_SQL: nor another vendor''s');
select is(pg_temp.c($sql$insert into catalogue.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'sys', array['jobExpireQuote', 'probe-key-5', null, null, repeat('a', 64), '{}']),
  '[{"method": "jobExpireQuote"}]'::jsonb, 'KEYED_INSERT_SQL: a failed try of the minute job, for nobody (D-252)');
select is(pg_temp.c($sql$select idempotency_key from catalogue.idempotency
  where method = $1 and idempotency_key = any($2::text[])$sql$, :'sys', array['jobExpireQuote', '{probe-key-1,probe-key-5,probe-key-6}']),
  '[{"idempotency_key": "probe-key-5"}]'::jsonb, 'KEYED_AMONG_SQL: the keys taken, of this method alone (D-252)');
select is(pg_temp.c($sql$select idempotency_key from catalogue.idempotency
  where method = $1 and idempotency_key = any($2::text[])$sql$, :'as_a', array['jobExpireQuote', '{probe-key-5}']),
  '[]'::jsonb, 'KEYED_AMONG_SQL: a customer sees none of the system''s');
select is(pg_temp.c($sql$select idempotency_key from catalogue.idempotency
  where method = $1 and idempotency_key = any($2::text[])$sql$, :'ven_t', array['jobExpireQuote', '{probe-key-5}']),
  '[]'::jsonb, 'KEYED_AMONG_SQL: nor does a vendor');
select is(pg_temp.c($sql$select count(*)::int as made from catalogue.idempotency
  where method = $1 and vendor_id = $2 and created_at > $3$sql$, :'ven_t', array['submitQuote', :'vt', (now() - interval '1 day')::text]) -> 0 -> 'made',
  '1'::jsonb, 'KEYED_COUNT_SQL: a vendor''s answers of the last day (D-209)');
select is(pg_temp.c($sql$select count(*)::int as made from catalogue.idempotency
  where method = $1 and vendor_id = $2 and created_at > $3$sql$, :'ven_t', array['submitQuote', :'vt', (now() + interval '1 second')::text]) -> 0 -> 'made',
  '0'::jsonb, 'KEYED_COUNT_SQL: none from before the time given');
select is(pg_temp.c($sql$select count(*)::int as made from catalogue.idempotency
  where method = $1 and vendor_id = $2 and created_at > $3$sql$, :'ven_b', array['submitQuote', :'vt', (now() - interval '1 day')::text]) -> 0 -> 'made',
  '0'::jsonb, 'KEYED_COUNT_SQL: another vendor''s are not seen');
select is(pg_temp.c($sql$delete from catalogue.idempotency where user_id = $1 returning method$sql$, :'as_a', array[:'user_a']),
  '[]'::jsonb, 'KEYED_ERASE_USER_SQL: only the system deletes');
select is(pg_temp.c($sql$delete from catalogue.idempotency where user_id = $1 returning method$sql$, :'sys', array[:'user_a']),
  '[{"method": "acceptQuote"}]'::jsonb, 'KEYED_ERASE_USER_SQL: a closed account''s answers deleted');
select ok(pg_temp.c($sql$delete from catalogue.idempotency where created_at < $1 returning method$sql$, :'sys', array[(now() + interval '1 second')::text]) @> '[{"method": "submitQuote"}]'::jsonb,
  'KEYED_PRUNE_SQL: answers older than the cut-off deleted');

-- Consumed events ---------------------------------------------------------------------------------
select is(pg_temp.as_actor('svc_catalogue_app', :'sys', format(
  'insert into catalogue.processed_events (event_id, processed_at) values (%L, now() - interval ''40 days'')', :'ev1')),
  'ok:1', 'processed_events: the consumer (system) records an event');
select ok(pg_temp.c($sql$delete from catalogue.processed_events where processed_at < $1 returning event_id$sql$, :'sys', array[(now() - interval '30 days')::text]) @> jsonb_build_array(jsonb_build_object('event_id', :'ev1')),
  'EVENTS_PRUNE_SQL: processed events past the dedupe window deleted');
select is(pg_temp.c($sql$delete from catalogue.processed_events where processed_at < $1 returning event_id$sql$, :'as_a', array[(now() + interval '1 day')::text]),
  '[]'::jsonb, 'EVENTS_PRUNE_SQL: only by the system');

select * from finish();
rollback;
