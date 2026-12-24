-- catalogue-quotes-service: the menu import's drafts and the record of words a store said are a
-- mistake (0054, D-221). Shape, RLS, who can reach the tables, the rules the service relies on, and
-- the import's statements of services/catalogue-quotes-service/src/db.ts run verbatim as
-- svc_catalogue_app (test/db.test.ts keeps the texts equal): the drafts are the approved store's
-- owner's and managers' alone, the system only deletes an import past its 30 days, an item that went
-- live never changes again, and a record is never changed or removed. That an item goes live once and
-- only once, on real connections at the same moment:
-- services/catalogue-quotes-service/test/integration/menu-import.test.ts. Every row is rolled back.
\ir helpers.psql
select plan(73);

\set va 00000000-0000-7000-8000-0000000d4001
\set vb 00000000-0000-7000-8000-0000000d4002
\set loc_1 00000000-0000-7000-8000-0000000d4011
\set loc_2 00000000-0000-7000-8000-0000000d4012
\set p1 00000000-0000-7000-8000-0000000d4021
\set p2 00000000-0000-7000-8000-0000000d4022
\set p3 00000000-0000-7000-8000-0000000d4023
\set im1 00000000-0000-7000-8000-0000000d4031
\set im2 00000000-0000-7000-8000-0000000d4032
\set im3 00000000-0000-7000-8000-0000000d4033
\set old1 00000000-0000-7000-8000-0000000d4034
\set old2 00000000-0000-7000-8000-0000000d4035
\set imb 00000000-0000-7000-8000-0000000d4036
\set it1 00000000-0000-7000-8000-0000000d4041
\set it2 00000000-0000-7000-8000-0000000d4042
\set it3 00000000-0000-7000-8000-0000000d4043
\set it4 00000000-0000-7000-8000-0000000d4044
\set it5 00000000-0000-7000-8000-0000000d4045
\set it6 00000000-0000-7000-8000-0000000d4046
\set m1 00000000-0000-7000-8000-0000000d4051
\set staff 00000000-0000-7000-8000-0000000d4061
\set hash 0000000000000000000000000000000000000000000000000000000000000054
\set sys '{"actor_kind": "system"}'
\set user '{"actor_kind": "user", "user_id": "00000000-0000-7000-8000-0000000d4071"}'
\set ops '{"actor_kind": "staff", "staff_role": "ops"}'
\set admin '{"actor_kind": "staff", "staff_role": "owner"}'
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "manager", "vendor_status": "approved"}', :'va') as ven_a \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "staff", "vendor_status": "approved"}', :'va') as ven_a_staff \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "paused"}', :'va') as ven_a_paused \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s", "vendor_role": "owner", "vendor_status": "approved"}', :'vb') as ven_b \gset

-- Runs `p_sql` as svc_catalogue_app with the context `p_ctx`, its $n replaced by the n-th of
-- `p_args` as a quoted literal: the rows as JSON for a select or RETURNING, otherwise the number of
-- rows changed, or the SQLSTATE as a JSON string (as 27_catalogue.sql).
create function pg_temp.q54(p_sql text, p_ctx jsonb, p_args text[] default '{}') returns jsonb
language plpgsql as $$
declare
  s text := p_sql;
  i int;
  n bigint;
  out jsonb;
  k text;
