# apps/vendor-portal

## Purpose
Mobile-first web portal for stores and trades. Next.js on Workers + Astryx on the packages/ui brand theme (D-065, D-167; not installable and no service worker yet, D-167). Supabase Auth with mandatory 2FA. All data through api-gateway.

## Pages
Sign-up & verification (business details, documents with expiry, bank via Stripe Connect onboarding), Dashboard, Orders/Jobs inbox (live), Order/Job detail, Catalogue (products, bulk upload), Services & quotes, Availability (hours, closures, pause switch, calendar + Google/Outlook sync), Service area/delivery radius map, Fulfilment settings (pickup/delivery/self-delivery, hold time), Earnings & payouts (statements, tax summaries), Reviews (reply), Disputes, Insights, Team (roles, locations), Notification settings, Security (2FA, sessions, activity log), Help.

## Components
AppShell, StatCard, OrderInboxList, OrderCard (accept/decline countdown), StatusTimeline, CourierTracker, PickupCodeEntry, SubstitutionDialog, ProductTable, ProductForm, ImageUploader, BulkUpload (row errors), ServiceForm, QuoteComposer (with customer photos), CalendarScheduler, HoursEditor, ServiceAreaMap, DocumentUploader, PayoutTable, StatementDownload, ReviewList + ReplyBox, DisputeThread, Charts, TeamTable + RoleSelect, NotificationSettings, TwoFactorSetup, EmptyState, Toasts.

## Rules
- Live inbox: polling `listVendorOrders` every 10-15 s while visible first (D-167 Q6); the live transport (Supabase Realtime Broadcast on a vendor-scoped private channel, or SSE from api-gateway) is chosen later. No sound or Web Push yet (D-167).
- Role-based UI (owner, manager, staff); hide what a role can't do, and the API still enforces it.
- Customer data shown: first name, items, delivery address only when needed; never phone numbers.
- Works well on a cheap Android phone on 4G.
- The portal and text commands are two views of the same orders: an action taken by text shows here at once, and the other way round (docs/ALGORITHMS.md §14).

## Tests
Playwright per page (mobile + desktop, EN/FR, axe AA), role matrix, realtime arrival, accept timeout UI, bulk upload errors, document upload limits, 2FA enforcement.

## Added scope (designed 2026-11-27)
- Phone: add and verify the mobile used for text commands (Security page). Team page shows which staff have a verified phone.
- Notification settings: the on-duty list per location (docs/ALGORITHMS.md §17).
- Order and job timelines show who did each step and how ("Accepted by Ama · by text · 3:42 pm"). The activity log lists text commands. During a step-up hour, vendor actions from that number work only here (D-074): the Security page says so and until when.
- A short "Running orders by text" help page: the commands, that ready on a delivery order and pausing the store come back as a one-tap link to confirm (D-074), that during a step-up hour actions from that number work only here, and that text and the dashboard are the same orders.
- Earnings uses `wallet.getVendorStatement` (owner only). Seller tax details form if the accountant confirms it is needed (docs/LAUNCH.md).
- Added tests: an action taken by text appears in the open dashboard without a reload; two people acting at once; phone verification; statements hidden from non-owners.
- Design: docs/design/VENDOR_PORTAL.md (screens, behaviour and the patterns borrowed; its provisional tokens are replaced by the D-065 theme, D-167). Build to it and to docs/design/VENDOR_PORTAL_GLOSSGENIUS.md (D-180, which wins where they differ); ask before departing from them.

## Theme (D-167)
- packages/ui tokens only, through Astryx (every element an Astryx component or composed from Astryx primitives); no colour literal in the app; `src/app/portal.css` holds the portal's own classes.
- **No blue anywhere** (the owner, 2026-12-08): portal.css points Astryx's accent, link, focus and info colours and Hey Dovo's wayfinding, tint and message tokens at ink or `--color-soft`. Links, dots and the focus ring are ink; notices grey. `e2e/helpers.ts` `expectNoBlue` fails a test if any rendered element computes to a blue.
- Lime (`Button variant="primary"`) only on the one next step. Funnel Display for the one headline. Pictures: the secure pages' ink sketches on empty and failure screens only (not on sign-in, D-176); no mascot.
- CSP `style-src 'self'`: no inline style, so never pass Astryx a size prop that becomes a style attribute (`Button width`, Skeleton sizes); size with a class.

