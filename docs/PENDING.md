# Pending: what is left from steps 3 and 4, and the Telnyx setup

One checklist of everything still open from the infrastructure step (3), the website step (4) and the Telnyx setup done since (D-072), so nothing gets lost between sessions. Tick an item when it is done, and say which commit or decision closed it. The owner's open questions stay in docs/OPEN_ITEMS.md and the non-code launch work in docs/LAUNCH.md; this file is the to-do list that ties them to the build.

Last updated: 2026-12-02. Staging: https://www-staging.heydovo.com.

## Where each step stands

| Step | State | What keeps it open |
|---|---|---|
| 3. Infrastructure (staging) | Built and live | A rehearsed restore; a test alert that reaches the owner; the admin portal's Zero Trust lock (waits for the Google login method's id) |
| 4. Design kit and website | Built and live on staging | The legal pages' approved text; WebKit and Firefox in CI; visual regression for the design kit's components; WAF and rate-limit rules for the public routes |

## For the owner

### Email and alerts (Cloudflare dashboard)
- [ ] Make sure these six Email Routing forwards to your inbox exist: `admin@`, `ops@`, `support@`, `privacy@` and `vendors@` (D-060, D-062, D-063), plus the new `security@heydovo.com` (D-067). Email → Email Routing → Routing rules; your inbox must be a verified destination address.
- [ ] Set the Worker secret `ALERT_TO` on `heydovo-ops-monitor-staging` to your inbox, the one verified in Email Routing (Workers & Pages → the Worker → Settings → Variables and Secrets → type Secret). Then tell Claude, who sends one test alert (D-064).

### Admin sign-in
- [ ] Create a Google account for `admin@heydovo.com` ("use my current email address instead") and turn on 2-Step Verification; if the Google OAuth app behind the login method is still "Testing", add `admin@heydovo.com` as a test user (D-063).
- [ ] In Cloudflare Zero Trust, add Google as a login method and send Claude its id; Claude then sets `access_google_idp_id` and applies Terraform (D-060).

### Staging logins and staff (step 6; do these in order, no rush: they matter once the gateway and the admin portal run on staging)
- [x] **Secure email change.** Supabase dashboard → Authentication → Sign In / Providers → Email: make sure "Secure email change" is on. (Checked by Claude on 2026-12-02 through the project's public settings: "Confirm email" is on and email is the only sign-in method; this one setting is not visible there. D-084 6a.) Done by the owner on 2026-12-02.
- [ ] **A Supabase account for each staff member**, on the staging project: Authentication → Users → "Add user" or "Invite". The email must be confirmed. Later, each person also sets up an authenticator app (two-step sign-in) on first login. For now, probably only your own.
- [ ] **The `STAFF_ROLES` secret** (D-083, D-084 item 4): GitHub → the repo → Settings → Environments → `staging-infra` → Add environment secret, named `STAFF_ROLES`. One line per person, `email,role`, for example `you@yourdomain.com,owner`. Roles: `owner` (everything), `support` (customer help), `finance` (refunds, payouts), `ops` (vendors, orders). At least one `owner`. No address ever goes into the repository.
- [ ] **Load it:** GitHub → Actions → the staff-records workflow (`staff-roles.yml`) → Run workflow. First in `plan` mode with the box ticked that you checked the Supabase email settings: it only shows counts (for example "1 owner to add") and changes nothing. If the counts are right, run it again in `apply` mode with the fingerprint the plan printed, and approve the run.
- [ ] **Delete the argon2id benchmark** (D-082 item 1; it is locked and harmless, but throwaway): Cloudflare dashboard → Workers & Pages → `heydovo-argon2-bench-staging` → delete it, then its custom domain `argon2-bench-staging.heydovo.com` and that DNS record. Then tell Claude, who removes its folder, job and route in a commit.
- [ ] **A staging PIN pepper** (D-082 item 4, D-085 item 2: staging's own, separate from production's): Cloudflare dashboard → Workers & Pages → `heydovo-auth-security-service-staging` → Settings → Variables and Secrets → Add → type **Secret**, name `PIN_PEPPER_V1`, value at least 32 random characters (for example the output of `openssl rand -base64 48`). Keep no copy anywhere else (it is never needed again; a lost pepper means everyone resets their PIN). If the Worker is not deployed yet, set it right after its first deploy; until it is set, the PIN pages answer "unavailable" and everything else works.

### Stripe (before step 12, the wallet; details in docs/design/stripe-plan.md)
- [ ] Decide the Connect setup: Accounts v2 **recipient** accounts with the Express dashboard and Stripe's embedded onboarding (Stripe's planner recommends it for separate charges and transfers).
- [ ] Choose one Stripe test account: "heydovo sandbox" (where the stored test key is from) or "heydovo" (the Stripe MCP sign-in).
- [ ] In the Stripe Dashboard: accept loss liability for connected accounts (Settings → Connect → platform profile); decide on Radar for Platforms.
- [ ] Tax, with the accountant: the normal GST/HST registration and provincial ones, product tax codes, and Canada's digital-platform-operator rules for small vendors.
- [ ] The prepaid wallet, with the lawyer: whether holding customers' balances needs registration under the Retail Payment Activities Act (Bank of Canada) and FINTRAC.
- [ ] Payout day, and the platform's own payout schedule.
- [ ] A restricted key for the wallet (docs/ENV.md rule 6), and roll the test secret key pasted in chat on 2026-12-02.

