# vendor-service

## Purpose
Vendor businesses (stores and trades): applications, verification documents, locations, hours, service areas, availability calendars, staff, payout account reference, and fast candidate lookup by location.

## Owns (schema `vendors`)
- `vendors` (id, kind product|service, legal_name, display_name, business_number, gst_hst_number, status applied|under_review|approved|paused|rejected|closed, commission_bps_override, stripe_connect_account_id, rating_avg, rating_count, accept_rate, on_time_rate, created_at)
- `vendor_locations` (id, vendor_id, address fields, geom geography(Point), timezone, pickup_enabled, delivery_enabled, self_delivery_enabled, delivery_radius_m, service_area geography(MultiPolygon), pickup_hold_minutes, paused)
- `vendor_hours` (location_id, weekday, opens, closes), `vendor_closures` (location_id, starts_at, ends_at, reason)
- `vendor_documents` (id, vendor_id, kind id|business_reg|licence_electrical|licence_gas|licence_plumbing|insurance_liability|other, r2_key, expires_at, status pending|approved|rejected|expired, reviewed_by)
- `vendor_staff` (id, vendor_id, auth_user_id, phone_e164, phone_verified, role owner|manager|staff, location_ids)
- `vendor_calendar_slots` (vendor_id, starts_at, ends_at, status free|held|booked, hold_expires_at), `calendar_links` (Google/Outlook sync tokens, encrypted)

## Key logic
- Application → document upload (presigned R2) → admin review → `approved`. Trades need valid licence(s) for their categories and liability insurance (≥ $2M [CONFIRM]).
- Daily job: document expiry reminders at 30/7/1 days; auto-pause the affected category on expiry → `vendor.document_expired`.
- `listCandidates(point, kind, category, fulfilment, at)`: PostGIS filter (`ST_DWithin` for delivery radius, `ST_Covers` for service areas), open-at-time check in the vendor's timezone, status approved, docs valid. Returns vendor/location ids + straight-line distance. Use GiST indexes.
- Slots: `holdSlot` (short hold during confirmation), `releaseSlot`, booked on `booking.confirmed`.
- Stats (rating, accept, on-time) updated from review.created and order events.
- `getStaffByPhone` for vendor text commands (verified numbers only). One person may be staff at two vendors (D-059), so it can return a membership per vendor; vendor-mode actions then need an order ref when it is unclear which store. An action with no order (PAUSE, RESUME, an item out of stock) cannot carry a ref, so Dovo asks which store [CONFIRM] (docs/ALGORITHMS.md §14, §17).
- RLS per docs/RLS_POLICIES.md (defence in depth; every query still filters by vendor id itself): requests run inside `withActor` with `app.vendor_id` and `app.vendor_role`; policies restrict rows to that vendor. This service's background work (the document expiry job, stats consumers) runs as actor kind `system` (D-054); its request-driven cross-vendor paths use the actor kinds docs/RLS_POLICIES.md gives them (admin review with the staff role, `listCandidates` reading public vendor fields as `system`; `getStaffByPhone` is settled with this service's RLS baseline [CONFIRM]). Setting `system` is confined to one data module that portal handlers cannot import. Never rely on a session-level `SET`: Hyperdrive resets a connection when it returns to the pool. Policies use `nullif(current_setting('app.vendor_id', true), '')::uuid`, so nothing set means no rows and no error. Tables use `FORCE ROW LEVEL SECURITY`, are never granted to `anon` or `authenticated`, and this service's Hyperdrive config has query caching off.
- Staff membership is written to Supabase `app_metadata` (`vendor_ids`, `vendor_role`) with the server-side key, never `user_metadata` (docs/AUTH.md §3).

## Events
Publishes: vendor.applied, vendor.approved, vendor.paused, vendor.resumed, vendor.updated, vendor.document_expiring, vendor.document_expired.
Consumes: review.created, order.accepted/declined/completed (stats), booking.confirmed/cancelled (slots), payout account updates from wallet.

## Must never
- Expose customer data, other vendors' data, or document files without a short-lived signed URL.

## Tests
PostGIS candidate queries (radius edges, polygons, timezones, closures, DST), document expiry job, slot hold races, RLS isolation (portal scope sees only its own vendor; nothing set returns no rows and no error, including right after another transaction used the connection; actor kind `system` is set only by its one data module; the service role cannot bypass the policies; the interleaved-requests test runs in staging through real Hyperdrive, because local Hyperdrive is a direct connection), upload validation (type, size), approval flow.
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).

