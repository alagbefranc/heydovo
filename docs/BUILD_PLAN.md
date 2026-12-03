# Hey Dovo — Build plan for Claude Code

Build in this order. One step = one or more sessions in ONE folder. Start Claude Code inside the folder named, then paste the prompt. In a cloud session, which always opens at the repo root, name the folder in your first message instead; Claude reads that folder's `CLAUDE.md` before anything else. Do not start a step until the previous step's acceptance checks pass in CI.

Every prompt below assumes this standard opening, which you can paste first:

> Read `CLAUDE.md`, `docs/ARCHITECTURE.md`, `docs/CONTRACTS.md` and this folder's `CLAUDE.md`, plus any doc it references. Work only in this folder (and `packages/contracts` if a contract must change — ask first). Give me a plan before writing code. Write tests in the same session. Stop and ask about anything marked [CONFIRM] or unclear.

Each prompt has two parts: the main build, and "Also in this step", which lists the items added on 2026-11-27. Both parts are in scope, and "Done when" covers both. The design behind the added items is in docs/ALGORITHMS.md §17–24 and each folder's "Added scope".

## Building against things that do not exist yet
The order keeps direct (RPC) calls pointing at services from earlier steps wherever possible. A few things still point forward:
- api-gateway routes to every service;
- every service reads settings, flags and launch regions that admin-service will own (read them from the KV cache, which infra seeds with the defaults in docs/ALGORITHMS.md);
- events arrive from services built later;
- staff approvals are checked by auth-security from step 12 on, but the admin portal that creates them arrives in step 19;
- auth-security looks up a sender through user-service for the secret-exposure check, and a number's SIM-change status through messaging-gateway.

In those cases, build and test against the typed fakes in `packages/sdk`, and list them under "Fakes in use" in the folder's `CLAUDE.md`. The later step is not done until it has replaced those fakes with real integration tests.

## In every service step
These apply to each service without being repeated below:
- Low friction first (root CLAUDE.md, "Product principle"): a step that adds a code, a confirmation or a link must say why.
- Each calling Worker gets its own entry point. wallet-payments-service and auth-security-service follow their allowed-caller tables, and the CI check of bindings and Queue producers must pass.
- An erasure consumer and a daily retention job for the personal data the service holds, both tested (docs/ALGORITHMS.md §22).
- English and French for every message the step adds, as template keys in `packages/contracts`.
- Any new door for a person's words uses the shared masking module (docs/ALGORITHMS.md §23).
- Check the step against docs/SYSTEM_DESIGN.md: for each of its 19 points that applies, say how it is handled, or why it does not apply.
- Follow docs/DECISIONS.md: a decision there wins over an older doc that has not been updated yet.

## The launch track
Work that is not code (legal drafts, provider approvals, tax and privacy sign-offs, accounts, monitoring, backups) is in docs/LAUNCH.md, with an owner and a start point for each. Two of them gate steps here: the legal drafts before step 4, and starting the provider approvals right after it.

---

### Step 0 — Repo foundation (root)
> Set up the monorepo: pnpm workspaces + Turborepo, TypeScript strict, `packages/config` (ESLint, Prettier, Vitest, Playwright), empty workspace packages for every folder in the repo map, a Worker template (Hono or plain fetch handler + WorkerEntrypoint RPC, health route, structured logging with correlationId, zod validation helper), and GitHub Actions running typecheck, lint, unit tests, Semgrep, gitleaks, Trivy/Snyk with the CVSS gates from docs/TESTING.md. Keep the provided `.gitignore` and `*.example` env files; add a gitleaks pre-commit hook and start-up env validation (zod) in the Worker template per docs/ENV.md. Pin GitHub Actions to commit SHAs. No business logic.
**Done when:** CI is green on an empty build; the Worker template deploys to dev with `/health` (dev moves to staging at step 3, D-053).

### Step 1 — `packages/contracts`
> Create zod schemas for the event envelope, every event and RPC method listed in docs/CONTRACTS.md, the agent tool schemas, common types (Money, E164, Ids, Address, Point, Error), and the EN/FR template keys from docs/CONVERSATION.md. Add valid/invalid fixture tests for each.
>
> Also in this step:
> - Everything under "Added contracts" in docs/CONTRACTS.md, including `closeWallet` (goes at step 12, D-089), `getVendorStatement`, `getCheckoutUrl`, staff approvals, blocks and the review, erasure and chargeback events.
> - Mark every RPC method `internal` or `web-facing`.
> - `actor.via` on vendor actions.
> - The vendor templates, each in a rich form (buttons) and a complete plain-text form that states the typed reply, and English and French copy for every new customer and vendor flow.

**Done when:** 100% schema tests pass; types exported; every method is marked internal or web-facing; every template key has English and French, and every vendor template has both forms.

