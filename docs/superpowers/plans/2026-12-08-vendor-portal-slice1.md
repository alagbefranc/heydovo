# Vendor portal slice 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (Native execution, chosen by the brief). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `apps/vendor-portal` serves sign-in (email + password + Turnstile), TOTP 2FA, sign-out, the idle and session-ended messages, and a landing page with the store's name and status from vendor-service `getVendor`, in English and French.

**Architecture:** A copy of `apps/secure-pages`' shape: Next.js 16 on Workers through OpenNext, wrapped by the portal's own Worker (`src/worker/portal-worker.ts`). The Worker talks to Supabase Auth by plain `fetch` to `/auth/v1` (password grant, `/user` for factors, MFA challenge and verify, refresh, logout), keeps the tokens in `__Host-` cookies (HttpOnly, Secure, SameSite=Strict), refuses AAL1, checks Origin on every POST, and forwards `/api/*` to api-gateway over `API_GATEWAY` with `Authorization: Bearer`. Turnstile is checked by Supabase Auth itself (its captcha setting, Turnstile provider), so calling `/auth/v1` directly with the public key cannot skip it.

**Tech Stack:** Next.js 16.4.6, React 19.3.1, @opennextjs/cloudflare 1.20.18, wrangler 4.165.0, Astryx 0.7.17 + packages/ui theme, vitest 5.1.1, Playwright 1.63.0 + @axe-core/playwright 4.14.1. No new dependency (same pins as secure-pages).

**Spec:** the brief of 2026-12-08; scratchpad `vendor-portal-design-direction.md` (locked) and `vendor-portal-advisor-decisions.md` (overrides); docs/AUTH.md §3; docs/SECURITY.md; docs/ENV.md.

## Global Constraints

