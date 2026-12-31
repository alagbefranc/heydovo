# apps/admin-portal

## Purpose

Internal control centre for Hey Dovo staff: Next.js on Workers + Astryx (`packages/ui`), English only. Two locks stand in front of it (docs/AUTH.md §4, D-080): Cloudflare Zero Trust Access (Google), then our own sign-in with Supabase Auth and an authenticator app. It talks only to api-gateway, over a service binding, and the gateway decides who is let in; staff roles are checked by the services, never here.

**Only the sign-in and the empty shell are built (D-247).** Everything is behind `NEXT_PUBLIC_STAFF_PORTAL_ENABLED`, off by default: off, every page and every `/auth/*` route answers 404. The static files (`/_next/static/*`, `/photos/*`) do not: Cloudflare serves them without the Worker, flag or no flag, as the vendor portal's. They hold the pages' code, words and pictures, never data; Access stands in front of the whole host. Not deployed, no public address.

## Pages to come

Overview dashboard, Live orders & bookings, Conversations + human takeover, Users, Vendors & approvals (document review), Disputes, Ledger & refunds (two-person approvals), Payouts, Settings (service fee, commission, ranking weights, wallet limits, link TTLs, timeouts), Feature flags, Launch regions map, Service health, Staff & roles, Audit log, Review queue (with the block, the identity check and the lift or approve action), Chargebacks (case, evidence checklist, submit), Delivery subsidy (net, over-cap orders, the two settings), Erasure requests.

## Rules

- Every write shows a confirm step and a reason field; all writes audited.
- PII shown only to roles that need it; masked by default with reveal + audit.
- Approving a refund or lifting a block is a staff action sent with the staff member's own session to auth-security; where a second person is needed, the page says who approved first and blocks the same person from approving twice.
- The page never calls a contract method that does not exist, and never decides access: it shows what the gateway answered.
- **No GET may ever act.** The cookies are SameSite=Strict, but a visit that another site started goes through the bounce page (it lets someone who comes from Access's login arrive signed in), whose reload the browser counts as our own: the cookies arrive on it. So a link elsewhere can open any page signed in. A page's address may only show something; everything that changes something is a POST to a Worker route, checked for this exact origin.
- **Server components never hold data.** The Worker lets a page through for any cookie that looks signed in; only `/auth/session`, asked by the page, finds out whether it is. Whatever a page passes to `StaffPortal` as children is in its HTML before that. So a page's data is fetched in the browser, from a Worker route, after the staff check let the person in.

## Built (D-247): the sign-in, the staff check, the shell

**Where things are**

- `worker.ts` wraps OpenNext's Worker with `src/worker/portal-worker.ts`: the flag, the build stamp, `/auth/*`, the page redirects and every response's headers. `session.ts` (cookies, tokens), `limits.ts`, `http.ts` (codes, headers), `supabase-auth.ts` (Supabase Auth by fetch).
- `src/lib/client.ts` is the page's only way out; `desk.ts` is what the signed-in page shows and its clock; `refusals.ts` has a sentence for each code; `words.ts` every other word; `menu.ts` the menu.
- Pages: `/sign-in`, `/sign-in/code`, `/sign-in/authenticator`, `/` (Home).

**Signing in.** Email, then password with the human check (Turnstile; Supabase Auth judges its token), then the 6-digit code. An account whose authenticator is not set up yet sets it up first (`/sign-in/authenticator`); an account with a store in its token never does here (`TWO_FACTOR_REQUIRED`). There is no sign-up and no password reset, and no route for either: the owner makes the accounts. A one-step (AAL1) token never becomes a session.

**The staff check** (`/auth/session`). The Worker sends the person's token and Cloudflare Access's `cf-access-jwt-assertion` header, exactly as it came, to api-gateway, which checks both and that they name the same email. The question asked is `listBlocks` for a customer id nobody has: a read all four roles may make. It stands in until the contract has a method that says who is signed in and in which role (`getMyAccess`, not in the contract yet).

**The menu until then.** The page does not know the person's role, and does not guess it from what is refused. So the menu holds only Home and Sign out. An item is added with its page, never before; a page that one of the four roles may not open waits for `getMyAccess`. Home says that nothing is here yet.

**30 minutes without use.** auth-security-service ends a staff session after 30 minutes by itself (`STAFF_IDLE_MINUTES`). Every check that lets the person in counts as use there, so the page asks only when a person opened it, or pressed, typed or scrolled (at most once a minute), never on a timer. In the last two minutes it offers "Stay signed in"; at 30 it takes its content away and signs out. The tabs share the deadline: each check that lets the person in tells the other tabs (BroadcastChannel `ap-session`) when the 30 minutes now end, so a tab left alone keeps its page while another one is in use. A tab's news can only make the time longer, and it is for the person's eyes only: the server counts by itself.

**Signing out is shown only when the Worker confirmed it.** The page leaves only on the Worker's own `signedOut: true`; anything else (no answer, a refusal, someone else's page) says it did not work and offers it again. The sign-in page says only what the Worker did last (the `__Host-ap-said` cookie), never a word from the address. "Signed out here, but not everywhere" is said when Supabase did not say that the session is over, and in words of its own when we never asked because our own limit refused. Over means a 204, or `session_not_found`, `refresh_token_not_found` or `user_not_found`; any other refusal (a 401 for our own key, `bad_jwt`, `user_banned`, a refresh token somebody used before) leaves the session live there, and is not shown as a sign-out everywhere. `e2e-real/supabase-answers.spec.ts` checks these against Supabase Auth itself.