begin
  for i in reverse coalesce(array_length(p_args, 1), 0)..1 loop
    -- A backslash in the value is a backslash (regexp_replace would read it as its own).
    s := regexp_replace(s, '\$' || i || '(?![0-9])',
      replace(coalesce(quote_literal(p_args[i]), 'NULL'), '\', '\\'), 'g');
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
-- The ids (or another field) in a result, in its order.
create function pg_temp.of54(p jsonb, field text default 'id') returns text language sql as $$
  select coalesce(string_agg(x.v ->> field, ',' order by x.n), '')
  from jsonb_array_elements(case jsonb_typeof(p) when 'array' then p else '[]' end)
    with ordinality x(v, n) $$;
-- The same statement as each of those who may not: every answer, once.
create function pg_temp.others54(p_sql text, p_args text[], variadic p_ctx jsonb[]) returns text
language sql as $$
  select string_agg(distinct pg_temp.q54(p_sql, c, p_args)::text, ' ') from unnest(p_ctx) c $$;
-- One draft item as src/db.ts sends it, with `p` over it.
create function pg_temp.item54(p jsonb) returns text language sql as $$
  select jsonb_build_array(jsonb_build_object('kind', 'product', 'fields', jsonb_build_object('name',
    'Yam', 'priceCents', 450), 'state', 'ready', 'flags', '[]'::jsonb, 'restricted_words',
    '[]'::jsonb, 'confirmed', '[]'::jsonb, 'is_new', false) || p)::text $$;

-- Shape, policies and rights ---------------------------------------------------------------------
select is(
  (select count(*)::int from pg_class where oid in ('catalogue.imports'::regclass,
     'catalogue.import_items'::regclass, 'catalogue.mistaken_words'::regclass)
   and pg_get_userbyid(relowner) = 'svc_catalogue_owner' and relrowsecurity and relforcerowsecurity),
  3, 'the three tables are owned by svc_catalogue_owner, RLS enabled and forced');
select results_eq(
  $$ select tablename::text collate "default", string_agg(cmd::text, ',' order by cmd::text) collate "default",
       bool_and(roles = array['svc_catalogue_app']::name[] and permissive = 'PERMISSIVE')
     from pg_policies where schemaname = 'catalogue'
       and tablename in ('imports', 'import_items', 'mistaken_words') group by 1 order by 1 $$,
  $$ values ('import_items', 'DELETE,INSERT,SELECT,UPDATE', true),
       ('imports', 'DELETE,INSERT,SELECT,UPDATE', true),
       ('mistaken_words', 'INSERT,SELECT', true) $$,
  'one policy for each command, for svc_catalogue_app alone; none to change or remove a record');
select results_eq(
  $$ select t, string_agg(p, ',' order by p) from unnest(array['imports', 'import_items',
       'mistaken_words']) t cross join unnest(array['select', 'insert', 'update', 'delete',
       'truncate', 'references', 'trigger']) p
     where has_table_privilege('svc_catalogue_app', 'catalogue.' || t, p) group by t order by t $$,
  $$ values ('import_items', 'delete,insert,select'), ('imports', 'delete,insert,select'),
       ('mistaken_words', 'insert,select') $$,
  'svc_catalogue_app: no table-wide update, and a record is only added and read');
select results_eq(
  $$ select attrelid::regclass::text collate "default",
       string_agg(attname::text, ',' order by attname::text) collate "default"
     from pg_attribute where attrelid in ('catalogue.imports'::regclass,
       'catalogue.import_items'::regclass, 'catalogue.mistaken_words'::regclass)
       and attnum > 0 and not attisdropped
       and has_column_privilege('svc_catalogue_app', attrelid, attnum, 'update')
     group by 1 order by 1 $$,
  $$ values ('catalogue.import_items', 'confirmed,fields,flags,is_new,kind,matched_product_id,'
         || 'published_id,restricted_words,state'),
       ('catalogue.imports', 'status') $$,
  'only how an import stands, and what the store or the check says of an item, can change');
select is(
  (select count(*)::int
   from (select app_role as role from svc where app_role <> 'svc_catalogue_app'
         union all select owner_role from svc where owner_role <> 'svc_catalogue_owner'
         union all values ('anon'), ('authenticated'), ('service_role'), ('authenticator'),
                          ('svc_monitor_app')) r
   cross join unnest(array['imports', 'import_items', 'mistaken_words']) t
   cross join unnest(array['select', 'insert', 'update', 'delete']) p
   where has_table_privilege(r.role, 'catalogue.' || t, p)),
  0, 'no other service role, Supabase API role or the monitor has any right on them');

-- Imports ----------------------------------------------------------------------------------------
select is(pg_temp.q54($sql$insert into catalogue.imports (id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'ven_a', array[:'im1', :'va', :'loc_1', 'csv',
    'open', :'hash', 'product', 'groceries_african', 'zero_rated', (now() - interval '3 hours')::text,
    (now() + interval '29 days')::text]),
  '1'::jsonb, 'IMPORT_INSERT_SQL: by the store''s manager');
select is(pg_temp.others54($sql$insert into catalogue.imports (id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, array[:'im2', :'va', :'loc_1', 'csv',
    'open', null, 'product', null, null, now()::text, (now() + interval '30 days')::text],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'sys', :'user', :'ops', :'admin', '{}'),
  '"42501"', 'IMPORT_INSERT_SQL: not by its staff, a paused store, another store, the system, a customer or our staff');
select is(pg_temp.q54($sql$insert into catalogue.imports (id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'ven_a', array[:'im2', :'va', :'loc_2', 'photo',
    'ready', null, 'service', null, null, (now() - interval '2 hours')::text,
    (now() + interval '29 days')::text]), '1'::jsonb, 'IMPORT_INSERT_SQL: nothing said of a default or a file');
select is(pg_temp.q54($sql$insert into catalogue.imports (id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'ven_a', array[:'im3', :'va', :'loc_1', 'xlsx',
    'published', null, 'product', null, null, (now() - interval '1 hour')::text,
    (now() + interval '29 days')::text]), '1'::jsonb, 'IMPORT_INSERT_SQL: one already done');
select is(pg_temp.q54($sql$insert into catalogue.imports (id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'ven_a', array[:'old1', :'va', :'loc_1', 'csv',
    'ready', null, 'product', null, null, (now() - interval '32 days')::text,
    (now() - interval '2 days')::text]), '1'::jsonb, 'IMPORT_INSERT_SQL: one past its 30 days');
select is(pg_temp.q54($sql$insert into catalogue.imports (id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'ven_a', array[:'old2', :'va', :'loc_1', 'csv',
    'discarded', null, 'product', null, null, (now() - interval '31 days')::text,
    (now() - interval '1 day')::text]), '1'::jsonb, 'IMPORT_INSERT_SQL: and another');
select is(pg_temp.q54($sql$insert into catalogue.imports (id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)$sql$, :'ven_b', array[:'imb', :'vb', :'loc_2', 'csv',
    'open', null, 'product', null, null, now()::text, (now() + interval '30 days')::text]),
  '1'::jsonb, 'IMPORT_INSERT_SQL: another store''s');
select is(pg_temp.q54('insert into catalogue.imports (id, vendor_id, location_id, source, status, default_kind, created_at, expires_at)
    values (gen_random_uuid(), $1, $2, $3, $4, ''product'', now(), now() + interval ''1 day'')', :'ven_a',
    array[:'va', :'loc_1', 'pdf', 'open']), '"23514"'::jsonb, 'a source not built is refused');

select is((pg_temp.q54($sql$select id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at from catalogue.imports where id = $1$sql$, :'ven_a', array[:'im1']) -> 0)
    - array['created_at', 'expires_at'],
  jsonb_build_object('id', :'im1', 'vendor_id', :'va', 'location_id', :'loc_1', 'source', 'csv',
    'status', 'open', 'file_hash', :'hash', 'default_kind', 'product', 'default_category',
    'groceries_african', 'default_tax_category', 'zero_rated'), 'IMPORT_SQL: the store''s own');
select is(pg_temp.others54($sql$select id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at from catalogue.imports where id = $1$sql$, array[:'im1'],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'sys', :'user', :'ops', :'admin', '{}'),
  '[]', 'IMPORT_SQL: nobody else sees it, the system included while it is not expired');
select is(pg_temp.of54(pg_temp.q54($sql$select id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at from catalogue.imports where id = $1 for update$sql$, :'ven_a', array[:'im1'])), :'im1',
  'IMPORT_LOCK_SQL: with the right to change its status alone');
select is(pg_temp.others54($sql$select id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at from catalogue.imports where id = $1 for update$sql$, array[:'im1'],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'sys', :'user', :'admin'), '[]',
  'IMPORT_LOCK_SQL: nobody else locks it');

select is(pg_temp.of54(pg_temp.q54($sql$select id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at from catalogue.imports
  where vendor_id = $1 and expires_at > $2 and status in ('open', 'reading', 'ready', 'failed')
    and ($3::uuid[] is null or location_id = any($3::uuid[]))
    and ($4::timestamptz is null or (created_at, id) < ($4, $5::uuid))
  order by created_at desc, id desc limit $6$sql$, :'ven_a',
    array[:'va', now()::text, null, null, null, '10'])), concat_ws(',', :'im2', :'im1'),
  'IMPORTS_LIST_SQL: the newest first; not one published, discarded or past its 30 days');
select is(pg_temp.of54(pg_temp.q54($sql$select id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at from catalogue.imports
  where vendor_id = $1 and expires_at > $2 and status in ('open', 'reading', 'ready', 'failed')
    and ($3::uuid[] is null or location_id = any($3::uuid[]))
    and ($4::timestamptz is null or (created_at, id) < ($4, $5::uuid))
  order by created_at desc, id desc limit $6$sql$, :'ven_a',
    array[:'va', now()::text, format('{%s}', :'loc_1'), null, null, '10'])), :'im1',
  'IMPORTS_LIST_SQL: a manager''s locations alone');
select is(pg_temp.of54(pg_temp.q54($sql$select id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at from catalogue.imports
  where vendor_id = $1 and expires_at > $2 and status in ('open', 'reading', 'ready', 'failed')
    and ($3::uuid[] is null or location_id = any($3::uuid[]))
    and ($4::timestamptz is null or (created_at, id) < ($4, $5::uuid))
  order by created_at desc, id desc limit $6$sql$, :'ven_a',
    array[:'va', now()::text, null, (now() - interval '2 hours')::text, :'im2', '10'])), :'im1',
  'IMPORTS_LIST_SQL: the next page');
select is(pg_temp.of54(pg_temp.q54($sql$select id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at from catalogue.imports
  where vendor_id = $1 and expires_at > $2 and status in ('open', 'reading', 'ready', 'failed')
    and ($3::uuid[] is null or location_id = any($3::uuid[]))
    and ($4::timestamptz is null or (created_at, id) < ($4, $5::uuid))
  order by created_at desc, id desc limit $6$sql$, :'ven_a',
    array[:'va', now()::text, null, null, null, '1'])), :'im2', 'IMPORTS_LIST_SQL: a page''s size');
select is(pg_temp.others54($sql$select id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at from catalogue.imports
  where vendor_id = $1 and expires_at > $2 and status in ('open', 'reading', 'ready', 'failed')
    and ($3::uuid[] is null or location_id = any($3::uuid[]))
    and ($4::timestamptz is null or (created_at, id) < ($4, $5::uuid))
  order by created_at desc, id desc limit $6$sql$, array[:'va', now()::text, null, null, null, '10'],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'sys', :'user', :'ops', :'admin'), '[]',
  'IMPORTS_LIST_SQL: nobody else''s to list');

select is(pg_temp.q54($sql$update catalogue.imports set status = $2 where id = $1$sql$, :'ven_a', array[:'im1', 'ready']), '1'::jsonb,
  'IMPORT_STATUS_SQL: by the store''s manager');
select is(pg_temp.others54($sql$update catalogue.imports set status = $2 where id = $1$sql$, array[:'im1', 'discarded'],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'sys', :'user', :'ops', :'admin'), '0',
  'IMPORT_STATUS_SQL: by nobody else');
select is(pg_temp.q54('update catalogue.imports set expires_at = now() + interval ''1 year'' where id = $1',
    :'ven_a', array[:'im1']), '"42501"'::jsonb, 'its 30 days are never made longer');
select is(pg_temp.q54('update catalogue.imports set location_id = $2 where id = $1',
    :'ven_a', array[:'im1', :'loc_2']), '"42501"'::jsonb, 'nor its location changed');

-- Items ------------------------------------------------------------------------------------------
select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_a', array[(
    (pg_temp.item54(jsonb_build_object('id', :'it1', 'import_id', :'im1', 'vendor_id', :'va',
      'position', 1, 'section', 'Racines', 'printed_price', '4,50 $'))::jsonb)
    || (pg_temp.item54(jsonb_build_object('id', :'it2', 'import_id', :'im1', 'vendor_id', :'va',
      'position', 2, 'state', 'needs_fix', 'flags', array['no_price', 'restricted_word'],
      'restricted_words', array['a, "quoted" word'], 'confirmed', array['duplicate'],
      'matched_product_id', :'p1', 'page_number', 3, 'is_new', true))::jsonb))::text]),
  '2'::jsonb, 'ITEMS_INSERT_SQL: many in one statement');
select is(pg_temp.q54($sql$select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from catalogue.import_items
  where import_id = $1 order by position$sql$, :'ven_a', array[:'im1']),
  jsonb_build_array(
    jsonb_build_object('id', :'it1', 'import_id', :'im1', 'vendor_id', :'va', 'position', 1,
      'page_number', null, 'section', 'Racines', 'kind', 'product', 'fields',
      '{"name": "Yam", "priceCents": 450}'::jsonb, 'printed_price', '4,50 $', 'state', 'ready',
      'flags', '[]'::jsonb, 'restricted_words', '[]'::jsonb, 'confirmed', '[]'::jsonb, 'is_new',
      false, 'matched_product_id', null, 'published_id', null),
    jsonb_build_object('id', :'it2', 'import_id', :'im1', 'vendor_id', :'va', 'position', 2,
      'page_number', 3, 'section', null, 'kind', 'product', 'fields',
      '{"name": "Yam", "priceCents": 450}'::jsonb, 'printed_price', null, 'state', 'needs_fix',
      'flags', '["no_price", "restricted_word"]'::jsonb, 'restricted_words',
      '["a, \"quoted\" word"]'::jsonb, 'confirmed', '["duplicate"]'::jsonb, 'is_new', true,
      'matched_product_id', :'p1', 'published_id', null)),
  'ITEMS_SQL: every item as it was kept, by position');
select is(pg_temp.others54($sql$select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from catalogue.import_items
  where import_id = $1 order by position$sql$, array[:'im1'],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'sys', :'user', :'ops', :'admin', '{}'), '[]',
  'ITEMS_SQL: nobody else reads a draft, the system included');
select is(pg_temp.others54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, array[pg_temp.item54(jsonb_build_object(
      'id', :'it3', 'import_id', :'im1', 'vendor_id', :'va', 'position', 3))],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'sys', :'user', :'ops', :'admin'), '"42501"',
  'ITEMS_INSERT_SQL: by nobody else');
select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_b', array[pg_temp.item54(jsonb_build_object(
    'id', :'it3', 'import_id', :'im1', 'vendor_id', :'vb', 'position', 3))]), '"42501"'::jsonb,
  'ITEMS_INSERT_SQL: never its own item under another store''s import');