## Built (slice 1, D-167)
- Sign-in (email, password, Turnstile; rebuilt in D-176, below), the TOTP code step, sign-out, the idle and "session ended" notices, and the landing page with the store's name and status from `vendor-service.getVendor`, in English and French, at 390 and 1440 px. After the code step the landing page says "You're signed in" once.
- The Worker (`src/worker/portal-worker.ts`) wraps OpenNext: `/auth/sign-in`, `/auth/verify`, `/auth/sign-out` talk to Supabase Auth by `fetch` (`src/worker/supabase-auth.ts`); `/api/*` goes to `API_GATEWAY` with the bearer from the `__Host-vp-at` cookie (allow-list `API_ROUTES`, only getVendor). Cookies: `__Host-vp-at` 1 h, `__Host-vp-rt` 12 h sliding, `__Host-vp-mfa` 5 min, `__Host-vp-was` 30 days (no token); all HttpOnly, Secure, SameSite=Strict. Origin check on every POST. AAL1 refused.
- After the review of PR #129 (D-167): `/auth/*` rate limited (`VP_AUTH_IP_LIMIT` per IP, `VP_AUTH_ACCOUNT_LIMIT` per account hash, `VP_AUTH_CODE_LIMIT` per pending session; fail closed); 5 wrong codes end the pending session at Supabase (`?r=codes`). The refresh cookie is `<idle deadline>.<token>`: only calls the person makes restart the 12 h clock; background calls send `X-VP-Background: 1` (`post(..., { background: true })`). A cross-site arrival without cookies is bounced once through a same-origin reload page. Sign-out says so when Supabase was not reached (`?r=out-local`). Pages take GET and HEAD only. Refusals are logged with code and requestId, no personal data.
- Tests: `pnpm test` (unit), `pnpm test:e2e` (the Worker build, no backend: sign-in pages, redirects, headers, CSRF; axe, CSP, no blue), `pnpm test:e2e:real` (Docker Postgres and Supabase Auth, the real api-gateway, auth-security-service and vendor-service Workers: sign-in in EN and FR, wrong password, wrong code, AAL1 refused, revoked session, sign-out). Chromium only: WebKit keeps no Secure cookie on http://localhost. The real suite starts the Workers through their `pnpm dev` scripts with `--env-file`: run it with the JavaScript pnpm (`pnpm` from npm), since the standalone build (@pnpm/exe) takes `--env-file` as its own option.

## Sign-in (D-176, the owner's choice of 2026-12-08: Uber's sign-in pattern)
- A slim ink bar (wordmark, language), then one centred 25 rem column with nothing else: the step's question (Funnel Display), a visible label, one soft-filled field, one lime button, the support line (`AuthLayout`).
- (a) email then (b) password are one form in `SignInForm`: (a) sends nothing (no account enumeration), (b) makes the one `/auth/sign-in` call with both. The email lives in React state and a hidden `autocomplete="username"` input, never the URL. `?r=codes` opens the locked-out panel; other `?r=` reasons are a grey note above the email.
- (c) `CodeForm`: six boxes drawn over one native input (`one-time-code`, paste, backspace), sent at six digits.
- Errors are Astryx's detached field status, untinted, under the field. No "Forgot password?" until a reset flow exists.
- "Change" beside the email is an action, so never underlined (D-178): ink, 600, turning `--color-text-muted` on hover (fine pointers, 150 ms). Links in running text (`.vp-help a`) stay underlined. Tests: test/menu-links.test.ts, e2e/sign-in-steps.spec.ts.
- Tests: `e2e/sign-in-steps.spec.ts` (steps, errors, no enumeration, layout; no backend) and the "(redesign)" cases in `e2e-real/auth.spec.ts` (wrong password, no authenticator, rate limit, the code boxes, wrong code, the locked-out panel). Screenshots: `E2E_SHOTS_DIR=<folder outside the repo>` with `e2e/shots.spec.ts` and `e2e-real/shots.spec.ts`.

## Open
- The security pass on the session design before merge; Supabase captcha (Turnstile) and the 12-hour inactivity timeout on the staging project [CONFIRM]; the staging block and the gateway's allowed origin; P1-P3 for slice 2 (docs/PENDING.md "Vendor portal").
