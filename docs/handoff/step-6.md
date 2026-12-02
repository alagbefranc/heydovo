# Handoff: where the build stands, and step 6 (auth-security-service)

Written 2026-12-02 for the next Claude Code session, which picks up this branch and its pull request. It sums up what the previous session did, what step 6 is, what to read first, how reviews are run with Fable, and what is still open or worrying. The repository's docs are the authority; this note only points to them.

## 1. Where the build stands

| Step | What | State |
|---|---|---|
| 1 | packages/contracts | Built; all contracts still `draft` |
| 2 | packages/sdk | Built |
| 3 | Infrastructure on staging (Terraform, database baseline, queues, KV, R2, monitoring, backups) | Built and live; a restore rehearsal, a test alert and the admin portal's Zero Trust lock are still open (docs/PENDING.md) |
| 4 | packages/ui and apps/website | Live at https://www-staging.heydovo.com; legal pages wait for the lawyer |
| 5 | services/api-gateway | Built and tested (793 tests), commit 54bdd69; not deployed until auth-security exists |
| 6 | services/auth-security-service | **Next: this branch** |

## 2. What the previous session did (decisions D-064 to D-080)

Every owner decision is in docs/DECISIONS.md with its date, readings, open points and the docs it changed. In short:

- **Step 3 finished (D-061 to D-064) and the website built (D-064 to D-071).** Staging Workers for monitoring and backups (D-061); the website on Next.js on Workers with Meta's Astryx design system, a nonce Content Security Policy, a fail-closed launch gate, `/start` links and QR, legal placeholders, SEO; "your local store" for every community (D-070); illustrations and channel icons (D-071).
- **Telnyx (D-072 to D-078).** In the Telnyx account the owner shares with other projects, two Hey Dovo resources exist: the messaging profile `heydovo-staging` (Canada only, a $5 daily limit, nothing attached) and the number `+14375633122`. After studying Telnyx's own samples, the owner chose Telnyx's omnichannel pattern (D-077): messaging-gateway receives every text, agent-orchestrator runs the conversation and its tools in our code, and a Telnyx-hosted model thinks through a relay in messaging-gateway (the only holder of the Telnyx key). Calls use a Telnyx voice assistant whose tools are our webhooks. The approved design with its eight new rules is docs/design/telnyx-assistant.md (D-078).
- **PINs and codes only through links (D-074).** A PIN or code is never typed in chat (the pickup code excepted). The secure page showing order-booking's summary is the explicit YES on every channel. Vendor reply codes become one-tap links; the step-up hour is vendor-portal only; the typed "not me" code goes.
- **PIN reset factors (D-076, D-079).** A reset needs a passkey saved at account setup, or a code emailed to a confirmed email (never through Telnyx); with neither, support checks identity first. Adding or changing a factor needs the existing one; a first factor added later counts only after 72 hours, after a SIM-change lookup, with a cancel link. Everyone sets a PIN at onboarding; the wallet is optional (pay by link always works). The paid-cancellation page asks for the PIN.
- **Docs aligned** with all of the above, protected docs included (under D-052).
- **Step 5, api-gateway (D-080).** Routes generated only from web-facing contract methods; each proof checked; session and link tokens go only to auth-security; Turnstile, rate limits 60/10/5 a minute, CORS per app, security headers, one error shape. Contract changes the owner approved: `auth.verifyApplicantSession`, `email` on `auth.verifyStaffSession`, `startPinReset` returning only its expiry (`pageOutput`), and the web API shape (`WEB_API`). A one-time code comes first on a link that needs one (D-080 item 5). Hostname when deployed: `api-staging.heydovo.com`.
- **Security fix.** ws pinned to 8.23.0 through pnpm overrides for CVE-2026-140009 (noted on D-069).

## 3. Step 6: `services/auth-security-service`

The brief and its "Done when" are in docs/BUILD_PLAN.md, step 6. In short: one-time codes; the PIN (peppered argon2id, weak-PIN rules, lockout, reset and cooldown); secure links with one-time PIN approvals; the spending hold after a reset; one-tap vendor action links (D-074); the vendor, applicant and staff session checks; re-verification and the secret-exposure check; every block in docs/ALGORITHMS.md §18; staff approvals (§20); Meta Muse linking (§24); pepper rotation; the reset factors (D-076, D-079).

What the gateway (step 5) already expects from it:
- `verifyVendorSession` and `verifyApplicantSession` on auth-security's `VendorPortalApi` entrypoint, `verifyStaffSession` on its `AdminPortalApi`, `resolveLink` and the link methods on `SecurePagesApi` (services/api-gateway/CLAUDE.md, "Owed").
- `verifyStaffSession` returns the staff email **from the staff record written by the owner's invite**, not from a JWT claim the user could change (the gateway matches it against the Cloudflare Access sign-in).
- `startOtp` checks that its purpose matches the link.
- `resolveLink` returns `otpRequired` and `otpVerifiedAt` correctly: the gateway refuses every route on a link that needs a one-time code until it is confirmed (D-080 item 5).
- Links: expiry, single use, tampering and replay refused; `startPinReset` texts the reset link itself and returns only its expiry (D-080).
- Staff, vendor and applicant sessions told apart, so one kind is never accepted for another.
- The AUTH.md §8 access-matrix cells that only auth-security can prove.
- Today the gateway's tests use a fake of auth-security. An integration test against the real service would live in another service's folder (golden rule 1), so ask the owner where it belongs.