select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it3', 'import_id', :'im1', 'vendor_id', :'va', 'position', 2))]), '"23505"'::jsonb,
  'one item at each position');
select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it3', 'import_id', :'im1', 'vendor_id', :'va', 'position', 501))]), '"23514"'::jsonb,
  'and no more than 500');
select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it3', 'import_id', :'im1', 'vendor_id', :'va', 'position', 3, 'flags',
    array['duplicate']))]), '"23514"'::jsonb, 'an item with a flag is never ready');
select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it3', 'import_id', :'im1', 'vendor_id', :'va', 'position', 3, 'state',
    'published'))]), '"23514"'::jsonb, 'nor published without what it became');
-- What the contract lets an item say at its longest: four texts of 300 characters and one of 2,000, of
-- 3 bytes each, and ten words of 60.
select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it5', 'import_id', :'im3', 'vendor_id', :'va', 'position', 1, 'state', 'needs_fix',
    'fields', jsonb_build_object('name', repeat('€', 300), 'brand', repeat('€', 300), 'unit',
      repeat('€', 300), 'sizeLabel', repeat('€', 300), 'description', repeat('€', 2000), 'category',
      repeat('c', 40), 'taxCategory', repeat('t', 40), 'priceCents', 9999999, 'stockQty', 100000,
      'inStock', false),
    'restricted_words', array_fill(repeat('é', 60), array[10])))]), '1'::jsonb,
  'the longest an item can be is kept');