**A late answer never signs a browser back in.** Tabs take turns through one Web Lock: calls share it, signing out has it alone. If an answer still comes late, the Worker refuses the session it carries (`__Host-ap-end` holds a hash of the last four sessions this browser signed out of) and clears its cookies.

**Sessions ended behind the answer.** A sign-in over an older session, or over one left half-way, ends the older one at Supabase, and so does a gateway `SESSION_INVALID`; best effort, after the answer has gone (`waitUntil`), so it never delays or fails one. Two are only forgotten here, not ended there: a session past its 30 minutes (auth-security-service refuses it by then) and one whose renewal Supabase refused.

**A banned account** is told what a wrong password is told: Supabase answers `user_banned` whatever the password was.

**Limits, all fail closed** (`limits.ts`): every `/auth/*` call but the staff check per client IP (30 a minute); sign-in per account and the staff check per session (10 a minute); code tries per Supabase session (5 a minute). The staff check is not counted per IP, so an office behind one address is not signed out while it works. They are Workers rate limits: one minute at most, per Cloudflare location, approximate.

**Wrong codes, and what is missing.** The sixth code in a minute for one session ends that session at Supabase, whatever cookie the browser sends, and codes are taken only while the password is less than 5 minutes old by Supabase's own signed time (15 for the set-up). So one password with its human check buys about 25 tries. The count in the cookie (`n`) only tells an honest person on their fifth wrong code. **Nothing counts a staff sign-in's wrong codes over an hour or across sign-ins**: the ten in an hour of D-257 is a Durable Object of the vendor portal's Worker for people already signed in, api-gateway and auth-security-service never see a sign-in's code, and Supabase's own limit is per calling IP, which here is Cloudflare's. Whoever holds the one-step token can also ask Supabase directly. A longer count is the owner's to decide.

**Known limits:**

- Whoever knows the password of an account with no authenticator can set one up first, and Google's lock does not stop them: the store portal offers the set-up to an account with no store and no authenticator, and Supabase allows it directly. With it they still do not get in here (that needs the person's own Google sign-in as well), but the person is locked out until the authenticator is removed. So the authenticator is set up in the same sitting as the account is made (docs/PENDING.md).
- Ten sign-in posts a minute that name a colleague's email block that person's sign-in for the minute, because the count comes before Supabase judges the human check. The limit stays as it is: it is what slows password guessing on one account. Once Access stands in front, only someone Access let through can do it.
- The staff check is counted by the session its cookie names, so someone who makes up cookies is counted anew for each one. Each such check costs a call to the gateway or to Supabase and lets nobody in; it too needs Access first.

## Tests

- `pnpm test`: unit tests of the Worker (`worker-*.test.ts`), the page's calls and clock (`client`, `desk`), words and refusals (every code of the gateway has its own), headers, configuration.
- `pnpm test:e2e`: the built Worker with the page's calls answered in the browser (port 8850; Chromium at 390 and 1440 px): pages, each step, each refusal, two tabs, axe, no blue, CSP.
- `pnpm test:e2e:real` (Docker, and the network for Turnstile's test keys; port 8860): Postgres with every migration, Supabase Auth, and this portal, api-gateway and auth-security-service as real Workers in one Miniflare. Only Access's published keys are a stand-in, answered through the gateway's outbound requests (`e2e-real/workers.ts`); nothing in a service knows it is a test. `supabase-answers.spec.ts` asks Supabase Auth itself what it answers when a session is over, a token is used twice or an account is banned. Without Docker every test skips with the reason (in CI it fails): check that tests passed, not only that none failed. `E2E_REAL_LOG=1` prints the Workers' lines.
- `E2E_SHOTS_DIR=<folder>` makes both suites save pictures.
- To write with their pages: the role matrix, the two-person refund flow, the review queue per role, flag toggles, takeover, audit entries, the over-cap decision within its time limit.

Neither browser suite is in CI yet, and both run in Chromium only: no Safari or Firefox.

## Before staging

In this order; the owner's own steps are in docs/PENDING.md.

1. Google as Access's login method, and the Access application for the admin host applied by Terraform; its team domain and audience in api-gateway's staging configuration.
2. Staff accounts in Supabase with confirmed emails, each with its authenticator set up in the same sitting, and their roles written by the staff-records workflow. The same email in Google, Supabase and the role.
3. `infra/bindings/allow-list.json`: the three rate limits (`AP_AUTH_IP_LIMIT` 30, `AP_AUTH_ACCOUNT_LIMIT` 10, `AP_AUTH_CODE_LIMIT` 5, each per 60 seconds) and the admin host; then a staging block here with them. Until then every sign-in answers `UNAVAILABLE`.
4. The admin host on the Turnstile widget, and in api-gateway's `ALLOWED_ORIGINS` (`admin_portal=`; its staging configuration has it already: check it).
5. A deploy job with a build for staging (`ENVIRONMENT=staging`, the real site key, the flag on) and a smoke check that a request without Access is refused.
   The address is added only after Access stands in front of it.
