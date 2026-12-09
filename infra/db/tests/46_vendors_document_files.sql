-- vendor-service: document files through its own R2 binding (0046, D-194). A row keeps the file's
-- SHA-256; HEIC is allowed; the object key may carry the kind but never a file name. The owner (or
-- a manager) of a store adds its own `pending` rows only; the file's row is read back by that store,
-- by the system actor and by ops or owner staff, never by another store, another staff role or no
-- context. Runs the new statements of services/vendor-service/src/db.ts verbatim as svc_vendor_app
-- (test/db.test.ts keeps each text equal). Every row is added here and rolled back.
\ir helpers.psql
select plan(15);

\set va 00000000-0000-7000-8000-00000000f001
\set vb 00000000-0000-7000-8000-00000000f002
\set da 00000000-0000-7000-8000-00000000f011
\set dx 00000000-0000-7000-8000-00000000f012
\set sha 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08

-- As 45_vendors_setup.sql: `p_sql` as svc_vendor_app with the context `p_ctx`, $n from `p_args`;
-- rows as JSON for a select, else the row count, or the SQLSTATE as a JSON string.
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
select pg_temp.ctx(:'vb', 'owner', 'approved') as b_owner \gset

select is(pg_temp.v($sql$insert into vendors.vendors (id, kind, legal_name, display_name, status)
  values ($1, 'product', 'X Inc.', 'X', $2)$sql$, :'sys', array[v, s]), '1'::jsonb, 'seed vendor ' || s)
  from (values (:'va', 'applied'), (:'vb', 'approved')) x(v, s);

select is(
  (select data_type || ':' || is_nullable from information_schema.columns
   where table_schema = 'vendors' and table_name = 'vendor_documents' and column_name = 'sha256'),
  'text:YES', 'vendor_documents has sha256 (nullable: rows from before D-194 have none)');

-- DOCUMENT_UPLOAD_SQL ----------------------------------------------------------------------------
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, sha256, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8::date, 'pending', $9)$sql$, :'a_owner',
  array[:'da', :'va', 'business_reg', 'vendors/' || :'va' || '/documents/business_reg/' || :'da',
    'image/heic', '1000', :'sha', null, now()::text]),
  '1'::jsonb, 'DOCUMENT_UPLOAD_SQL: an applicant owner adds a HEIC under a key with its kind');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, sha256, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8::date, 'pending', $9)$sql$, :'a_staff',
  array[:'dx', :'va', 'id', 'vendors/' || :'va' || '/documents/id/' || :'dx',
    'application/pdf', '1000', :'sha', null, now()::text]),
  '"42501"'::jsonb, 'DOCUMENT_UPLOAD_SQL: not the staff role');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, sha256, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8::date, 'pending', $9)$sql$, :'a_owner',
  array[:'dx', :'vb', 'id', 'vendors/' || :'vb' || '/documents/id/' || :'dx',
    'application/pdf', '1000', :'sha', null, now()::text]),
  '"42501"'::jsonb, 'DOCUMENT_UPLOAD_SQL: never into another store');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, sha256, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8::date, 'pending', $9)$sql$, :'a_owner',
  array[:'dx', :'va', 'id', 'vendors/' || :'va' || '/documents/id/' || :'dx',
    'application/pdf', '1000', 'not-a-hash', null, now()::text]),
  '"23514"'::jsonb, 'a sha256 that is not 64 hex characters is refused');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, sha256, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8::date, 'pending', $9)$sql$, :'a_owner',
  array[:'dx', :'va', 'id', 'vendors/' || :'va' || '/documents/id/' || :'dx',
    'image/gif', '1000', :'sha', null, now()::text]),
  '"23514"'::jsonb, 'GIF is not an allowed type');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, sha256, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8::date, 'pending', $9)$sql$, :'a_owner',
  array[:'dx', :'va', 'id', 'vendors/' || :'va' || '/documents/id/../invoice.pdf',
    'application/pdf', '1000', :'sha', null, now()::text]),
  '"23514"'::jsonb, 'a key with a file name or a path in it is refused');
select is(pg_temp.v($sql$insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, sha256, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8::date, 'pending', $9)$sql$, :'a_owner',
  array[:'dx', :'va', 'id', 'vendors/' || :'va' || '/documents/' || :'dx',
    'application/pdf', '1000', :'sha', null, now()::text]),
  '1'::jsonb, 'the key without a kind (as before D-194) is still allowed');

-- DOCUMENT_FILE_SQL ------------------------------------------------------------------------------
select is(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes, sha256
  from vendors.vendor_documents where id = $1 and sha256 is not null$sql$, :'a_owner', array[:'da'])
  -> 0 ->> 'sha256', :'sha', 'DOCUMENT_FILE_SQL: the store reads its own file''s row');
select is(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes, sha256
  from vendors.vendor_documents where id = $1 and sha256 is not null$sql$, :'b_owner', array[:'da']),
  '[]'::jsonb, 'DOCUMENT_FILE_SQL: another store reads nothing');
select is(jsonb_array_length(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes, sha256
  from vendors.vendor_documents where id = $1 and sha256 is not null$sql$,
  '{"actor_kind": "staff", "staff_role": "ops"}', array[:'da'])),
  1, 'DOCUMENT_FILE_SQL: ops staff read it for review');
select is(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes, sha256
  from vendors.vendor_documents where id = $1 and sha256 is not null$sql$,
  '{"actor_kind": "staff", "staff_role": "support"}', array[:'da']),
  '[]'::jsonb, 'DOCUMENT_FILE_SQL: support staff read nothing');
select is(pg_temp.v($sql$select id, vendor_id, kind, r2_key, content_type, size_bytes, sha256
  from vendors.vendor_documents where id = $1 and sha256 is not null$sql$, '{}', array[:'da']),
  '[]'::jsonb, 'DOCUMENT_FILE_SQL: nothing set reads nothing');

select * from finish();
rollback;
