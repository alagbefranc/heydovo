-- vendor-service: the document kind `professional_licence` (0047, D-196). A store's owner adds a
-- `pending` row of that kind under a key that carries it (the columns DOCUMENT_UPLOAD_SQL writes) as
-- svc_vendor_app; an unknown kind is still refused, and an older `other` row is left as it is.
-- Never a required document. Every row is added here and rolled back.
\ir helpers.psql
select plan(5);

\set va 00000000-0000-7000-8000-00000000f101
\set dl 00000000-0000-7000-8000-00000000f111
\set do 00000000-0000-7000-8000-00000000f112
\set dx 00000000-0000-7000-8000-00000000f113
\set sha 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
\set owner '{"actor_kind": "vendor", "vendor_id": "00000000-0000-7000-8000-00000000f101", "vendor_role": "owner", "vendor_status": "applied"}'
\set sys '{"actor_kind": "system"}'
\set upload 'insert into vendors.vendor_documents (id, vendor_id, kind, r2_key, content_type, size_bytes, sha256, expires_at, status, created_at) values (%L, %L, %L, %L, ''application/pdf'', 1000, %L, null, ''pending'', now())'

select is(pg_temp.as_actor('svc_vendor_app', :'sys', format($sql$insert into vendors.vendors
  (id, kind, legal_name, display_name, status) values (%L, 'service', 'Salon Inc.', 'Salon',
  'applied')$sql$, :'va')), 'ok:1', 'seed a service vendor');
select is(pg_temp.as_actor('svc_vendor_app', :'owner', format(:'upload', :'do', :'va', 'other',
  'vendors/' || :'va' || '/documents/other/' || :'do', :'sha')), 'ok:1',
  'an `other` row, as sent before D-196');

select is(pg_temp.as_actor('svc_vendor_app', :'owner', format(:'upload', :'dl', :'va',
  'professional_licence', 'vendors/' || :'va' || '/documents/professional_licence/' || :'dl',
  :'sha')), 'ok:1', 'the owner adds a professional licence under its kind''s key');
select is(pg_temp.as_actor('svc_vendor_app', :'owner', format(:'upload', :'dx', :'va',
  'licence_health', 'vendors/' || :'va' || '/documents/licence_health/' || :'dx', :'sha')),
  '23514', 'a kind not on the list is still refused');
select is((select kind from vendors.vendor_documents where id = :'do'), 'other',
  'the older `other` row is untouched');

select * from finish();
rollback;