- One folder: `apps/vendor-portal`, plus docs (DECISIONS D-167, SECURITY, ENV, THREAT_MODEL, PENDING, the app's CLAUDE.md).
- CSP: nonce scripts + `'strict-dynamic'`, `style-src 'self'`, `worker-src 'none'` (no service worker), `img-src 'self' data:`, `connect-src 'self'` + Turnstile, `frame-ancestors 'none'`. No inline style attribute in server HTML.
- Astryx components for everything; the password and code fields are native inputs inside Astryx `Field` (React mirrors a controlled value into the DOM attribute; secure-pages precedent for the PIN).
- One lime pill per screen, only on the next step. No status colours. Funnel Display for one headline per screen. Tabular figures.
- Login errors: one message for wrong email and wrong password (AUTH.md §3).
- UNAVAILABLE from Supabase or the gateway retries, never signs out (AUTH.md §3).
- 12 h idle: the refresh cookie lives 12 h and slides on each API call; Supabase's inactivity timeout is the real control ([CONFIRM] dashboard setting).
- Copy in EN and FR with equal keys; French uses U+00A0 before `? ! : ;`.
- Money and times: none in this slice.
- Tests: no fakes (D-126). Real stack for e2e-real; missing Docker → skip with the reason.

## Review Focus

1. A tampered or AAL1 token placed in the session cookie: the Worker refuses before the gateway (test: e2e-real "AAL1 refused" injects the pending token as the session).
2. A cross-site POST with the session cookie (CSRF): refused by Origin (unit test on the Worker: no Origin, other origin → 403, nothing upstream called).
3. Supabase down during sign-in: one "can't check right now" message, no cookie cleared (unit test on the error mapping).
4. The browser's `Cookie` header reaching api-gateway: the forwarded request carries only content-type, origin, authorization and correlation id (unit test on `gatewayRequest`).
5. Refresh failing after a revoke: cookies cleared, sign-in says the session ended (e2e-real "revoked session").

---

### Task 1: Scaffold (build, Worker shell, headers)

**Files:** create `package.json`, `tsconfig.json`, `eslint.config.mjs`, `vitest.config.ts`, `next.config.ts`, `open-next.config.ts`, `wrangler.jsonc`, `worker.ts`, `.gitignore`, `.env.example`, `scripts/build-stamp.mjs` (+ `.d.mts`), `src/config/{environment,site-key}.ts`, `src/worker/build-stamp.ts`, `src/lib/security-headers.ts`, `src/middleware.ts`, `src/types/*.d.ts`; delete `src/index.ts`.
Test: `test/security-headers.test.ts`, `test/build-stamp.test.ts`.

- [ ] Write tests: `buildCsp({nonce})` contains `'nonce-…'`, `'strict-dynamic'`, `style-src 'self'`, `worker-src 'none'`, `frame-ancestors 'none'`, no `'unsafe-inline'`/`'unsafe-eval'` outside dev; bad nonce throws. `checkBuildStamp("local","local").ok`, mismatch not ok.
- [ ] Run, see them fail (modules missing). Copy/adapt from secure-pages (no Stripe, no basePath). Run, pass.

### Task 2: Session primitives

**Files:** `src/worker/session.ts`. Test: `test/session.test.ts`.
**Produces:** `COOKIES` (`access: "__Host-vp-at"`, `refresh: "__Host-vp-rt"`, `pending: "__Host-vp-mfa"`, `seen: "__Host-vp-was"`), `setCookie(name, value, maxAgeS): string`, `clearCookie(name): string`, `readCookies(header: string | null): Map<string,string>`, `tokenClaims(jwt): {aal?: string; exp?: number; sessionId?: string} | null`, `isAal2(jwt): boolean`, `sameOrigin(request): boolean`.

- [ ] Tests: `setCookie` string has `HttpOnly; Secure; SameSite=Strict; Path=/` and Max-Age; `clearCookie` Max-Age=0; `isAal2` true only for a payload `aal: "aal2"`, false for aal1, garbage, missing; `sameOrigin` true only when `Origin` equals the request URL's origin.
- [ ] Fail → implement → pass.

### Task 3: Supabase Auth client and error mapping

**Files:** `src/worker/supabase-auth.ts`. Test: `test/supabase-auth.test.ts` (pure mapping only).
**Produces:** `createAuth({url, key, fetch})` with `password(email, password, captchaToken)`, `factors(access)`, `challenge(access, factorId)`, `verify(access, factorId, challengeId, code)`, `refresh(refreshToken)`, `logout(access)`; each returns `{ok: true, …} | {ok: false, code: AuthCode}`; `AuthCode = "INVALID_CREDENTIALS" | "CODE_INVALID" | "CAPTCHA_FAILED" | "RATE_LIMITED" | "SESSION_INVALID" | "UNAVAILABLE"`; `authCode(status, body): AuthCode`.
- [ ] Tests for `authCode`: 400 `invalid_grant`/`invalid_credentials` → INVALID_CREDENTIALS; 422 `mfa_verification_failed` → CODE_INVALID; 400 with captcha error → CAPTCHA_FAILED; 429 → RATE_LIMITED; 5xx → UNAVAILABLE; refresh 400 → SESSION_INVALID.

### Task 4: The portal Worker

**Files:** `src/worker/portal-worker.ts`, `worker.ts`. Test: `test/portal-worker.test.ts` (inner Next stub only; no upstream needed for these cases).
Routes: `POST /auth/sign-in`, `POST /auth/verify`, `POST /auth/sign-out`, `POST /api/vendor-service/getVendor` (the only allowed API path in slice 1); `/` → 303 `/en|/fr` by Accept-Language; protected pages without a refresh cookie → 303 `/{lang}/sign-in` (`?r=idle` when the seen-cookie is there); `/{lang}/sign-in/2fa` without the pending cookie → 303 sign-in; sign-in with a session → 303 landing.
- [ ] Tests: POST without/with another Origin → 403 and no Set-Cookie; GET on `/auth/sign-in` → 405; unknown `/api/...` → 404; page redirects as above; every response has CSP and no upstream Set-Cookie; `gatewayRequest` carries no Cookie header.

### Task 5: Pages and copy

**Files:** `src/lib/{i18n,locale,turnstile}.ts`, `src/app/[lang]/layout.tsx`, `src/app/[lang]/page.tsx`, `src/app/[lang]/sign-in/page.tsx`, `src/app/[lang]/sign-in/2fa/page.tsx`, `src/app/{fonts.ts,globals.css,portal.css}`, `src/components/{AuthLayout,SignInForm,CodeForm,Landing,Sketch}.tsx`, `public/sketches/*.webp` (copied).
Test: `test/i18n.test.ts` (equal keys and placeholders, U+00A0 in FR).
- [ ] Sign-in: Wordmark + language toggle, Funnel Display "Sign in", email (Astryx TextInput), password (native in Astryx Field), invisible Turnstile, lime "Sign in", support link. Desktop: the form left, a soft panel with one sketch and one line right.
- [ ] 2FA: "Enter the 6-digit code", native one-time-code input, lime "Verify", lost-device line.
- [ ] Landing: AppShell with SideNav (Orders, Sign out), the store status bar (name, status in words, StatusDot), the empty queue state (bag sketch), ink caution region when paused.

### Task 6: e2e (no backend) and e2e-real

**Files:** `playwright.config.ts`, `playwright.real.config.ts`, `e2e/pages.spec.ts`, `e2e/axe.ts`, `e2e-real/{global-setup,db,totp,auth.spec}.ts`.
- [ ] e2e: sign-in renders at 390/1440 EN/FR with axe clean and no CSP violation; the CSP header; landing and 2FA redirect to sign-in without cookies.
- [ ] e2e-real (Postgres + GoTrue ES256 with Turnstile captcha + a `/auth/v1` proxy + api-gateway + auth-security + vendor-service + this Worker): sign in EN and FR, wrong password = unknown email message, wrong code, AAL1 refused (no factor; and an AAL1 token in the session cookie), revoked session, sign-out, CSP header, axe on each screen; cookies HttpOnly/Secure/SameSite=Strict.

### Task 7: Render, critique, docs, ship

- [ ] Screenshots into scratchpad `vendor-portal-shots/` (sign-in, 2FA, landing × EN/FR × 390/1440); critique against the reference lock, anti-slop §7 and the 20 design laws; fix; re-shoot.
- [ ] Docs: D-167, SECURITY.md nonce line, ENV.md vendor-portal row, THREAT_MODEL boundary, CLAUDE.md, PENDING.md.
- [ ] `pnpm check`; the folder's lint, typecheck, test, test:e2e, test:e2e:real. Commit, push, PR.
