-- vendor-service: the document kind `professional_licence` (D-196; packages/contracts
-- `VendorDocumentKind`), a service vendor's own licence or certificate (a salon, a clinic, a
-- mechanic), sent from the vendor portal's "Your licence" step. Additive: rows already stored keep
-- their kind (a licence sent before it stays `other`), and it is not added to
-- `vendors.required_documents` (never required; staff decide at review). Policies unchanged
-- (docs/RLS_POLICIES.md "vendors tables").
set local role svc_vendor_owner;

alter table vendors.vendor_documents drop constraint vendor_documents_kind_check;
alter table vendors.vendor_documents add constraint vendor_documents_kind_check
  check (kind in ('id', 'business_reg', 'licence_electrical', 'licence_gas', 'licence_plumbing',
    'insurance_liability', 'other', 'professional_licence'));
reset role;
