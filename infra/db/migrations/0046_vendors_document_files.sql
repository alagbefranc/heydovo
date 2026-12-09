-- vendor-service: document files written through vendor-service's own R2 binding (D-194; services/
-- vendor-service `uploadDocument`, `uploadApplicationDocument`, `getDocumentFile`). No presigned
-- URL and no R2 S3 key: the file reaches vendor-service in the request, which stores it in the
-- private `docs` bucket and then writes its row. A row now keeps the file's SHA-256 (hex), HEIC
-- joins the allowed types, and the object key may carry the document's kind
-- (`vendors/<vendor>/documents/<kind>/<document>`), always made by vendor-service, never from a
-- file name. Policies are unchanged (docs/RLS_POLICIES.md "vendors tables"): a vendor's owner or
-- manager inserts its own `pending` rows; the vendor, system and ops or owner staff read them.
set local role svc_vendor_owner;

alter table vendors.vendor_documents
  add column sha256 text check (sha256 ~ '^[0-9a-f]{64}$');

alter table vendors.vendor_documents drop constraint vendor_documents_content_type_check;
alter table vendors.vendor_documents add constraint vendor_documents_content_type_check
  check (content_type in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp',
    'image/heic'));

alter table vendors.vendor_documents drop constraint vendor_documents_r2_key_check;
alter table vendors.vendor_documents add constraint vendor_documents_r2_key_check
  check (r2_key ~ '^vendors/[0-9a-f-]{36}/documents/([a-z_]{2,30}/)?[0-9a-f-]{36}$');
reset role;
