# api-gateway

## Purpose
Single entry point (`/api/*`) for the three web apps that call the API: secure-pages, vendor-portal and admin-portal. `apps/website` is static and does not call it. Thin: authenticate, authorise by role, rate-limit, validate, route to the owning service over service bindings. No business logic, no database.

## Responsibilities
- Verify sessions per docs/AUTH.md: vendor and staff JWTs (Supabase JWKS, `aal2`, roles from `app_metadata`), Zero Trust Access JWT on admin routes, secure-page requests via link token resolved by auth-security (purpose checked). Build the verified `actor` object passed to services.
- Map routes `/api/<service>/<action>` to RPC methods from an explicit allow-list: only methods the contract marks as web-facing get a route. Internal methods (for example `auth.checkSecretExposure`, `wallet.hold`, `wallet.capture`, `wallet.refund`) are never routable. Validate bodies with zod from `packages/contracts`.
- Rate limits per IP, per user, per route (Workers rate limiting binding). Stricter on auth, PIN, OTP, payment routes.
- Add `correlationId` to every request; return standard error shape.
- CORS only for our app origins. Security headers on responses.

## Must never
- Hold business rules, call third-party APIs, or touch any database.

## Tests
Routing table coverage (including a test that no internal method is routable), authz matrix (vendor A cannot reach vendor B; staff roles), rate-limit behaviour, schema rejection, error shape.

## Added scope (designed 2026-11-27)
- `approveStaffAction`, `listBlocks` and `liftBlock` go from the admin portal straight to auth-security with the staff session unchanged; `getVendorStatement`, `getCheckoutUrl`, `createTopUpLink` and `createConnectOnboardingLink` go to the wallet with their proof (link token or vendor session). A session token is never forwarded to any other service.
- Routes for the new secure pages: `not_me`, `muse_link`, `clients`.

## Decisions of 2026-11-29 (docs/DECISIONS.md)
- **Link tokens (D-021):** only this service and auth-security ever see a link token. Resolve it with auth-security (purpose and expiry), then call the service with the verified user and the ref bound to the link. A route marked `stepUp: "otp"` in packages/contracts (closing an account or a wallet, a privacy export, unfreezing an account) runs only if the link was confirmed with an OTP.
- **Proofs (packages/contracts `WebRoute`):** `link`, `vendor_session` (approved vendors only, unless the route says `vendorStatus: "any"` for onboarding), `applicant_session` (AAL2, verified email, no vendor yet: sign-up routes only, D-023) and `staff_session`. Build the verified `actor` from the proof; fields listed as `supplied` are refused from the browser and filled here. A proof with `freshTwoFactor` (payout setup, staff approvals) also needs `twoFactorAt` from the session check within the last 10 minutes, otherwise ask for a 2FA step-up (`TWO_FACTOR_REQUIRED`); where the input has `twoFactorAt`, pass it on so the service checks it again (D-036).
- **Vendor status on routes (D-047):** `vendorStatus: "approved"` (default) refuses any vendor that is not approved; `"any"` is the onboarding routes; `"approved_or_inactive"` is the five read routes a paused or closed vendor keeps (its orders, bookings, payouts, earnings, statements).
- **Vendor status for RLS (D-040):** set `app.vendor_status` for the request from vendor-service's answer (through `verifyVendorSession`), cached briefly (seconds, never from the token), so RLS policies can require an approved vendor on operational tables and let applicants reach only their own onboarding rows (docs/RLS_POLICIES.md).
- **Turnstile and limits:** verify Turnstile on every route marked `turnstile` (all secure-page routes and sign-up); rate-limit by the route's class (`standard`, `strict`, `signup` = strict per IP and per email).
- **Entrypoints:** bind each service's `SecurePagesApi`, `VendorPortalApi` or `AdminPortalApi` (`WEB_ENTRYPOINT`), never an entrypoint meant for another service.