## Added scope (designed 2026-11-27)
- Staff phones (docs/ALGORITHMS.md §17): add and verify a mobile in the dashboard with an OTP from auth-security; one verified number per staff member, and one person may be staff at two vendors with the same number (D-059; for an action with no order, Dovo asks which store [CONFIRM]); verify again when it changes, after 90 days without a command, and after a staff-phone freeze. Publish staff changes so auth-security voids open actions.
- Alert recipients: an on-duty list per location (default: the owner and that location's managers, D-059; staff opt in). `getAlertRecipients({locationId, kind})` for notification-service.
- `pauseLocation` / `resumeLocation` take `actor.via`; owner and manager only (D-059). A pause asked for by text is applied only from the one-tap link our code texts to that staff phone (or a WhatsApp or RCS button tap that reaches our code with its live token [Q6]), never from the typed words (D-074); resuming stays a plain message (it neither costs money nor stops the store, D-006).
- Seller details for platform reporting (docs/LAUNCH.md) [CONFIRM with the accountant before building]: legal name, address, tax number, and date of birth for individuals. The tax number is encrypted at field level and visible to the finance role only.
- Erasure and retention for vendor staff data and documents (docs/ALGORITHMS.md §22): vendor documents are kept until 12 months after the vendor closes, unless a legal hold applies (D-059), and their R2 backup copies go with them: after deleting an original (erasure or the end of retention), call r2-backup's `DocsCopiesApi.eraseCopies` with its key (D-061; the binding is on the allow-list).
- Added tests: phone verification (right and wrong OTP, a number already used by another person, the same person's number at a second vendor (D-059), re-verification rules), recipients per location and kind, role limits on pause and resume, tax number never readable outside the finance role.

## Decisions of 2026-11-29 (docs/DECISIONS.md)
- **Sign-up (D-023):** the applicant has a Supabase account with a verified email and TOTP enrolled (AAL2) and no vendor yet. Only three routes take that proof: `apply`, `getApplication` and `getApplicationUploadUrl` (found by the owner's auth id, because the token carries no vendor id until it refreshes). `apply` creates the vendor as `applied`, makes the caller owner and writes `app_metadata { vendor_ids: [id], vendor_role: "owner" }` with the server-side key. One open application per account (`APPLICATION_OPEN`); Turnstile and a per-IP and per-email limit at api-gateway.
- **Onboarding routes** (work before approval): `getVendor`, `getUploadUrl`, `updateProfile`, the staff-phone methods and the wallet's Stripe Connect link. Every other vendor route needs an approved vendor. Approval (`setStatus`) also needs the owner's phone verified by OTP (`PHONE_NOT_VERIFIED`). Every RLS policy and route must check the vendor's status as well as membership, because `app_metadata` is written before review.
- **Actor:** portal methods take the verified vendor `actor` (docs/AUTH.md §6) and take their vendor scope from it; staff decisions (`reviewDocument`, `setStatus`) take the verified staff `actor`.

## Decisions of 2026-12-02 (docs/DECISIONS.md, D-074, D-075)
How vendors act by text, so this service's methods get the right proof (docs/ALGORITHMS.md §14, §17; agent-orchestrator applies it):
- **Plain text** for every vendor command that neither costs money nor stops the store (D-006): accept with a ready time, decline, ready on a pickup order, resume, an item out of stock (a substitution offer), help.
- **A one-tap link** for the two that do, in place of the old reply codes: ready on a delivery order (it books a courier) and pausing the store. Our code texts it to the staff phone; opening it does nothing, the page has one button behind Turnstile, and it works once, for that order and action, until the order moves on; a pause link is bound to that store's pause and is short-lived (D-074, D-075). The page reaches `pauseLocation` through api-gateway with a vendor actor built from the link, so the owner-and-manager check here still applies; the proof and `actor.via` for that route are a contract change, asked first, and which `via` it records is not decided [CONFIRM] (docs/CONTRACTS.md, "Changes for D-074 to D-078").
- **The pickup code** stays typed: staff text the customer's code ("picked K7P2QX"), and order-booking checks it.
- **The step-up hour:** for that hour, vendor actions from that number work only in the vendor portal (signed in with 2-step verification), and texts get a reply saying so (D-074). auth-security keeps that state (`getCommandPolicy`); this service's portal methods work as usual.