Contract changes waiting for step 6 (listed in docs/CONTRACTS.md, "Changes for D-074 to D-078", and services/auth-security-service/CLAUDE.md). **D-081 A approved these (A1 to A5), and they are made at step 6; anything beyond them still needs the owner's OK first** (CLAUDE.md, "Ask before you"): the vendor action link purpose and its one-tap page; removing reply, alert and step-up codes; removing `codeMaxTries`, which needs a new settings key version because `settings:v1` is strict (D-057); the passkey and email factor methods; the factor-cancel link purpose; receiving `chargeback.*` and the chargeback-pause block kind (D-059, needed for every block in §18); `simChangeHoldHours` leaving `SETTINGS_UNCONFIRMED` (from D-059's "To build" list and docs/PENDING.md, "Later steps"). Not step 6: `report_not_me` is an agent tool (step 16), and how the paid-cancellation PIN reaches order-booking is settled at step 14.

Dependencies to ask about (CVE, licence, maintenance, size; exact version, at least 7 days old): an argon2id implementation that runs in Workers, and a WebAuthn server library for passkeys. Benchmark the argon2id parameters within Workers limits (a "Done when" item).

The database: auth-security's schema is `authsec` (D-056), with migrations and pgTAP tests in the step 3 pattern (they live in infra/db/migrations, outside the service folder, as the earlier steps did), row-level security per docs/RLS_POLICIES.md, and its Hyperdrive binding (infra/bindings/allow-list.json). D-079 leaves two doc changes to this step: the factor tables in docs/RLS_POLICIES.md and D-079's tests in docs/TESTING.md. Fakes in use: user-service's lookup (until step 7) and messaging-gateway's `lookupNumber` (until step 8).

**Update (2026-12-02): the owner answered the questions below in D-081 (docs/DECISIONS.md), posted on pull request #5, and the docs are aligned with it.** Read D-081 and D-082 in full (D-021 to D-082 matter most). D-082 answered all twelve points of D-081's "Open, found by the independent reviews" list (item 3), the dependency checks (item 2: `@phi-ag/argon2` 0.6.4 for argon2id, `@noble/hashes` out; `@simplewebauthn/server` 14.1.0), the staging benchmark Worker (item 1) and the first slice (item 4). What is still open: the contract surface beyond A1 to A5, the two dependencies' final OK (waiting for the staging results and the WebAuthn checks), and the [CONFIRM]s D-082's readings log; those are asked before building the parts they touch. The list below is kept as it was asked:

Open owner questions that touched step 6 (now answered by D-081):
- What support's identity check uses, since name, address and recent orders are visible in Telnyx's message records.
- How the PIN is set after a support approval; whether a passkey replaces the texted code at a reset; a voluntary PIN change with the current PIN; whether unfreezing and the first spend after a reset need the factor.
- The setup link opened first by someone else (D-079, open with a proposal).
- A paid cancellation while the PIN is locked, awaiting a reset or under a SIM-change block; an email given at setup but confirmed later; the limit on repeated first-factor attempts.
- The one-tap links: who asks for the vendor's link; whether a link sent before a step-up hour still works during it; whether a resent `not_me` link voids the earlier one (D-081 C12; D-082 3.4: never the system alert's own link); which `actor.via` a link tap records; a cap on links texted per number.
- Whether the coded-command lock (`coded_lock_until`, `wrong_codes`, the `coded_lock` block kind) goes now that no codes are typed.
- How auth-security learns that an email is confirmed, and how the emailed reset code reaches notification-service without an event carrying it.
- Whether the "Not you?" undo after a factor change is `freeze` or its own link purpose (its own purpose, D-081 A3; D-082 3.7: it freezes and suspends the change, never reverting it on one tap).
- D-059's remaining [CONFIRM]s (which signals count as other risk signals; lifting with two staff).
- Telnyx Number Lookup in Canada is still [CONFIRM]. D-081 C19 supersedes the reading that a first factor added later would go through support while the lookup is unconfirmed: it now needs the current PIN, and an unavailable lookup no longer refuses it.

## 4. How to run the session