### Legal and company facts
- [ ] Lawyer reviews and approves the English drafts (the "Hey Dovo legal drafts for lawyer review" document in your claude.ai artifacts), then the French. Send the approved text of each page with its version and effective date (D-064, D-068). Until then every legal page says "Under legal review" and a production build fails.
- [ ] Fill the drafts' [OWNER] points: company legal name, mailing address, privacy officer, launch provinces, governing law.
- [ ] Confirm Dovo's public number. The staging number `+14375633122` is bought (D-072); `apps/website/src/config/site.ts` keeps its PLACEHOLDER until the channels work end to end. The RCS agent id and the WhatsApp number come with their registration (step 8), and the vendor sign-up address with the vendor portal (step 18).
- [ ] Accountant: whether the delivery and service fees are taxable and at what rate; Quebec's rates for the French example order (docs/ALGORITHMS.md §3).

### Brand permissions (Meta), before the live launch
- [ ] Ask Meta, in one request: may the WhatsApp logo appear on our website; may the Muse mark appear on our website; may the WhatsApp logo sit inside an outlined "Open WhatsApp" button (D-071). The launch gate blocks a production build until you confirm the WhatsApp logo (`whatsapp-mark-permission`), and the Muse mark once Muse is built (`muse-mark-permission`).

### Accounts and providers
- [ ] Supabase: turn on point-in-time recovery (Project settings → Add-ons), open the support ticket asking to limit supautils' extension list to the privileged role (D-059), and keep the dashboard login owner-only with 2FA (docs/LAUNCH.md).
- [ ] Telnyx: no call recording by default; transcript retention at its minimum (D-059).
- [ ] Telnyx: rotate the API key shared in the conversation (Telnyx portal → Account settings → API Keys: create a new key, delete the old one). The key reaches the whole shared account, so ask Telnyx whether a key can be limited to Hey Dovo's resources, or give Hey Dovo its own Telnyx account (docs/ENV.md rule 6). Give the new key to Claude only through the environment's credential form; it is later a Wrangler secret of the one service that calls Telnyx (D-072).
- [ ] Telnyx: add the new key on the Default cloud environment (its settings → network secrets: host `api.telnyx.com`, header `Authorization`, value `Bearer ` and the key), then tell Claude (D-075).
- [ ] Revoke the OpenAI API key you shared during the build. For new illustrations later, give Claude a fresh key through the environment's credential form, never in a message.

### Decisions still open
- [ ] DMARC policy: stay at `p=none` or move to `quarantine` then `reject` (docs/OPEN_ITEMS.md, "Email").
- [ ] A light-background version of the Hey Dovo logo (D-065).
- [ ] Real photographs of partner stores to replace the generated ones (D-070).
- [ ] Launch cities; whether Hey Dovo gets a Google Business Profile; city pages and a `/faq` page (docs/design/website/seo-aeo.md, D-065 "Open").
- [ ] Cloudflare Web Analytics on the live site (the cookieless beacon is off until its site tag is set) and the privacy review of analytics consent under Quebec's Law 25 (apps/website/CLAUDE.md).

