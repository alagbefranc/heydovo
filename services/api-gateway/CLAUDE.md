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