select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it6', 'import_id', :'im3', 'vendor_id', :'va', 'position', 2, 'fields',
    jsonb_build_object('description', repeat('€', 5500))))]), '"23514"'::jsonb,
  'and nothing over 16 KB');
select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it6', 'import_id', :'im3', 'vendor_id', :'va', 'position', 2, 'restricted_words',
    array_fill('word'::text, array[11])))]), '"23514"'::jsonb, 'nor more than ten words');
select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it6', 'import_id', :'im3', 'vendor_id', :'va', 'position', 2, 'restricted_words',
    array_fill(repeat('w', 61), array[10])))]), '"23514"'::jsonb, 'nor ten longer than a word can be');
select is(pg_temp.q54($sql$update catalogue.import_items i set kind = r.kind, fields = r.fields,
    state = r.state, flags = r.flags, restricted_words = r.restricted_words,
    confirmed = r.confirmed, is_new = r.is_new, matched_product_id = r.matched_product_id,
    published_id = r.published_id
  from jsonb_to_recordset($1::jsonb) as r (id uuid, kind text, fields jsonb, state text,
    flags text[], restricted_words text[], confirmed text[], is_new boolean,
    matched_product_id uuid, published_id uuid)
  where i.id = r.id returning i.id$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it5', 'fields', jsonb_build_object('description', repeat('€', 5500))))]),
  '"23514"'::jsonb, 'nor when it is saved again');
select is(pg_temp.of54(pg_temp.q54($sql$select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from catalogue.import_items
  where import_id = $1 and ($2::text is null or state = $2) and position > $3
  order by position limit $4$sql$, :'ven_a', array[:'im1', null, '0', '1'])),
  :'it1', 'ITEMS_PAGE_SQL: the first page');
select is(pg_temp.of54(pg_temp.q54($sql$select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from catalogue.import_items
  where import_id = $1 and ($2::text is null or state = $2) and position > $3
  order by position limit $4$sql$, :'ven_a', array[:'im1', null, '1', '9'])),
  :'it2', 'ITEMS_PAGE_SQL: after a position');
select is(pg_temp.of54(pg_temp.q54($sql$select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from catalogue.import_items
  where import_id = $1 and ($2::text is null or state = $2) and position > $3
  order by position limit $4$sql$, :'ven_a',
    array[:'im1', 'needs_fix', '0', '9'])), :'it2', 'ITEMS_PAGE_SQL: in one state');
select is((select jsonb_agg(x order by x ->> 'state') from jsonb_array_elements(pg_temp.q54(
    $sql$select import_id, state, count(*)::int as items
  from catalogue.import_items where import_id = any($1::uuid[]) group by import_id, state$sql$, :'ven_a', array[format('{%s,%s}', :'im1', :'im2')])) x),
  jsonb_build_array(jsonb_build_object('import_id', :'im1', 'state', 'needs_fix', 'items', 1),
    jsonb_build_object('import_id', :'im1', 'state', 'ready', 'items', 1)),
  'ITEMS_COUNT_SQL: by state');

select is(pg_temp.others54($sql$update catalogue.import_items i set kind = r.kind, fields = r.fields,
    state = r.state, flags = r.flags, restricted_words = r.restricted_words,
    confirmed = r.confirmed, is_new = r.is_new, matched_product_id = r.matched_product_id,
    published_id = r.published_id
  from jsonb_to_recordset($1::jsonb) as r (id uuid, kind text, fields jsonb, state text,
    flags text[], restricted_words text[], confirmed text[], is_new boolean,
    matched_product_id uuid, published_id uuid)
  where i.id = r.id returning i.id$sql$, array[pg_temp.item54(jsonb_build_object(
      'id', :'it1', 'state', 'dropped'))],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'sys', :'user', :'ops', :'admin'), '[]',
  'ITEMS_SAVE_SQL: by nobody else');
select is(pg_temp.of54(pg_temp.q54($sql$update catalogue.import_items i set kind = r.kind, fields = r.fields,
    state = r.state, flags = r.flags, restricted_words = r.restricted_words,
    confirmed = r.confirmed, is_new = r.is_new, matched_product_id = r.matched_product_id,
    published_id = r.published_id
  from jsonb_to_recordset($1::jsonb) as r (id uuid, kind text, fields jsonb, state text,
    flags text[], restricted_words text[], confirmed text[], is_new boolean,
    matched_product_id uuid, published_id uuid)
  where i.id = r.id returning i.id$sql$, :'ven_a', array[(
    (pg_temp.item54(jsonb_build_object('id', :'it1', 'state', 'published', 'published_id',
      :'it1'))::jsonb)
    || (pg_temp.item54(jsonb_build_object('id', :'it2', 'kind', 'service', 'fields',
      jsonb_build_object('name', 'Taille', 'pricingType', 'quote')))::jsonb))::text])),
  concat_ws(',', :'it1', :'it2'), 'ITEMS_SAVE_SQL: many in one statement');
select is((select jsonb_agg(x - array['import_id', 'vendor_id', 'confirmed', 'is_new', 'flags'])
    from jsonb_array_elements(pg_temp.q54($sql$select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from catalogue.import_items
  where import_id = $1 order by position$sql$, :'ven_a', array[:'im1'])) x),
  jsonb_build_array(
    jsonb_build_object('id', :'it1', 'position', 1, 'page_number', null, 'section', 'Racines',
      'kind', 'product', 'fields', '{"name": "Yam", "priceCents": 450}'::jsonb, 'printed_price',
      '4,50 $', 'state', 'published', 'restricted_words', '[]'::jsonb, 'matched_product_id', null,
      'published_id', :'it1'),
    jsonb_build_object('id', :'it2', 'position', 2, 'page_number', 3, 'section', null, 'kind',
      'service', 'fields', '{"name": "Taille", "pricingType": "quote"}'::jsonb, 'printed_price',
      null, 'state', 'ready', 'restricted_words', '[]'::jsonb, 'matched_product_id', null,
      'published_id', null)),
  'ITEMS_SAVE_SQL: all that can change, and nothing of its place or what was printed');
select is(pg_temp.q54($sql$update catalogue.import_items i set kind = r.kind, fields = r.fields,
    state = r.state, flags = r.flags, restricted_words = r.restricted_words,
    confirmed = r.confirmed, is_new = r.is_new, matched_product_id = r.matched_product_id,
    published_id = r.published_id
  from jsonb_to_recordset($1::jsonb) as r (id uuid, kind text, fields jsonb, state text,
    flags text[], restricted_words text[], confirmed text[], is_new boolean,
    matched_product_id uuid, published_id uuid)
  where i.id = r.id returning i.id$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it1', 'state', 'ready'))]), '[]'::jsonb,
  'an item that went live never changes again, so it can never go live twice');
select is(pg_temp.q54('update catalogue.import_items set printed_price = $2 where id = $1', :'ven_a',
    array[:'it2', '1 $']), '"42501"'::jsonb, 'what was printed never changes');
select is(pg_temp.q54('update catalogue.import_items set import_id = $2 where id = $1', :'ven_a',
    array[:'it2', :'im2']), '"42501"'::jsonb, 'nor the import it is of');

select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it3', 'import_id', :'im2', 'vendor_id', :'va', 'position', 1))]), '1'::jsonb,
  'an item of another import');
select is(pg_temp.others54($sql$delete from catalogue.import_items where import_id = $1$sql$, array[:'im2'],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'sys', :'user', :'ops', :'admin'), '0',
  'ITEMS_DELETE_SQL: by nobody else');
select is(pg_temp.q54($sql$delete from catalogue.import_items where import_id = $1$sql$, :'ven_a', array[:'im2']), '1'::jsonb,
  'ITEMS_DELETE_SQL: an import''s, when the store throws it away');
select is(jsonb_array_length(pg_temp.q54($sql$select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from catalogue.import_items
  where import_id = $1 order by position$sql$, :'ven_a', array[:'im1'])), 2,
  'ITEMS_DELETE_SQL: and no other''s');

-- Clean-up ---------------------------------------------------------------------------------------
select is(pg_temp.q54($sql$insert into catalogue.import_items (id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id)
  select id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)$sql$, :'ven_a', array[pg_temp.item54(jsonb_build_object(
    'id', :'it4', 'import_id', :'old1', 'vendor_id', :'va', 'position', 1))]), '1'::jsonb,
  'an item of an old import');