### Right after the website is live (docs/LAUNCH.md)
- [ ] The day the public site is live with its approved legal pages, start every provider approval: Telnyx RCS agent (Google brand verification) and SMS sender registration, WhatsApp business verification and templates, Telnyx Voice AI and Number Lookup, Stripe activation and Connect, Uber Direct production access, Supabase production. They take weeks and later steps wait on them; keep their dates and status in docs/LAUNCH.md.

## For Claude (engineering)

### Telnyx (D-072)
- [x] The redesign: docs/design/telnyx-assistant.md, rewritten for Telnyx's omnichannel pattern (D-077). Approved with its eight new rules (D-078); aligning the docs it changes is the item below.
- [ ] The greeting-only assistant (D-075): once the owner has added the new Telnyx key on the Default cloud environment (a network secret for `api.telnyx.com`), Claude creates `heydovo-staging-greeting` with a script through the Telnyx API, with the instructions in docs/design/telnyx-assistant.md section 4, checks its settings, attaches it to `+14375633122` (profile `heydovo-staging`, id `4001a234-63ae-4013-bba4-0ed6ff2d871c`) and tests STOP, HELP, ARRET / ARRÊT and AIDE. Step 8 detaches and deletes it (D-077).
- [ ] The voice assistant with tools (step 21): only once its tools and their checks are built and tested (D-072, D-075, D-078), from code, not by hand in the portal. Nothing else is created in the shared Telnyx account without the owner's OK; the provider registrations are the owner's (above, and docs/LAUNCH.md).
- [x] Owner: approve docs/design/telnyx-assistant.md and its eight new rules (D-078).
- [ ] Owner: send Telnyx the design's 12 questions (section 8).
- [x] Claude: align the docs listed in D-078 with D-074 to D-078 (protected ones under D-052). Done in commit d73a84f; the questions it left open for the owner are below, each marked [CONFIRM] in the docs.
- [ ] Owner: the open questions from that alignment (each is a [CONFIRM] in the docs named):
  - [x] **Reset factors (D-076):** answered by D-081 (C1 to C5); the WebAuthn library (B2) gets its final OK once its checks are met (D-082 item 2).
  - [x] **D-079's open points:** answered by D-081 (C6, C14, C15, C16).
  - **One-tap links:** D-081 answered the cap (C13), the resent `not_me` link (C12), who asks for the vendor, paid-cancellation and over-cap links (C10), `actor.via` (C10) and the step-up hour (C11). Still open: whether unattested callers get the typed-secret link; the paid-cancellation link's lifetime; the link purpose for a new one-time code after one is typed (docs/THREAT_MODEL.md, docs/ALGORITHMS.md §8, §14, §17, §18, docs/CONTRACTS.md). D-079 answered whether the one-tap links get a step: a PIN on the paid cancellation only.
  - **Orders:** whether a final trades price within the held amount needs the secure page; whether a lone "cancel" during the over-cap choice, where it is not an opt-out, cancels or resends the link; what protects an SMS accept if the courier is later booked at acceptance (docs/ALGORITHMS.md §3, §4, §19).
  - **The kill switch and budgets:** the reply-filter threshold and whether only verified numbers count (docs/ALGORITHMS.md §23); whether vendor short forms parsed in code still act while it is on (services/agent-orchestrator/CLAUDE.md); budget values in code or settings (docs/ENV.md); production's budget (docs/SECURITY.md, D-078 rule 2).
  - **Other:** who transcribes voice notes now that OpenAI is for search only (docs/CONVERSATION.md §1, docs/ALGORITHMS.md §23); whether the vendor portal's "text commands paused" card stays (docs/design/VENDOR_PORTAL.md); (answered by D-081 C7: the `coded_lock` block kind and the `vendor.code_reprompt`, `vendor.wrong_code` and `vendor.sms_locked` templates go); the gateway's acknowledge-then-store order (docs/ALGORITHMS.md §15, step 8).