**Contract changes from D-074 to D-078** (docs/design/telnyx-assistant.md section 7). Each is versioned and backward compatible, asked first, and made in packages/contracts at the step that builds it, with the owner's OK (CLAUDE.md, "Ask before you"):
- the model relay method on messaging-gateway, with agent-orchestrator as its only caller (D-078; step 8);
- link purposes for the vendor's one-tap action (ready on a delivery order, pause), a cancellation that costs money and the over-cap choice (D-074; steps 6 and 14);
- the voice tool set: no argument names a person, amount, hash, link, idempotency key, PIN or code, and results are statuses, never a link (D-078; step 21); `report_not_me`, which only resends the alert's link (D-078; step 16);
- templates lose their code wording: `security.was_this_you` on SMS, `vendor.stepup_code_required`, and the ready and pause messages to vendors, which carry the one-tap link instead (D-074); `getStepUpCode`, `codeMaxTries` and `freeze`'s code go (D-074; step 6);
- passkey registration and assertion, the emailed code and the support path for a PIN reset (D-076; steps 6 and 14).

### Step 2 — `packages/sdk`
> Build typed RPC clients, REST clients, the Queue event publisher (envelope + idempotency), retry rules (idempotent only), error mapping, a typed fake for every client (used by steps that build ahead of a dependency), and the shared `guards` module (confirmation guard preconditions, the consent fast path for buttons and obvious approval words in EN/FR, and the verdict schema for agent-orchestrator's isolated classifier, docs/CONVERSATION.md §3 and D-041) with exhaustive tests.
>
> Also in this step:
> - `guards`: forgiving matching for vendor commands and reply codes (docs/ALGORITHMS.md §17) and the cancel guard. (Reply codes were later replaced by links, D-074; the code format still serves pickup codes.)
> - `masking`: the rules and decision table of docs/ALGORITHMS.md §15 as one shared module, with spoken-digit normalisation in English and French (§23).
> - The `checkSecretExposure` client never retries and never attaches its arguments to errors, logs or traces.
> - An outbox: a service writes the event in the same database transaction as the state change, and a publisher sends it to the Queue afterwards, so a crash can never lose an event (docs/SYSTEM_DESIGN.md, point 18).
> - A circuit breaker for provider calls (Stripe, Telnyx, Uber Direct, OpenAI, maps): after repeated failures, stop calling for a short time and take the caller's documented fallback; timeouts on every external call.

**Done when:** every client, fake and guard has tests, including the fast-path allow/deny lists ("yes but make it 3" must not pass), the vendor command tables (case, accents, spacing, code before or after the word, code alone, French words, mistyped codes that re-prompt and never count, ordinary words and times that are never codes) and every row of the §15 decision table. (Since D-074 the code cases apply to the pickup code only: reply codes were replaced by links.)

### Step 3 — `infra` (staging)
> Write Terraform for Cloudflare and Supabase as described in infra/CLAUDE.md for staging only (no hosted dev environment, D-053). Schemas, owner + runtime roles per service (runtime roles NOBYPASSRLS), the `ctx` helper schema and RLS baseline from docs/RLS_POLICIES.md, extensions, Queues + DLQs, KV (seeded with the default settings), R2, Hyperdrive (one config per service role, query caching off, created by the role-password job, D-054), AI Gateway, DNS/email records, hostnames and Worker routes for heydovo.com, the service-binding allow-list with its CI check, WAF/rate limits, Zero Trust app for admin. Checkov clean.
>
> Also in this step:
> - The allow-list and its CI check cover Queue producers as well as service bindings, for wallet-payments-service and auth-security-service, entrypoint by entrypoint.
> - No role passwords or other secrets in Terraform state, plan output or CI logs: a rotation job outside Terraform sets them, state is remote, encrypted and locked, and CI scans plan output (docs/SECURITY.md, Infrastructure).
> - Monitoring baseline and alerts, uptime checks on every `/health`, log retention of 90 days at most.
> - Backups: point-in-time recovery (approved, D-059), a nightly copy of the R2 `docs` and `evidence` buckets to a backup bucket whose copies expire at the retention period (24 months for dispute evidence [CONFIRM with the lawyer], D-060), erasure deleting from both (R2 has no versioning, D-059), and one rehearsed restore in staging.
> - Rotation runbooks for database role passwords and provider tokens.
> - Terraform as modules with per-environment variables, and GitHub environments staging and prod (staging's are `dev` for Worker deploys and `staging-infra`, D-055), so production in step 23 is a new workspace, not new code.
> - Move the deploy workflow and the Worker template from `dev` to `staging` and remove the old dev Worker (D-053).

**Done when:** `terraform plan` is clean and applied to staging; each runtime role can only see its own schema, cannot bypass RLS, and gets zero rows without context (tested); the CI check fails on an unlisted binding and on an unlisted Queue producer (tested); state and plan output contain no secrets (scanned); a restore has been rehearsed in staging; a test alert reaches the on-call contact.

**Before step 4:** the legal drafts are updated with the 2026-11-27 decisions and approved (docs/LAUNCH.md). The website cannot ship placeholder legal pages.

### Step 4 — `packages/ui` + `apps/website`
> First import the Figma tokens into an Astryx theme in packages/ui [needs Figma link] and build the base components. Then build apps/website as described in its CLAUDE.md: landing page, `/start`, the legal pages from the approved drafts, `security.txt`, EN/FR. If a landing page already exists, bring it in instead of designing a new one [CONFIRM where it lives].
>
> Also in this step:
> - Each legal page shows its version and effective date, and those versions are the ones user-service will record as consent.

**Done when:** Playwright + axe pass for every page (mobile + desktop, EN/FR); `/start` opens the right link per device; `security.txt` is valid; the site is live on staging (D-053); the legal pages carry the approved text and versions.

**Right after step 4:** start every provider approval in docs/LAUNCH.md the day the site is live (RCS, SMS sender, WhatsApp verification and templates, Stripe, Uber Direct, Supabase production). They take weeks and later steps wait on them.

### Step 5 — `services/api-gateway`
> Build the gateway Worker: session checks (vendor and staff JWTs through auth-security, secure-page requests by link token), the `/api/<service>/<action>` routing table as an explicit allow-list of the methods `packages/contracts` marks as web-facing, zod body validation, rate limits (stricter on auth, PIN, OTP and payment routes), correlationId, CORS for our app origins only, security headers and the standard error shape. No business logic and no database. Services that do not exist yet are sdk fakes.
>
> Also in this step:
> - A session token is forwarded only to auth-security and to the wallet's proof-based methods, never to any other service.
> - Routes for the `not_me`, `muse_link` and `clients` pages.

**Done when:** routing, authz matrix, rate limits and error shape tested; a test proves no internal method is routable and no other service ever receives a session token.

### Step 6 — `services/auth-security-service`
> Implement OTP, PIN (peppered argon2id, weak-PIN rules, lockout, reset + cooldown), secure links with one-time PIN approvals, the spending hold after a PIN reset, one-tap action links for the vendor actions that cost money or stop the store (D-074), staff/vendor session checks (JWKS, AAL2, app_metadata roles), re-verification and the secret-exposure check, exactly per docs/AUTH.md, docs/ALGORITHMS.md §7–9, §14 and §15 and docs/SECURITY.md. Tests first, including the access-matrix tests.
>
> Also in this step:
> - The allowed-caller table in this folder's CLAUDE.md, one entrypoint per caller.
> - Vendor action links and button tokens, voided when the step ends by any door; the per-number command state (docs/ALGORITHMS.md §17): during a step-up hour, vendor actions from that number work only in the vendor portal (D-074). Reply, alert and step-up codes are not built (D-074); one-time codes stay texted and are typed only on our page or the dashboard (D-075).
> - Every block in docs/ALGORITHMS.md §18: "this wasn't me" freeze (from the alert's link, or a button whose reply reaches our code; no typed alert code, D-074), `liftBlock` with the staff session as proof, the cap that cannot be lifted.
> - A PIN reset needs a second factor that never goes through Telnyx (D-076): the passkey saved at account setup (D-079; WebAuthn; auth-security keeps the public key and the secure page checks it), or else a code emailed to a confirmed email (sent by notification-service through Cloudflare). With neither, no new PIN is set until support has checked the person's identity, and the old PIN stays. D-004's cooldown and the SIM-change check still apply. The WebAuthn library (`@simplewebauthn/server` 14.1.0) and the argon2id implementation wait for the owner's final OK after their checks (D-081 B), so PIN hashing and passkeys are built after it. Adding, changing or removing the email or passkey follows D-079 and D-081 (docs/ALGORITHMS.md §7: the existing factor, or with neither the current PIN, a SIM-change lookup when available and 72 hours the person can cancel), and the paid-cancellation link checks the PIN (D-079). D-081 answers D-076's and D-079's open points (C1 to C6, C14 to C16) and approves the contract changes (A); the points its reviews found, and the contract surface beyond A, are asked before they are built [CONFIRM, docs/DECISIONS.md D-081].
> - Staff approvals: `approveStaffAction` and `redeemStaffApprovals` (docs/ALGORITHMS.md §20).
> - Meta Muse linking rules (docs/ALGORITHMS.md §24) and `pepper_version` for pepper rotation.
> - "Fakes in use" lists user-service's lookup (until step 7) and messaging-gateway's `lookupNumber` (until step 8).

**Done when:** all security tests in its CLAUDE.md pass, including every row of the caller table, the command table and the block table; argon2id parameters benchmarked within Workers limits; both fakes are listed; a vendor action link works once, only for its order and action, and never after the order moves on; no typed alert or step-up code is accepted anywhere; a PIN reset works with the passkey and with a confirmed email's code, and waits for support with neither.

### Step 7 — `services/user-service`
> Build customer accounts as described in this folder's CLAUDE.md: pending users, profile, addresses (geocoding and the served-area check against launch regions), consents with versions, onboarding progress (docs/ALGORITHMS.md §10), the verified condition, WhatsApp BSUID linking, data export and account closing.
>
> Also in this step:
> - Erasure coordination: `user.closed`, tracking every service's `privacy.erasure_completed`, overdue review items, legal holds, the 30-day deadline (docs/ALGORITHMS.md §22).
> - Closing an account uses `wallet.closeWallet` with the owner's link token as proof (until step 12: with no wallet, D-089, closing an account needs no open orders or card holds, docs/ALGORITHMS.md §22).
> - No address or profile changes while the account is Frozen.

**Done when:** onboarding states, verified condition, served-area check, consent, export and close-account tested; erasure is tracked to completion and flagged when overdue; auth-security's user lookup fake replaced.

### Step 8 — `services/messaging-gateway`
> Telnyx adapters: RCS (with SMS/MMS fallback), SMS, WhatsApp (24 h window + templates), inbound and status webhooks, channel routing, secret masking with the auth-security exposure check (docs/ALGORITHMS.md §15), opt-outs, dedupe. Voice adapter stub for later. Use Telnyx test numbers. Build it as docs/design/telnyx-assistant.md (approved, D-078) describes: every text arrives on the messaging profile's webhook (D-077); verify the Ed25519 signature, drop stale and duplicate events (Telnyx redelivers) and our own outbound receipts, read the channel from `data.payload.type`, ack at once.
>
> Also in this step:
> - `lookupNumber` (Telnyx Number Lookup), and swap auth-security's fake for the real call.
> - Stored copies of outbound messages mask pickup codes, one-time codes and link tokens (reply codes are gone, D-074).
> - Vendor templates and buttons on WhatsApp and RCS; the plain-text form always states the typed reply and, for ready on a delivery order and pause, carries the one-tap link (D-074), so an RCS message that falls back to SMS is still complete.
> - Masking covers captions, location labels, contact cards and button free text.
> - Erasure consumer and the 12-month retention job for message text and media; opt-outs kept as a hash.
> - **The model relay** (D-078 rule 1): one internal method that only agent-orchestrator may call (service binding). It forwards a model request to Telnyx inference (`/v2/ai/openai/chat/completions`, [Q2, Q3]) with the allowed models, the token ceiling and the region fixed in code, sends no user or conversation id, and never logs a prompt or reply in full. This service's "never calls a model" rule is reworded in its CLAUDE.md. The Telnyx key moves here from the owner's Default cloud environment into this service's secrets (D-075), and docs/ENV.md says so; it is the only Telnyx key (a second key in agent-orchestrator is not approved, D-078).
> - **Budgets and limits** (D-078 rule 2): D-060's $50 a month for staging, enforced in code; tokens and turns per number per day, lower for numbers we have not verified; tool calls per turn; `max_tokens`; a global daily budget with alerts at 50% and 80%. At the first global ceiling only unverified numbers get the fixed reply; everyone only at the second (the kill switch). Cloudflare AI Gateway in front only if it can front Telnyx inference [CONFIRM Cloudflare] (D-077). At Telnyx: balance alerts, auto-recharge off or capped.
> - **The kill switch** (D-075, D-078): a flag in our code; while it is on, the relay makes no model call and a fixed reply goes out. It flips by hand, at the second budget ceiling, or on reply-filter blocks from several different numbers (never one number), and when a tool, start or profile webhook URL changes in Telnyx, after the URL is put back.
> - **Settings from the repository and the drift check** (D-075, D-078 rules 4 and 6): this service applies the messaging profile and number settings (and, from step 21, the voice assistant) with the key; a daily comparison against docs/design/telnyx-assistant.md §3.2 (forbidden settings, settings that must hold, `ai_opt_out_detection_enabled` off) and a regular poll of Telnyx's `/audit_events` for our resources (set the interval here [Q4]). On drift: alert and re-apply at once (webhook URLs and profile settings always; re-attaching an assistant waits while the kill switch is on).
> - **Keywords** (D-048, D-059, D-060, D-078 rule 8): match STOP / ARRÊT, START / REPRENDRE and HELP / AIDE here, and a message that is only CANCEL, END or QUIT where Telnyx or the carriers treat it as an opt-out [Q5]; record each opt-out as a hash (also from `autoresponse_type`) and refuse non-essential sends to that number. Dovo sends the one reply: `messaging.stop_confirmed` for an opt-out, our opt-in reply for START / REPRENDRE, and HELP / AIDE go to the agent. While an over-cap choice is open, a lone CANCEL, END or QUIT is the opt-out and also cancels that order, with one confirmation that says both (D-060). "cancel my order" and "annule ma commande" go to the agent. Telnyx's auto-responses for these keywords are off if the opt-out still registers when they are [Q5]; if they cannot be off, stop and ask the owner before building that fallback (D-078).
> - **Fallbacks** (D-078 rule 8): a model call that fails gets one retry, then the fallback model, then `error.generic` and a person; an alarm when inbound texts stop arriving.
> - **Detach the greeting assistant** (D-075, D-077): set the profile's assistant to null, point the profile's webhook at this service, test that one text gets exactly one reply, then delete the assistant and its stored conversations at Telnyx. Check whether opt-outs from the greeting period carry over [Q12].

**Done when:** signature, masking (including ordinary numbers that must pass through, and captions), dedupe, RCS→SMS fallback with the link present, WhatsApp window, vendor buttons and routing tests pass; no stored outbound text contains a pickup code, one-time code or link token; `lookupNumber` works against the sandbox and auth-security's fake is gone; erasure and retention jobs tested; the relay refuses every caller but agent-orchestrator, any model not on the list and any request over the token ceiling, and logs no prompt or reply in full; the budget limits and both ceilings tested; the kill switch, drift re-apply and audit-log poll tested (docs/TESTING.md); the keyword tests pass in English and French with exactly one reply each; the greeting assistant is detached and deleted.

### Step 9 — `services/vendor-service`
> Build vendor applications, documents (presigned R2 uploads, the expiry job), locations, hours and closures, service areas, calendar slots, staff and `listCandidates` with PostGIS, as described in this folder's CLAUDE.md. Follow its RLS rules exactly.
>
> Also in this step:
> - Staff phone verification by OTP, and the rules for verifying again (docs/ALGORITHMS.md §17).
> - Who gets alerts: the on-duty list per location and `getAlertRecipients`.
> - Pause and resume with `actor.via`, owner and manager only.
> - Seller details for CRA platform reporting, if the accountant confirms it applies (docs/LAUNCH.md): collected at onboarding, tax number encrypted and finance-only.

**Done when:** PostGIS candidate queries, document expiry job, slots and RLS (including the tests in its CLAUDE.md) tested; staff phone verification, alert recipients and role limits tested; the CRA question is answered in docs/LAUNCH.md and built or explicitly not needed.

### Step 10 — `services/delivery-service`
> Build the provider-neutral `DeliveryProvider` interface with the Uber Direct adapter against its sandbox (the only courier at launch), quotes with the selection and fallback rules (docs/ALGORITHMS.md §11), booking that returns the booked fee, cancellation, re-quotes with the fee-absorb rule, and verified, deduped webhooks.
>
> Also in this step:
> - Every quote reports when it expires; an expired quote is never reused; a re-quote is always fresh (docs/ALGORITHMS.md §19).
> - Confirm how long an Uber Direct quote is valid and record it in docs/OPEN_ITEMS.md.

**Done when:** the Uber Direct adapter passes sandbox contract tests; selection, fallback (self-delivery, then pickup) and fee-absorb rules tested; quote expiry and fresh re-quotes tested.

### Step 11 — `services/catalogue-quotes-service`
> Build products, services, bulk upload, hybrid search (full-text EN/FR + pgvector merged with RRF, synonyms), embedding jobs on a Queue, the ranking algorithm (docs/ALGORITHMS.md §1–2) using vendor-service and delivery-service, and the quote lifecycle.

**Done when:** hybrid search (incl. synonyms, French), ranking maths and quote lifecycle tested; quote requests and their photos are covered by erasure.

### Step 12 — `services/wallet-payments-service`
> Tests first: ledger property tests, holds, capture splits (including the tax and delivery-subsidy lines), refunds, Stripe webhooks (test mode), limits, reconciliation, payouts Workflow and the allowed-caller table. Implement exactly per docs/ALGORITHMS.md §3, 6, 12, 13.
>
> Also in this step:
> - The Vault and Dovo Points in place of the prepaid wallet (D-089; docs/design/vault-and-points.md): saved cards kept by Stripe (Customer, SetupIntent, only references, brand, last 4, expiry and the default stored), a PIN-approved hold on the card charged at fulfilment, the off-session charge at a trades job's end under the booking agreement, refunds to the card with spent points given back as points, the points ledger and rules, and the contract changes listed in docs/CONTRACTS.md ("Changes at step 12 for D-089"). No balance, top-up or wallet closing.
> - No card hold without a PIN approval redeemed with auth-security (docs/ALGORITHMS.md §8).
> - A refund decided by a person carries staff approval ids, redeemed before anything moves; rule-based refunds are bounded by the held or captured amount (docs/ALGORITHMS.md §20).
> - `getVendorStatement`, `getCheckoutUrl` (`closeWallet` goes, D-089).
> - Chargebacks: the case, the reserve, evidence submission with a staff approval, both outcomes (docs/ALGORITHMS.md §21).
> - Amounts paid and fees per vendor per quarter, for the yearly seller report if it applies.

**Done when:** property tests prove balance and no double posting under retries and concurrency; each wallet entrypoint exposes only its caller's methods, and the CI binding check passes; a hold without a redeemed approval and a person-decided refund without valid approvals both fail; card holds, charges at fulfilment, the points rules, statements, Checkout URLs and chargebacks tested.

### Step 13 — `services/order-booking-service`
> Tests first for the state machines. Build drafts with live price, stock and delivery re-checks, fees and summaryHash (docs/ALGORITHMS.md §3–5), `requestConfirmation`, the payment plan (a PIN link for a saved card, or a payment link, with the points used; D-089), `OrderWorkflow` and `BookingWorkflow`, vendor actions, pickup codes, substitutions, cancellations and refunds (§12).
>
> Also in this step:
> - After a PIN reset, `getSpendAllowance` decides whether the order can use a saved card or goes entirely by payment link (no split, D-089 item 4) when the draft is built, so the summary already shows it.
> - The delivery subsidy line in both directions; the customer always pays the fee shown.
> - The pickup code leaves this service once, in `order.ready`, and is stored only as a hash.
> - One order state, several doors (docs/ALGORITHMS.md §17): `actor.via` on every vendor action, first action wins, and the state returned to a late or second actor says who acted, how and when.
> - Delivery quotes (docs/ALGORITHMS.md §19): the 15-minute quote against the 30-minute summary, re-quote at confirmation and at booking, the absorb cap per order, the over-cap decision by staff, booking anyway after the decision time.
> - Dispute-outcome refunds pass on the staff approval ids.

**Done when:** every allowed/forbidden transition, Workflows, refunds at each point, split payment (including after a PIN reset) and pickup code tested; two staff acting at once through different doors and a reply after timeout tested; every over-cap path tested; the pickup code appears in no stored field and no event except `order.ready`.

### Step 14 — `apps/secure-pages`
> Build `/l/[token]` and every purpose page in this folder's CLAUDE.md (setup, PIN approve, PIN reset, the Vault (in place of top-up, D-089), pay link, track, privacy request) with the components listed, EN/FR, strict CSP and Turnstile on every POST. Link to the legal pages in apps/website.
>
> Also in this step:
> - The PIN reset page ends with the notice that card payments approved by PIN are limited for 24 hours and the Vault is read-only (D-089).
> - The tracking page never shows a pickup code.
> - New pages: Not me (one button), Muse link (OTP, then PIN, then what the client may do), Clients (list and unlink).
> - A PIN approve page opened for a Muse-started order shows the full summary and an explicit Approve step.
> - A clear Frozen state on every page.
> - The secure page is the explicit YES on every channel (D-074): the PIN approve page shows order-booking's summary; the pay-link page shows our summary page first, then Stripe's checkout.
> - New pages, each with its link purpose (docs/ALGORITHMS.md §8): the vendor's one-tap action (ready on a delivery order, pause): opening the link does nothing, the page has one button behind Turnstile, one use, only that order and action, invalid once the order moves on, and a pause link short-lived (D-074, D-075); a cancellation that costs the customer money; the over-cap choice (D-074).
> - Passkeys (D-076): offered right after the PIN is chosen at account setup (D-079; Face ID or fingerprint, one tap; WebAuthn, with the public key kept by auth-security), and checked on the PIN reset page; without one, the reset page asks for the code emailed to a confirmed email; with neither, it says support will check identity first. The optional email counts only once confirmed from that mailbox. The WebAuthn library waits for the owner's final OK (D-081 B2). Saving a card is optional: no page makes a saved card a condition for paying by link (D-076, D-089). Every customer sets a PIN on the setup page, wallet or not; the paid-cancellation page asks for the PIN; the pages for adding, changing or removing a factor and for cancelling a pending one follow D-079 (apps/secure-pages/CLAUDE.md). D-081 answers the unfreeze factor (C5), the used setup link's "Was this you?" page (C6), the paid-cancellation PIN states (C14), the email confirm page with a button (C8, C15) and the identity-check page that also takes the new PIN (C1, C2); its remaining open points are in docs/DECISIONS.md D-081 [CONFIRM].

**Done when:** every route passes Playwright on WebKit/Chromium/Firefox, EN/FR, axe AA, token abuse cases; tests prove the 24-hour notice is shown and that the tracking page never shows a pickup code for any order type or state; the three new pages tested; the pay-link summary page, the vendor action, paid-cancellation and over-cap pages tested, including a vendor link opened without the tap (nothing happens), used twice, and after the order moved on; the passkey and emailed-code reset paths tested.

### Step 15 — `services/reviews-disputes-service`
> Build reviews (one per completed order, one vendor reply, moderation), disputes (policy windows, vendor response window, SLA timers, evidence in R2) and resolution outcomes that emit `dispute.resolved`.
>
> Also in this step:
> - A resolution that refunds records the staff approval ids and carries them in `dispute.resolved`.

**Done when:** eligibility, moderation, SLA and refund outcomes tested; a refund outcome without the approvals its amount needs is refused.

### Step 16 — `services/agent-orchestrator`
> Before this step (D-047): the vendor-mode agent's tools and guards (accept with a ready time, decline with a reason, ready, start a substitution offer, pause, resume, help; each with its role, location, state and step-up checks, and for ready on a delivery order and pause the one-tap link in place of a code, D-074) are designed in `packages/contracts` and reviewed by the owner.
>
> Build the ConversationDO, tool registry with guards from packages/sdk, prompt assembly with untrusted wrapping (masked text only; never a phone number, internal id, link token, code or secret), the model through messaging-gateway's relay (a Telnyx-hosted model through Telnyx inference, in place of OpenAI; no Telnyx or OpenAI key in this service; caching off; D-077, D-078), the consent check (fast path plus an isolated classifier, on the Telnyx model, docs/CONVERSATION.md §3), which only decides when a chat yes makes our code text the secure link, the page being the YES (D-074), templated status updates, onboarding flow, vendor mode (natural messages through vendor tools, short forms parsed in code, docs/CONVERSATION.md §5), handoff, output filter. Then build the AI evaluation suite and run it on two or three Telnyx-hosted models (`owned_by: telnyx`): propose the cheapest that passes, with a second as the fallback; the owner approves the staging model, a model from another provider needs the owner's OK, and no model is approved for production by this step (D-073 item 3, D-077). Build on docs/design/telnyx-assistant.md (approved, D-078).
>
> Also in this step:
> - Vendor commands (docs/ALGORITHMS.md §17): forgiving matching from the sdk, plain text for the commands that neither cost money nor stop the store (D-006), the one-tap link texted for ready on a delivery order and for pause (D-074), the command state read from auth-security (none kept in the Durable Object), during a step-up hour a reply saying vendor actions from that number work only in the vendor portal (D-074), an answer to every command including late ones, and the "which do you mean" question for a number that is both staff and customer.
> - "Was this you?" alerts: the button (where its reply reaches our code [Q6]) and the alert's link; a typed "that wasn't me" only resends the link (`report_not_me`, D-078); no typed alert code (D-074); how a Frozen account behaves and the owner's own unfreeze (docs/ALGORITHMS.md §18, D-035).
> - Typed codes removed (D-074, D-075): no tool or prompt asks for a PIN or code; when one is typed, the masked message gets the `secret.*` template and the change-PIN or new-code link from our code, before any model call (docs/ALGORITHMS.md §15). A cancellation that costs money and the over-cap choice go through their links; a free cancellation (full refund) works from chat.
> - The kill switch (no model call, a fixed reply, D-075), checked only where a model would be called, after the checks that need no model (emergency words, the `secret.*` templates, blocks, human takeover), which still run; and the fallback path (one retry, the fallback model, then `error.generic` and a person, D-078); photos go to a person when the model cannot read images (D-078).
> - The reply filter that lets real addresses, totals and refs through and blocks secret-looking and invented numbers (docs/ALGORITHMS.md §23).
> - `UNLINK` for Meta Muse clients.
> - English and French copy for every new flow, and evals for each (the list is in this folder's "Added scope").
> - Erasure and the 12-month retention job for conversation state, summaries and agent logs.

**Done when:** guard tests pass and the eval suite meets the thresholds in docs/TESTING.md on the chosen Telnyx-hosted model and its fallback, including the new flows in English and French; the reply filter tests pass (address with a unit number, postal code, totals, an invented number, digits after "PIN"); the dual-role routing table tested; erasure and retention tested; a chat yes never confirms an order by itself (only texts the link); the kill switch and fallback paths tested.

### Step 17 — `services/notification-service`
> Build vendor alerts, emails through Cloudflare Email Service, web push for the portals, EN/FR templates from packages/contracts, preferences, quiet hours, CASL consent gating and bounce handling.
>
> Also in this step:
> - Vendor alerts with Accept / Decline and Mark ready buttons on WhatsApp and RCS, the typed reply always written out, and, for ready on a delivery order and pause, the one-tap link instead of a reply code (D-074).
> - Recipients from vendor-service's on-duty list, one action per recipient, a reminder at half the accept time.
> - The PIN-reset email, and the other security emails, each with a "This wasn't me" link.
> - The PIN-reset code emailed to a confirmed email, and the message that confirms the address from its mailbox, both through Cloudflare, never Telnyx (D-076).

**Done when:** templates, consent gating, email (Cloudflare Email Service) and web push tested; vendor alerts tested per channel (buttons, plain replies, the link only where needed, never a reply code); the PIN-reset email and its link tested; the emailed reset code goes only to a confirmed address.

### Step 18 — `apps/vendor-portal`
> Build the vendor portal pages and components listed in its CLAUDE.md on the packages/ui theme, with Supabase Auth and mandatory 2FA, the role-based UI and the live inbox.
>
> Also in this step:
> - Text and dashboard are the same orders: an action by text shows in the open dashboard at once; timelines say who did each step and how; the activity log lists text commands; the Security page shows when text commands are paused for a number.
> - Phone verification for text commands, and the on-duty list per location.
> - A short "Running orders by text" help page.
> - Statements through `wallet.getVendorStatement`, owner only.

**Done when:** Playwright + axe pass for every page; role matrix tested; an action by text appears in the open dashboard without a reload; two people acting at once handled; phone verification and the on-duty list tested.

### Step 19 — `services/admin-service` + `apps/admin-portal`
> First admin-service: settings, feature flags, launch regions, refund approvals (two-person rule), takeover sessions and the append-only audit log, acting on the platform only through each owning service's API. Replace the seeded KV settings and the refund-approval fakes used by earlier steps. Then build the admin portal pages and components listed in its CLAUDE.md.
>
> Also in this step:
> - Refund approvals are staff approvals recorded by auth-security from the staff member's own session; admin-service only passes the ids on (docs/ALGORITHMS.md §20).
> - The review queue, lifting a block and the "this wasn't me" cases (docs/ALGORITHMS.md §18).
> - Chargeback evidence: gather, store, submit (docs/ALGORITHMS.md §21).
> - The delivery subsidy review page and the over-cap decisions (docs/ALGORITHMS.md §19).
> - Erasure requests view; the yearly seller report if it applies (docs/LAUNCH.md).

**Done when:** role matrix, audit log on every write, two-person refunds and flags tested; earlier steps' settings and approval fakes replaced; a refund or a lift attempted without valid approvals fails; each review kind opens, is assigned and resolves; the subsidy report matches ledger fixtures; chargeback evidence submitted against Stripe test mode.

### Step 20 — `services/analytics-service`
> Build the fan-out consumer for business events, HMAC pseudonymisation of user and vendor ids, the metrics listed in this folder's CLAUDE.md, handling of late and duplicate events, and retention jobs.

**Done when:** pseudonymisation and metric fixtures tested, including net delivery subsidy and orders over the cap.

### Step 21 — Voice (`services/messaging-gateway` voice adapter + agent voice session)
> Wire a Telnyx voice assistant on the main Hey Dovo number, defined in the repository and applied by messaging-gateway with the key (D-078 rule 6), with our services as its webhook tools: the signed start webhook and tool calls → messaging-gateway's voice endpoints → agent-orchestrator's voice session, with the same guards as texts. A spoken yes only makes our code text the link; the secure page is the YES (D-073 item 2, D-074). Build on docs/design/telnyx-assistant.md section 3 (approved, D-078). *Gate: Telnyx has answered Q8 and Q9.*
>
> Also in this step:
> - **Tool authentication** (D-078 rule 3): verify the Ed25519 signature of the start webhook and of every tool call, fail closed, and dedupe by signature [Q8]. Identity comes only from the signed start webhook (`assistant.initialization`: the caller's number, the STIR/SHAKEN verified flag, the call id, the assistant id), answered within about 1.5 seconds; a start webhook without our assistant id fails closed; the caller is never read from tool arguments. The start reply returns a per-call random token as an encrypted variable that the tool headers reference [Q9]; without it, tools fail closed. A tool call is accepted only while that signed call is in progress and names our assistant.
> - **The tool set** (a contract change, asked first): no tool schema names a person, amount, hash, link, idempotency key, PIN or code; results are statuses, never a link. A spoken PIN is not repeated: a no-argument tool makes our code text the change-PIN link (D-075).
> - **Who gets what** (D-078 rule 3): callers without full attestation get general answers and "I'll text you" only; customers only at launch; no pickup code by voice.
> - Mask transcripts and tool arguments in the voice adapter with the shared module, after normalising spoken digits in English and French (docs/ALGORITHMS.md §23).
> - The Telnyx assistant never asks for a PIN, OTP or card; recording off, `disable_dtmf` on, `privacy_settings.data_retention` false and Telnyx-side transcript retention at the minimum [Q10]. The voice assistant joins the drift check of step 8: its forbidden tools and settings and the settings that must hold (docs/design/telnyx-assistant.md §3.2).
> - **The kill switch for calls** (D-075): our code detaches the voice assistant and the tool endpoint refuses everything [Q11].
> - **Deletion** (D-078 rule 5): each call's conversation is deleted at Telnyx (`DELETE /ai/conversations/{id}`) once the call has ended and our masked copy is stored; `user.closed` deletes any left [Q10].

**Done when:** voice E2E flows pass with the Telnyx test setup; a PIN spoken on a call is masked before storage, and our code texts the change-PIN link (a reset only when the check confirms the real PIN, docs/ALGORITHMS.md §15); nothing spoken on a call is stored unmasked; forged, replayed, after-hangup and wrong-assistant tool calls are refused in tests, and so are tool calls without the per-call token and a start webhook without our assistant id; a caller without full attestation gets only general answers and "I'll text you"; the kill switch detaches the assistant; each call's conversation is deleted at Telnyx after our masked copy is stored.

### Step 22 — `services/mcp-connector-service`
> Build the remote MCP server on Cloudflare's MCP support [CONFIRM packages], OAuth 2.1 + PKCE account linking, and the tools listed in this folder's CLAUDE.md, using the same sdk clients and guards as agent-orchestrator. Prepare the Muse submission checklist.
>
> Also in this step:
> - Linking beyond phone OTP: OTP and the PIN (every customer has one, D-079) on our secure page, refused under any block, the owner told with "This wasn't me", and a 24-hour $50 cap for a new client (docs/ALGORITHMS.md §24).
> - No PIN, payment or Vault link is ever returned to Muse: Dovo texts it to the owner's phone and the tool returns a status.
> - Every string argument goes through the shared masking module.

**Done when:** MCP conformance, OAuth linking and every tool guard tested; no tool response contains a `heydovo.com/l/` link; linking is refused under each block; arguments are masked; ready for Muse submission.

### Step 23 — Launch readiness (root)
> Run the full E2E suite in staging, load tests, DAST, dependency/CVE scans, chaos tests (provider outages), every abuse case in docs/THREAT_MODEL.md §6, and a full review of the threat model, then produce a launch checklist: [CONFIRM] items resolved, legal review done, the Dovo Points and Vault advice received (D-089), pen test booked/passed, prod Terraform applied, runbooks in docs/. Confirm no "Fakes in use" entry is left in any folder's CLAUDE.md.
>
> Also in this step, check every line of docs/LAUNCH.md:
> - Privacy impact assessment signed, privacy officer named, processor terms in place, and the breach response runbook rehearsed once.
> - Production accounts and Terraform: accounts with named owners and 2FA, production applied through CI with manual approval, no secrets in state.
> - Backups: a timed restore drill that meets the recovery targets. Rotation: one full rotation rehearsed.
> - Monitoring live in production with a named on-call contact and a test alert.
> - Provider approvals complete; legal pages final; the CRA reporting answer acted on.

**Done when:** no Critical/High findings, all suites green, every line of docs/LAUNCH.md done or explicitly waived by you, checklist signed off.