select is((select string_agg(x ->> 'id', ',' order by n) from jsonb_array_elements(pg_temp.q54(
    $sql$select id, expires_at from catalogue.imports
  where expires_at <= $1 and ($2::timestamptz is null or (expires_at, id) > ($2, $3::uuid))
  order by expires_at, id limit $4$sql$, :'sys', array[now()::text, null, null, '1000'])) with ordinality a(x, n)
    where x ->> 'id' in (:'im1', :'im2', :'im3', :'old1', :'old2', :'imb')),
  concat_ws(',', :'old1', :'old2'), 'IMPORTS_EXPIRED_SQL: those past their 30 days, the oldest first');
select is(pg_temp.of54(pg_temp.q54($sql$select id, expires_at from catalogue.imports
  where expires_at <= $1 and ($2::timestamptz is null or (expires_at, id) > ($2, $3::uuid))
  order by expires_at, id limit $4$sql$, :'sys', array[now()::text,
    (now() - interval '2 days')::text, :'old1', '1'])), :'old2', 'IMPORTS_EXPIRED_SQL: from where it stopped');
select is(pg_temp.others54($sql$select id, expires_at from catalogue.imports
  where expires_at <= $1 and ($2::timestamptz is null or (expires_at, id) > ($2, $3::uuid))
  order by expires_at, id limit $4$sql$, array[now()::text, null, null, '1000'],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'user', :'ops', :'admin'), '[]',
  'IMPORTS_EXPIRED_SQL: nobody else''s to see');