1. Read, in this order (golden rule 2): CLAUDE.md, docs/ARCHITECTURE.md, docs/CONTRACTS.md, docs/SECURITY.md, docs/DECISIONS.md (all of it, notes included; D-021 to D-082 matter most here), services/auth-security-service/CLAUDE.md, docs/AUTH.md, docs/ALGORITHMS.md (§4, §7 to §10, §14 to §18, §20, §22 to §24), docs/RLS_POLICIES.md, docs/ENV.md, docs/THREAT_MODEL.md, docs/TESTING.md, docs/BUILD_PLAN.md step 6, docs/design/telnyx-assistant.md (sections 1, 3 and 7), docs/PENDING.md, services/api-gateway/CLAUDE.md, packages/contracts/src/rpc/auth-security-service.ts and define.ts, packages/sdk and its CLAUDE.md, templates/worker, and infra/CLAUDE.md for the database and bindings.
2. Write a short plan: files, tests, contracts touched. Stay inside services/auth-security-service (plus packages/contracts once a change is approved, its migrations, and the allow-list if a binding changes).
3. Tests first for everything that touches PINs, codes, links, sessions, blocks and factors.
4. Run `pnpm check`, `pnpm format:check` and `node scripts/check-bindings.mjs` before every commit.

**Reviews with Fable** (CLAUDE.md, "How to run a session" step 7, and "Claude Code model routing"):
- Before every commit, start a separate subagent with `model: "fable"`. Give it the staged diff (saved to a file) and the specs it must hold to (CLAUDE.md, the docs above, the owner's decisions). Never give it your own reasoning or conclusions, so the review is not anchored. Ask for findings only, ranked by severity, each with a file and line and a concrete failure scenario.
- Security-sensitive work (all of step 6) also gets a security pass with Mythos 5.2. If Mythos cannot be selected (it could not in the previous session), run a second Fable subagent as the security pass and say so in the commit. Ask it to hunt for authentication bypasses, token leaks, timing leaks, fail-open paths and weak cryptographic choices.
- Run them in parallel. Fix what you verify. The previous session also sent the reviewer the refreshed diff and asked it to re-check (resuming the same subagent so it kept its context) until nothing above Low was left; that is practice, not a CLAUDE.md rule. Anything outside the task, or touching money, PINs or auth beyond it, goes to the owner first.
- Use Fable as an advisor too, for design calls before coding (for example the argon2id parameters, the WebAuthn ceremony, or how the 72-hour factor clock is stored).
- The built-in `/code-review` and `/security-review` skills are a useful extra pass.
- The previous session also used a builder subagent for the code, with the reviews and the owner's questions kept in the main session; that kept the main context small.

**Recording decisions:** every owner answer goes into docs/DECISIONS.md as the next D-number, with the question, the answer quoted, the readings marked as readings, what it supersedes (and a note on each old entry), the docs it changes, and a status of Applied, Partly applied or Open. Protected docs (SECURITY, AUTH, RLS_POLICIES, ENV, THREAT_MODEL, ALGORITHMS) change only to match a logged decision (D-052). Update docs/PENDING.md when an item is done or found.

## 5. Concerns to keep in view

- **The shared Telnyx account (D-073 item 4, accepted).** Its other users can read every text Dovo sends, links and one-time codes included. D-076 and D-079 limit what that allows; the setup-link race is still open. The Telnyx key the owner pasted in a chat must be rotated; the new key goes on the Default cloud environment as a network secret for `api.telnyx.com` (not added yet). The greeting-only assistant waits for that key.
- **One-tap links accepted without a PIN:** the over-cap choice and "this wasn't me" (D-079), with a "Done. Not you?" text after the over-cap choice.
- **The gateway is not deployed.** On its first deploy, check the rule in services/api-gateway/CLAUDE.md: the gateway trusts `CF-Connecting-IP` only when `request.cf` is set, so the apps must forward the browser's request unchanged (a request an app builds itself is not counted per IP); check it for a service-binding call and for the admin portal's subrequest, confirm Turnstile's test hostname constant, and use a real Turnstile secret on staging. The Access key grace (old keys usable up to 70 minutes while Cloudflare's certs endpoint fails) is to be recorded in THREAT_MODEL with the owner's OK.
- **Time-sensitive:** pin cross-spawn to 7.1.0 on or after 2026-12-05 and remove its `.trivyignore` line before the waiver ends on 2026-12-07 (D-069). Remove the ws override once miniflare ships a fixed ws. Dependabot's update of wrangler (pinned at 4.165.0) to 4.168.0 failed on strict peer dependencies in a GitHub Actions run on 2026-12-02 (not recorded elsewhere in the repository); it needs a look, not an override.
- **The owner's own to-do list** (docs/PENDING.md, "For the owner"): the lawyer's approval of the legal drafts, the Google login method for Zero Trust, `ALERT_TO`, the 12 questions for Telnyx, and Meta's permission for the WhatsApp and Muse marks.

## 6. Practical notes

- The pre-commit hook runs gitleaks 8.30.1 and refuses to commit without it: install that exact version from its GitHub release (or set `GITLEAKS_BIN`). A made-up test value that looks like a key (a UUID named `*_AUTH_ID`, for example) can trip it; build test ids with the helpers instead.
- `pnpm-workspace.yaml` refuses package versions younger than 7 days and pins exact versions; security pins go in its `overrides` with a comment.
- `scripts/check-bindings.mjs` checks every Worker's bindings against infra/bindings/allow-list.json, whose changes need the owner's approval.
- Push only to the branch you were given; open no other pull request unless asked. Commit messages end with the attribution lines the session gives.
- Never put a key, token or personal email in the repository, a log or a commit; the owner's email is private.