- [ ] Claude (infra session): update the AI Gateway descriptions in infra/terraform/modules/platform/ai.tf and outputs.tf (they still name agent-orchestrator's binding; AI Gateway now serves search embeddings, D-077).
- [x] Owner: D-076's open points: answered by D-081 (C1 to C5).

### Step 6 (auth-security, D-081, D-082)
- [x] Owner: the step 6 answers (contract changes, dependencies, open questions): D-081, posted on pull request #5; logged and the docs aligned.
- [ ] Claude: the argon2id benchmark on staging (D-082 item 1), being built: a throwaway Worker deployed only by `deploy-staging.yml`, locked from the public, no bindings or real pepper, benchmarking `@phi-ag/argon2` 0.6.4 and confirming `node:crypto` argon2 is absent on Workers (m=19456 KiB, t=2, p=1); CPU read from Workers Logs, memory-limit errors watched; results posted on pull request #5; the Worker, its custom domain, DNS record, folder and allow-list entry removed the same day. (`@noble/hashes` is out, D-082 item 2.)
- [ ] Claude: `@simplewebauthn/server` 14.1.0: the register-and-assert test in workerd is done; still to post on pull request #5 its transitive dependencies (each exact-pinned and at least 7 days old) and a passing Trivy run (D-081 B2, D-082 item 2).
- [x] Owner: the final OK on `@phi-ag/argon2` 0.6.4 (D-085 item 1: the staging benchmark at about 51 ms of CPU per hash at worst, 0 errors); the pepper as Worker secrets (D-085 item 2); `WalletApi` and `OrderBookingApi` on the allow-list (D-085 item 3); a phone before a PIN (D-085 item 4); the 90-day rule counting orders and payments, from steps 12 and 13 (D-085 item 5).
- [ ] Owner: the final OK on `@simplewebauthn/server` 14.1.0 once its checks are met, any High or Critical finding coming back to the owner (D-082 item 2); passkeys are built only after it.
- [x] Claude: slice 2 (the PIN, D-085), built and reviewed: argon2id with its safeguards (the `.wasm` SHA-256, the reference vectors, the stored regression vector), `setPin` and `verifyPin` on the secure-page entrypoint, `redeemApproval` on `WalletApi` and `getSpendAllowance` on `OrderBookingApi`, migration 0008 (`pins`, `pin_approvals`) with its pgTAP file, events written to the outbox (not sent until the publisher is built). Stand-ins: the reset's second factor (never passes, so no PIN reset yet) and the SIM lookup (step 8).
- [x] Claude: slice 3 (link creation, one-time codes, freezes), built, not deployed: `createSecureLink` on `WalletApi` and `OrderBookingApi`, `startOtp` / `verifyOtp` / `freeze` / `unfreeze` on the secure-page entrypoint, `liftBlock` on the admin one, migration 0009 (`otp_challenges`, `security_events`, link and block columns) with pgTAP 09 (written, not run here: no Docker). No contract change. Stand-ins: no code sender (`noOtpSender`, step 8), no staff approvals (`noStaffApprovals`, so staff cannot lift a freeze yet). services/auth-security-service/CLAUDE.md, "Built (step 6, slice 3)".
- [x] Owner: slice 3's open points (D-087): staff approvals next; a server-recorded identity check; staff may lift a SIM-change block early with the check and a second staff member (built in lift-rules); `pay_link` and `privacy` 30 minutes (built).
- [ ] Owner: still [CONFIRM] after D-087: D-081 C13's daily total across purposes ("about 10"); whether D-082 3.11's 10 is that total or a separate recovery total, and whether a refused request counts (built: 10 recovery links a day, only links created count); the link cap's reach (only agent-orchestrator's links count); refusing new `topup` links while Frozen; wrong PINs on the unfreeze page locking a frozen account (staff approvals now exist, slice 4, so two staff can lift it); "recently" for the recorded identity check (read as 30 minutes); staging's `SECURE_LINK_BASE_URL` (the staging secure-pages host).
- [ ] Owner: two one-time code limits found by the slice 3 security re-check [CONFIRM]: code starvation (anyone holding a live link can send three codes, cancelling the customer's open one and using up the number's 3 sends per 15 minutes; the vendor phone path will reach the same limit) and no wrong-code limit across challenges (about 1,440 guesses a day per number for someone holding a link but not the texts; §9 sets none). services/auth-security-service/CLAUDE.md, "Known limits".
- [ ] Owner: new guarded entrypoint rows on infra/bindings/allow-list.json for auth-security's other callers, each with only its own methods: agent-orchestrator (`createSecureLink` for `setup`, `privacy`, `not_me`, `clients`, `unfreeze`; `startPinReset`; `freeze` by button token; `getCommandPolicy`; `recordCommandSignal`), notification-service (`createSecureLink` for `not_me`), mcp-connector-service (`createSecureLink` for `muse_link`; `checkSecretExposure`), vendor-service (`startOtp` / `verifyOtp` for `vendor_staff_phone`; the pause link once A1 is built). Until then those paths are built and on no entrypoint.
- [ ] Owner: staging's `OTP_PEPPER` secret (its own, as the PIN pepper; docs/ENV.md), before one-time codes run on staging (they also wait for messaging-gateway, step 8).
- [x] Claude: slice 4 (staff approvals, D-087 item 1), built, not deployed: `approveStaffAction` on the admin entrypoint (owner, finance, support; 2FA within 10 minutes; 24 hours, single use, only the id's hash stored), `redeemStaffApprovals` on `WalletApi` (the $100 threshold and the $500 per-staff solo cap, D-026), and `liftBlock` redeeming a second staff member's approval (never the lifter's own), so two staff can lift a freeze. Migration 0010 (`staff_approvals`) with pgTAP 10 (written, not run here: no Docker). No contract or allow-list change. The SIM-change block still cannot be lifted early (it waits for the recorded identity check). services/auth-security-service/CLAUDE.md, "Built (step 6, slice 4)".
- [x] Owner: slice 4's open points (D-088): above the threshold, and for a wallet closing or chargeback evidence, two approvers with at least one finance or owner; a same-key repeat of `approveStaffAction` refused (the first id stays valid); `liftBlock` needs a fresh 2FA (contract flag and service check). Built, with the review fixes (a re-freeze voids open lift approvals, rows locked in id order, the redeem key bound to its ids, the amount ceiling at the contract's maximum, no lift approval minted for a block that cannot use one).
- [ ] Owner: still [CONFIRM] after D-088: reaching the $500 daily solo cap exactly is allowed (built; one cent more needs a second approver, D-026 says "above it"); `liftBlock` trusting `identityCheck.passed` for freezes until the recorded check exists (D-087 item 2).
- [ ] Claude, next (D-087 item 2): the identity check (D-081 C1) recorded by auth-security, with `liftBlock` taking its recorded check id (a contract change), which also lets staff lift a SIM-change block early (D-087 item 3). After those: the freeze button-token path (Q6, step 8); `verifyStepUp` (from a `privacy` link's `otp_verified_at`); the dead-link page's fresh `not_me` link (D-082 3.4); a step-up hour voiding earlier links (D-081 C11).
- [ ] Owner: D-085's "Also open" [CONFIRM]s: the stand-in list of common PINs (110 in services/auth-security-service/src/pin-rules.ts) to be replaced by a published list you approve; whether the 24-hour post-reset cap's clock runs while an `inactive_reset` block holds the wallet (today it does).
- [ ] Step 12 (wallet-payments-service): `redeemApproval` answers no to a retry with the same key after a freeze, a lock or a PIN reset (a deliberate exception to docs/ALGORITHMS.md §8's retry rule, services/auth-security-service/CLAUDE.md), so the wallet consults its own idempotency record for a hold it already placed before asking auth-security again.
- [ ] Step 12 (wallet-payments-service): the same for `redeemStaffApprovals`: a retry with the same key and ids answers no once an approver has lost an approving role (removed, or now ops), so the wallet consults its own idempotency record for a refund, closing or evidence it already acted on before asking again; and the key is bound to its ids (another set of ids under it is IDEMPOTENCY_KEY_REUSED).
- [ ] Step 19 (admin-service): "never approve your own refund" is enforced there (auth-security cannot know who asked for a refund), or the contract carries the requester for auth-security to check [CONFIRM owner, D-088 readings].
- [ ] Claude: the outbox publisher for auth-security, which must purge sent rows (they hold `pin.verified`'s approval id) before staging holds real PINs.
- [ ] Claude: the first slice of step 6 (D-082 item 4), being built: `resolveLink`, the three session checks and the blocks they read; then the gateway to `api-staging.heydovo.com` with Cloudflare Access in front; staging's own pepper, separate from production's; one-time codes with no sender until step 8, a test double in integration tests, and no endpoint or log ever returning a code.
- [ ] Owner: whether staff may lift the 72-hour support-reset block early (D-081 readings) [CONFIRM]; what Stripe returns as the last 4 for Apple Pay (D-081 C1) [CONFIRM Stripe].
- [ ] Owner: D-082's readings [CONFIRM]s: where the previous PIN hash (3.3) is stored, set with the step 6 migrations; the cap's reach (3.11): whether the shared daily total of 10 is D-081 C13's total across all purposes or a separate total for the three recovery purposes, and whether a request that creates no link counts; the emailed code's lock across challenges (3.6): its threshold and length, since §9 defines none.
- [x] Owner: the twelve points the independent reviews found in D-081's answers (docs/DECISIONS.md D-081, "Open, found by the independent reviews"): (1) a time limit on the setup link's "Not me" and an identity check before its wipe (Critical in the security pass); (2) the name-and-address fallback, which a Telnyx account user can pass; (3) which freeze the new "Not you?" alerts set, and keeping the previous PIN to revert; (4) a resent `not_me` link voiding the system alert's own link, with the cap; (5) the identity check's edges (refund-only balances, what the 3 tries count per); (6) the emailed code's limits; (7) the undo link's lifetime and the old-address copy; (8) a passkey added with the emailed code; (9) button tokens issued before a step-up hour; (10) whether the texted code stays at unfreezing with a passkey; (11) whether recovery links count toward the cap's daily total; (12) what voids a pending PIN. Answered by D-082 item 3 (3.1 to 3.12, 2026-12-02), and the docs aligned.
- [ ] Owner: the contract surface D-081 implies beyond A1 to A5, asked first at step 6: the email-confirm link purpose, the support-reset block kind, the staff-only freezes, the purpose of the page that adds a factor, and the identity check's wallet-payments-service and admin-service paths.
- [ ] Later sessions: notification-service's private emailed-code method (D-081 C8); order-booking and vendor-service asking for the one-tap links (D-081 C10); wallet-payments-service and admin-service for the identity check (D-081 C1); user-service's CLAUDE.md (the email factor and support's check, D-081); the root `tests/integration` package for the gateway-to-auth-security test (D-081 C18).
- [x] Slice 1 (D-082 item 4): resolveLink, the three session checks and the blocks they read, with migration 0006 (commit 34aca47).
- [x] Owner: slice 1's open points: D-083 (the vendor's status from an event-fed cache, a vendor selector, live sessions checked with Supabase, staff records on staging from a secret).
- [x] Owner: D-083's open points: D-084 (live sessions fail closed, roles at two vendors from `vendor_staff_index`, the staff idle limit in `verifyStaffSession`, the staff-records workflow's mapping, plan-then-apply and stops, new vendors in the status cache through `vendor.applied`); recorded, and the 70-minute JWKS and Access-key grace recorded in docs/THREAT_MODEL.md (D-084 item 6b).
- [x] Claude: slice 1b (D-083, D-084), built: the live-session check (fails closed, applicants included, D-084 item 1), the staff 30-minute idle limit (D-084 item 3), the vendor selector in packages/contracts (D-084 item 2), the vendor status cache table, the staff-records workflow (D-084 item 4).
- [x] Owner: the staging `SUPABASE_PUBLISHABLE_KEY` for auth-security: given on 2026-12-02 and checked against the staging project (HTTP 200); added to the staging config with slice 2.
- [ ] Claude: test on staging that Supabase refuses a revoked session (sign out, then the old token through the live-session check).
- [ ] Claude: schedule the idle-session retention function (rows older than the idle limit removed, D-084 reading 3).
- [ ] Owner: the two [CONFIRM]s on the staff-records workflow (infra/CLAUDE.md, D-084 reading 4): whether to verify the 6a tick box by reading Supabase's auth settings through the Management API (a new outbound call), and whether the workflow should update a stored email that differs from the sign-in's.
- [x] Owner: "Secure email change" on in Supabase (the rest of D-084 6a was checked on 2026-12-02: "Confirm email" on, email the only sign-in method); see "For the owner", "Staging logins and staff". Done by the owner on 2026-12-02: D-084 6a is complete.
- [ ] Claude (infra session): wire the ops alert for `live_session_check_failed` (auth-security logs each failure of the live-session call at error under that event name; D-084 item 1 and readings).
- [ ] Step 9: auth-security consumes `vendor.applied` and `vendor.status_changed` into the status cache (in order; an unknown vendor never defaulted to `applied`, D-084 item 5); AUTH.md §3's `vendor.apply` writing `vendor_role` aligned with roles from `vendor_staff_index` (D-084 item 2).

### Step 5 (api-gateway, D-080)
- [ ] Deploy the gateway to `api-staging.heydovo.com` once auth-security (step 6) exists, with a real Turnstile secret, the staging `ACCESS_*` values and `ALLOWED_ORIGINS`, and WAF rules; on that first deploy, check the rule in services/api-gateway/CLAUDE.md (the gateway trusts `CF-Connecting-IP` only when `request.cf` is set, so the apps forward the browser's request unchanged) for a service-binding call and for the admin portal's subrequest, and confirm Turnstile's test hostname constant.
- [ ] Owed to step 6 (auth-security): the session checks the gateway calls (`verifyVendorSession`, `verifyApplicantSession`, `verifyStaffSession` on the right web entrypoints), the staff email taken from the staff record the owner's invite wrote, the AUTH.md §8 matrix cells only auth-security can prove, and `startOtp`'s purpose matching the link (services/api-gateway/CLAUDE.md). `startOtp`'s purpose is checked against the link since slice 3 (test/otp.test.ts); the cross-service proof waits for the root `tests/integration` package (D-081 C18).
- [ ] Owed to the sdk: passing `attemptsLeft` on `OTP_INCORRECT` through to the page (an sdk change, with the owner's OK).
- [x] Owner: recording in docs/THREAT_MODEL.md the Access key grace (old keys usable up to 70 minutes while Cloudflare's certs endpoint fails): approved and recorded (D-084 item 6b).
- [ ] Owner: recording in docs/THREAT_MODEL.md the apps' rule to forward the browser's request unchanged.

### Step 3
- [ ] Send the test alert once `ALERT_TO` is set: an unused `https://alert-test.heydovo.com/health` added to ops-monitor's staging `HEALTH_URLS` for one deploy, then removed; done when the owner confirms the email arrived (D-064).
- [ ] Rehearse one restore in staging and record it (infra/runbooks/restore.md).
- [ ] Create the admin portal's Access application once the Google login method id arrives (`access_google_idp_id` in infra/terraform/envs/staging/main.tf, then a Terraform apply).
- [ ] On or after 2026-12-05: pin cross-spawn to 7.1.0, remove its `.trivyignore` line (D-069). A reminder is scheduled for 2026-12-05; the waiver ends on 2026-12-07 either way.

### Step 4
- [ ] CI: run the website's Playwright suite on Chromium, WebKit and Firefox at 390 and 1440 px (a job in `.github/workflows/ci.yml` that installs the browsers for @playwright/test 1.63.0); fix what WebKit and Firefox turn up.
- [ ] Add `security` to `forwarded_addresses` in infra/terraform/modules/platform/email.tf and its test, and to infra/CLAUDE.md's list (D-067, "Docs still to align").
- [ ] Visual regression and axe tests per shared component in packages/ui (packages/ui/CLAUDE.md); today they are covered only through the website's pages.
- [ ] WAF and rate-limit rules for the website's public routes on `www-staging.heydovo.com` (`/start` especially), in Terraform (D-060, infra/CLAUDE.md).
- [ ] When the approved legal text arrives: put it in `apps/website/src/content/legal`, with each page's version and effective date matching what user-service records as consent.

### At the production cut-over (step 23, not before)
- [ ] The apex redirect (`heydovo.com` → `www`), and the same WAF and rate-limit rules for `www.heydovo.com`. Not before: `heydovo.com` still serves the owner's current landing page.
- [ ] A production Wrangler environment for the website, with its own Analytics Engine dataset (staging and production share `heydovo_start_events` today).
- [ ] Hyperdrive verifying Supabase's certificate (`sslmode = verify-full` with the CA uploaded; infra/CLAUDE.md).
- [ ] Each launch-gate claim in `apps/website/src/config/launch.ts` turned `ready` only when its build step works end to end on staging.

### Later steps (recorded so they are not lost)
- [ ] D-059's "To build" items in packages/contracts and the sdk (the SIM-change setting, the French silent synonyms, the STOP confirmation wording, the chargeback pause, the sdk guards), each with the owner's OK for the contract change, at the steps that need them.