select is(pg_temp.of54(pg_temp.q54('select id from catalogue.imports where expires_at > now()', :'sys')), '',
  'the system sees no import before that');
select is(pg_temp.q54($sql$delete from catalogue.imports where id = $1$sql$, :'sys', array[:'im1']), '0'::jsonb,
  'IMPORT_DELETE_SQL: nor deletes one');
select is(pg_temp.others54($sql$delete from catalogue.imports where id = $1$sql$, array[:'old1'],
    :'ven_a', :'ven_a_staff', :'ven_b', :'user', :'ops', :'admin'), '0',
  'IMPORT_DELETE_SQL: the store and our staff never do');
select is(pg_temp.q54($sql$delete from catalogue.imports where id = $1$sql$, :'sys', array[:'old1']), '1'::jsonb,
  'IMPORT_DELETE_SQL: past its 30 days, by the system');
select is((select count(*)::int from catalogue.import_items where id = :'it4'), 0,
  'and its items with it');

-- "This word is a mistake here" ------------------------------------------------------------------
select is(pg_temp.q54($sql$insert into catalogue.mistaken_words (id, vendor_id, listing_id, word, item_name, text_key, staff_id, said_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'ven_a', array[:'m1', :'va', :'it1', 'word',
    'Yam', :'hash', :'staff', '2026-12-24T10:00:00Z']), '1'::jsonb,
  'MISTAKEN_INSERT_SQL: by the store''s manager');
select is(pg_temp.others54($sql$insert into catalogue.mistaken_words (id, vendor_id, listing_id, word, item_name, text_key, staff_id, said_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, array[:'it2', :'va', :'it1', 'word', 'Yam',
    :'hash', :'staff', '2026-12-24T10:00:00Z'],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'sys', :'user', :'ops', :'admin'), '"42501"',
  'MISTAKEN_INSERT_SQL: by nobody else');
select is(pg_temp.q54($sql$select id, vendor_id, listing_id, word, item_name, text_key, staff_id, said_at from catalogue.mistaken_words
  where listing_id = any($1::uuid[]) order by said_at, id$sql$, :'ven_a', array[format('{%s,%s}', :'it1', :'it2')]),
  jsonb_build_array(jsonb_build_object('id', :'m1', 'vendor_id', :'va', 'listing_id', :'it1',
    'word', 'word', 'item_name', 'Yam', 'text_key', :'hash', 'staff_id', :'staff', 'said_at',
    to_jsonb('2026-12-24T10:00:00Z'::timestamptz))), 'MISTAKEN_SQL: who said it, when, of what');
select is(pg_temp.others54($sql$select id, vendor_id, listing_id, word, item_name, text_key, staff_id, said_at from catalogue.mistaken_words
  where listing_id = any($1::uuid[]) order by said_at, id$sql$, array[format('{%s}', :'it1')],
    :'ven_a_staff', :'ven_a_paused', :'ven_b', :'sys', :'user', :'ops', :'admin'), '[]',
  'MISTAKEN_SQL: nobody else reads it');
select is(pg_temp.others54('update catalogue.mistaken_words set word = $2 where id = $1',
    array[:'m1', 'other'], :'ven_a', :'sys', :'admin'), '"42501"', 'a record is never changed');
select is(pg_temp.others54('delete from catalogue.mistaken_words where id = $1', array[:'m1'],
    :'ven_a', :'sys', :'admin'), '"42501"', 'nor removed');

-- The store's list there -------------------------------------------------------------------------
select is(pg_temp.q54('insert into catalogue.products (id, vendor_id, location_id, name, category,
      price_cents, tax_category, in_stock, active, size_label)
    values ($2, $1, $4, ''Yam'', ''roots'', 450, ''zero_rated'', true, true, ''1 kg''),
      ($3, $1, $4, ''Rice'', ''grains'', 900, ''zero_rated'', false, false, null),
      ($6, $1, $5, ''Oil'', ''oils'', 700, ''zero_rated'', true, true, null)', :'ven_a',
    array[:'va', :'p2', :'p1', :'loc_1', :'loc_2', :'p3']), '3'::jsonb, 'three products at two locations');
select is(pg_temp.q54($sql$select id, name, size_label, brand, price_cents, active
  from catalogue.products where vendor_id = $1 and location_id = $2 order by id$sql$, :'ven_a', array[:'va', :'loc_1']),
  jsonb_build_array(
    jsonb_build_object('id', :'p1', 'name', 'Rice', 'size_label', null, 'brand', null,
      'price_cents', 900, 'active', false),
    jsonb_build_object('id', :'p2', 'name', 'Yam', 'size_label', '1 kg', 'brand', null,
      'price_cents', 450, 'active', true)),
  'LISTINGS_SQL: every product at that location, hidden ones too, the oldest first');
-- Before a call changes several: always in this order, so two of them never wait for each other.
select is(pg_temp.of54(pg_temp.q54($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products
  where id = any($1::uuid[]) order by id for update$sql$, :'ven_a',
    array[format('{%s,%s,%s}', :'p3', :'p1', :'p2')])), concat_ws(',', :'p1', :'p2', :'p3'),
  'PRODUCTS_LOCK_SQL: the store''s own by their id, however they are asked for');
select is(pg_temp.others54($sql$select id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at from catalogue.products
  where id = any($1::uuid[]) order by id for update$sql$, array[format('{%s,%s}', :'p1', :'p2')],
    :'ven_a_paused', :'ven_b', :'sys', :'user', :'ops', :'admin', '{}'), '[]',
  'PRODUCTS_LOCK_SQL: nobody else locks one');

select * from finish();
rollback;
