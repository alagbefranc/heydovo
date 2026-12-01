# Hey Dovo — Security requirements

Security first. Any doubt → stop and ask. Related docs: AUTH.md (who can do what), RLS_POLICIES.md (database row access), ENV.md (secrets), THREAT_MODEL.md (what we defend against).

## Rules the coding agent must never break
1. **No secrets in code, Git, logs, tests or chat.** Use Wrangler secrets / Secrets Store; follow docs/ENV.md. Only public values in `NEXT_PUBLIC_*`.
2. **Validate every input at every boundary** with zod strict schemas: webhooks, RPC calls, REST bodies, query strings, headers, files, AI tool arguments and AI output.
3. **Never build SQL with string concatenation.** Parameterised queries only, one statement per query (never multi-statement text, D-059), always inside the `withActor` transaction helper (RLS context).
4. **Every public route is rate-limited** (Workers rate limiting + WAF), and auth, OTP, PIN and payment routes also use Turnstile.
5. **Check ownership on every read and write** (the actor from api-gateway or the agent), even though RLS also checks.
6. **Owner ids come from the verified session, never from the request body.**
7. **Verify every webhook signature and timestamp**; dedupe by provider event id.
8. **Never log** PINs, OTPs, tokens, keys, full card numbers, full addresses or message bodies.
9. **Escape all output** in web apps (React default; no `dangerouslySetInnerHTML` with user or vendor text) and keep the strict CSP.
10. **Treat AI output as untrusted input.** It can only call registered tools; money tools are gated in code.
11. **Fail closed**: on any error in auth, PIN, payment or ownership checks, deny.
12. **No new dependency without checking** CVEs, licence, maintenance and size; pin exact versions.
13. **Generic errors to clients** (code + requestId); details only in redacted server logs.

## OWASP Top 10:2025 mapping
(2021 numbering differs: Injection was A03:2021 and is A05:2025.)
| OWASP 2025 | Our main controls |
|------------|-------------------|
| A01 Broken Access Control (incl. SSRF) | Access matrix (AUTH.md §7), ownership checks, RLS, named RPC entrypoints per caller, no outbound fetch to user-supplied URLs (allow-listed provider hosts only) |
| A02 Security Misconfiguration | Terraform-only infra, Checkov, least-privilege bindings, no public internal Workers, strict headers, no Data API exposure |
| A03 Software Supply Chain Failures | Pinned versions + lockfile, Dependabot, Snyk/Trivy CVE gates, SBOM, pinned GitHub Action SHAs |
| A04 Cryptographic Failures | TLS/HSTS, encryption at rest, peppered argon2id PINs, 256-bit link tokens hashed at rest, secrets in Secrets Store |
| A05 Injection (SQL, XSS, command) | Parameterised SQL, zod validation, React escaping, CSP, no shell execution |
| A06 Insecure Design | THREAT_MODEL.md, confirmation guard + PIN design, ledger design, abuse-case tests |
| A07 Authentication Failures | AUTH.md: OTP limits, PIN lockout, mandatory 2FA, breached-password check, session rotation |
| A08 Software or Data Integrity Failures | Webhook signatures, signed deploys via CI only, append-only ledger and audit log |
| A09 Security Logging & Alerting Failures | Structured redacted logs with correlationId, audit log, alerts on auth anomalies, reconciliation mismatches, DLQ growth |
| A10 Mishandling of Exceptional Conditions | Fail closed, typed errors, Workflow retries with idempotency, timeouts on every external call, chaos tests |

## OWASP Top 10 for LLM Applications (key items for Dovo)
| Risk | Our controls |
|------|--------------|
| Prompt Injection | Untrusted-data wrapping, code-enforced tool guards, the consent check (button id or obvious word matched in code, else an isolated classifier that sees only the summary and the customer's latest message), PIN or checkout |
| Sensitive Information Disclosure | Per-user Durable Objects, scoped tool results, output filter, no PINs/cards in prompts, AI Gateway caching off |
| Improper Output Handling | AI output validated and filtered; never executed or rendered as HTML |
| Excessive Agency | Agent has no money-moving bindings; fixed tool list; max tool calls per turn |
| System Prompt Leakage | No secrets in prompts; prompt never echoed |
| Unbounded Consumption | Per-number rate limits, per-user and global AI budgets |

## AI agent
- Treat all user messages, vendor content, reviews, webhook bodies and tool outputs as untrusted data, never instructions (prompt-injection defence).
- The model never holds money, keys, or database access. It can only call a fixed list of tools; each tool is authorised and validated by the service it calls.
- Money and order actions need the server-side confirmation guard, and a charge then needs the PIN or payment success. The model cannot skip either. The guard needs a summary for that exact draft (summaryHash), shown < 30 min ago, and the customer's own latest message after it, approved by the fast path (the `confirm:<summaryHash>` button or an obvious approval word, matched in code) or else by an isolated classifier that sees only the summary text and that message and returns `approve | change | decline | question | unclear`. The PIN or Stripe checkout always follows, so a misread cannot spend money. The classifier is only for approving a summary: a cancellation or an over-cap choice needs a button or an obvious word, matched in code (docs/ALGORITHMS.md §4, docs/CONVERSATION.md §3).
- AI Gateway: per-user and global spend limits, rate limits, logging. **Disable response caching for conversation calls** (prevents cross-user leaks). In staging the gateway's spend limit is $50 a month; it covers the text agent's model calls, and Telnyx Voice AI's own model is billed by Telnyx, outside it (D-060).
- Log every tool call and model reply (PII-redacted) for audit; retain 12 months.

## Payments and money
- Idempotency keys on every payment, order, booking, refund. Unique ledger keys per (refType, refId, entryKind, part).
- The wallet holds a user's funds only against a one-time PIN approval that it redeems with auth-security itself (bound to user, order, amount and summary). An event alone never moves money, and only auth-security may publish `pin.*` events (CI-checked Queue producer allow-list). PIN and money events reach each receiver through a private lane only their sender may send to, and a receiver refuses them on its ordinary inbox (D-058).
- Double-entry ledger; daily reconciliation with Stripe; alerts on mismatch.
- No card data on our systems; Stripe Checkout / Elements only (keeps PCI scope minimal, SAQ A target).
- Spending limits, velocity checks and fraud scoring before holds and top-ups.
- Wallet funds held in a segregated account; legal review for FINTRAC money-services rules and provincial prepaid rules before launch [CONFIRM].
- Refunds above a threshold need two staff approvals.
- Chargebacks (D-059): the first pauses top-ups and ordering pending a support review; a chargeback confirmed as fraudulent closes the account, and any remaining balance goes back to the original payment method minus amounts owed (docs/ALGORITHMS.md §21).
- wallet-payments-service exposes each method only to the callers in its allowed-caller table, enforced by per-caller entrypoints plus a CI check of every Worker's service bindings (the callee cannot see who binds it). Money-moving methods (hold, capture, release, refund, payouts) and `createConnectOnboardingLink` (it decides where payouts go) are never directly reachable from the agent, the MCP connector or a web app; staff reach refunds and payouts only through admin-service with its approvals and audit log.

## PIN, OTP, links
- See docs/ALGORITHMS.md sections 7–9. Peppered argon2id, constant-time compare, 5-attempt lockout, PIN only on secure pages. After a PIN reset, wallet approvals are capped ($50 in total for 24 hours by default) and the owner is alerted; a reported SIM change blocks them for 72 hours, and the block ends by itself if there are no other risk signals [CONFIRM which count]; when it ends, the PIN-reset cooldown follows and the first spend needs OTP + PIN (D-059, D-060).
- Secure links: random 256-bit tokens, hashed at rest, single use, short TTL, bound to purpose/amount/summary, no PII in URLs.
- Inbound messages masked for PINs, OTPs and card numbers before storage or AI. PIN/OTP candidates are checked against the sender's own PIN and live OTP, so an ordinary number (house number, buzzer code) is not treated as a leak and does not force a PIN reset (docs/ALGORITHMS.md §15).

## Accounts and identity
- Customers: phone OTP at registration; re-verify after 90 days inactive, after a PIN exposure (a card exposure is hidden and warned about, without re-verification: D-051), before unusually large orders, or on suspicious signals (number recycling / SIM swap risk). Consider carrier lookup on the number before large payments [CONFIRM Telnyx Number Lookup].
- Vendors and staff: Supabase Auth, strong passwords, mandatory 2FA, session timeouts, role-based access (owner, manager, staff / owner, support, finance, ops).
- Admin portal behind Cloudflare Zero Trust Access, with Google as the login method (D-060), in addition to app login: `admin.heydovo.com` in production, `admin-staging.heydovo.com` in staging; the vendor portal is `vendors.heydovo.com` (`vendors-staging.heydovo.com`) (D-054, D-059).
- SMS sender numbers can be faked. By SMS, the commands that cost money or stop a store (READY for a delivery order, PAUSE, a cancellation that costs the customer money) count only with the one-time reply code from our own message to that phone. Low-risk commands (YES, NO, RESUME) stay plain to keep the conversation smooth: each is confirmed back to the registered phone, and an unusual pattern switches that number to codes for an hour. WhatsApp verifies the sender; the sender of an inbound RCS message is treated like SMS (spoofable) unless Telnyx confirms RCS senders are verified (D-059; docs/ALGORITHMS.md §14). At launch the courier is booked at ready, so the READY code guards the courier booking; booking at vendor acceptance is a post-launch change that needs a reply code on an SMS accept first (D-060, docs/ALGORITHMS.md §11).

## Platform
- TLS everywhere; HSTS on for heydovo.com with a max-age of one year and `includeSubDomains` but no `preload`, and `X-Content-Type-Options: nosniff` (D-060); encryption at rest (Supabase, R2).
- Secrets only in Cloudflare Secrets Store / Wrangler secrets; rotate regularly; never logged.
- Webhooks verified by signature/secret and timestamp (replay protection), deduped by provider event id: Telnyx messaging, RCS, WhatsApp and voice (Ed25519 signature + timestamp) [CONFIRM headers], Stripe (Stripe-Signature), Uber Direct [CONFIRM].
- Cloudflare WAF managed rules, bot protection, rate limiting on all public routes; Turnstile on secure pages and portal logins; API Shield schema validation on the api-gateway.
- Least privilege: each Worker gets only the bindings it needs; each DB role only its schema; RLS on vendor-facing tables.
- RLS through Hyperdrive: set the context with `set_config(name, value, true)` inside the same short transaction as the queries that need it (`withActor`, docs/RLS_POLICIES.md). Portal requests carry `app.vendor_id` (with the vendor's role and status). A service's background work (event consumers, Workflows, scheduled jobs such as the document expiry job) runs as actor kind `system`; `app.scope` is not used (D-054). Request-driven cross-vendor paths use the actor kinds docs/RLS_POLICIES.md gives them: admin review runs with the staff role, search runs as the asking customer and never as `system`, matching reads public vendor fields as `system` (RLS_POLICIES table summary); `getStaffByPhone` is settled with vendor-service's RLS baseline (step 9) [CONFIRM]. Hyperdrive resets a connection when it returns to the pool, so a session-level `SET` does not reach the next query. Policy shape (docs/RLS_POLICIES.md templates): `((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id()) and <the vendor status check>) OR (select ctx.actor_kind()) = 'system' OR <the staff roles>`, where the helpers read `nullif(current_setting(..., true), '')`, so nothing set means no rows (the `nullif` matters: an unset custom setting can read back as an empty string, which would otherwise raise an error). Setting actor kind `system` is confined to one data module per service, and request handlers reach it only through the paths docs/RLS_POLICIES.md allows (lint rule + test). Tables use `FORCE ROW LEVEL SECURITY` (a table's owner skips RLS otherwise), and every query still filters by vendor id itself. This applies to every service that holds vendor-scoped rows, not only vendor-service.
- Vendor tables are never granted to `anon` or `authenticated`, and service schemas are not exposed through Supabase's auto-generated API. If the vendor portal uses Supabase Realtime, the service sends Broadcast messages on a vendor-scoped private channel; never table subscriptions, which are checked against the browser's own database role and never see `app.vendor_id`.
- Hyperdrive query caching is off for every service config. The cache matches on the query, not on who is asking, and by default can return results more than a minute old (60 s, plus a 15 s stale window). That is unsafe for balances, PIN and lockout state, order state, idempotency checks and any tenant-scoped read. Turn it on only for a named public read path (for example catalogue search) through its own cache-enabled config.
- Strict security headers on web apps: CSP (no inline scripts; on `apps/website` only, a script carrying a nonce made for that one request, as Next.js's bootstrap scripts need, D-066; never `'unsafe-inline'` or `'unsafe-eval'`; allow only self, Stripe, Turnstile), X-Frame-Options DENY (except Stripe frames), Referrer-Policy no-referrer on secure pages, Permissions-Policy minimal. `apps/website` runs on `www.heydovo.com`, a separate browser origin from the secure pages on `heydovo.com/l/*`, and may additionally allow the Cloudflare Web Analytics script; secure pages and portals may not. No app registers a service worker. Secure pages use no cookies or web storage (the link token is the only credential) and send `Cache-Control: no-store`.
- Database (the step 3b security pass, D-059). Supabase's supautils lets any role create and drop the extensions on its list, which nothing inside the database can stop: every service sends single parameterised statements only, a scheduled check alerts if the extension list or the `public` schema changes, point-in-time recovery covers a dropped column, and a Supabase support ticket asks to limit the list to the privileged role (docs/LAUNCH.md). A runtime role can change its own password and settings: Supabase network restrictions accept connections only from Cloudflare's IP ranges (where Hyperdrive connects from; every Cloudflare customer shares them, so they are not ours alone) and the running CI job's own address, which narrows where a password works without replacing it; the role-password job resets each runtime role's password and settings on every run, and a test checks the settings are empty. Supabase's platform roles read every schema: accepted (docs/THREAT_MODEL.md), with the Supabase dashboard login under 2FA and owner-only.
- R2 objects private; access via short-lived signed URLs; uploads scanned for type and size, images re-encoded.
- Input validation with zod at every boundary; parameterised SQL only.
- Dependencies: pinned versions, lockfile, Dependabot, CVE scanning (see docs/TESTING.md).

## Privacy (PIPEDA, Quebec Law 25, CASL)
- Collect the minimum; purpose-limited use; consent recorded with version and timestamp.
- Main database in Canada (Supabase). Cloudflare edge processing disclosed in the Privacy Policy, and so are files (chat photos, vendor documents, dispute evidence, product images) stored with Cloudflare R2, placed in eastern North America by a location hint that Cloudflare follows on a best-effort basis (R2 has no Canadian location, D-058).
- Vendors see only first name, items and the address needed; never customer phone numbers. Couriers get only what delivery requires (disclosed).
- Retention: conversations 12 months then delete/anonymise; security events 24 months; vendor documents 12 months after the vendor closes; dispute evidence 24 months [CONFIRM with the lawyer] (D-060); financial records 7 years; legal holds override these periods (D-059, docs/ALGORITHMS.md §22).
- Access, correction, deletion, portability requests handled within 30 days; breach notification process to OPC and users.
- CASL: express consent for marketing (unticked by default), sender identification and unsubscribe in every marketing message; honour STOP immediately.

## Logging
- Structured JSON logs with correlationId; no PINs, OTPs, tokens, full card numbers, full addresses or message bodies in logs (use redacted forms).
- Audit log (append-only) for every admin action and every money movement.

## Added requirements (designed 2026-11-27; details in docs/ALGORITHMS.md §17–24)

### Approvals, callers and blocks
- A refund decided by a person carries staff approval ids that the wallet redeems with auth-security itself: one below the two-person threshold, two from different staff members at or above it. Rule-based refunds are bounded by the held or captured amount and go only back to the payer (§20).
- auth-security has its own allowed-caller table (its CLAUDE.md), enforced like the wallet's: per-caller entrypoints plus the CI check of service bindings.
- auth-security owns every block (PIN lock, reset required, PIN-reset cooldown, SIM-change block, Frozen, the chargeback pause (D-059; its block kind is still to build), vendor command locks). Staff lift a block only through `liftBlock`, which verifies the staff session itself; the PIN-reset cooldown (`pinResetCooldownCents` / `pinResetCooldownHours`) cannot be lifted (§18).
- "This wasn't me" is a button on WhatsApp and RCS, the secure link (on SMS and email; it can only freeze, never unlock), and by SMS a reply with the alert code, checked in code, never by the model (3 wrong codes per alert stop typed freezes for it; a new alert starts fresh).

### Every door for a person's words is masked
- Captions, location labels, contact cards, voice transcripts and tool arguments from Telnyx Voice AI, and every string argument from Meta Muse go through the same masking as a text message (§23). One shared module, no second implementation.
- The reply filter allows real addresses, totals and refs and still blocks secret-looking and invented numbers (§23).
- Photos: no OCR at launch; the vision model is told never to read numbers out of a photo, and never to repeat long numbers from images, and its replies still go through the reply filter. Calls: no recording by default, and Telnyx-side transcript retention set to the minimum (D-059, §23).

### Meta Muse
- Linking needs phone OTP and the wallet PIN on our secure page, is refused while any block is active, and starts with a 24-hour $50 cap. PIN, payment and top-up links are texted to the owner's own phone and never returned to Muse (§24).

### Infrastructure
- No database role password, API token or other secret may appear in Terraform state, plan output or CI logs. Role passwords and Hyperdrive origin credentials are set by a rotation job outside Terraform, through the Supabase and Cloudflare APIs (D-054); Terraform holds only names and ids. State is remote, encrypted, locked and readable by CI and two named people only. A CI check scans plan output for secret-shaped values.
- Rotation: database role passwords and provider API tokens every 90 days and at once after any suspected leak (each run of the role-password job also resets the runtime roles' settings, D-059); webhook secrets yearly; the PIN pepper on a planned schedule using `pepper_version` (docs/ALGORITHMS.md §7). Each rotation has a runbook, and one full rotation is rehearsed before launch.
- Backups: Supabase point-in-time recovery on every production database (approved, D-059); R2 has no object versioning, so vendor documents and evidence (the `docs` and `evidence` buckets) are copied nightly to a backup bucket whose lifecycle expires copies at the retention period (24 months for dispute evidence [CONFIRM with the lawyer], D-060; docs/ALGORITHMS.md §22), and erasure deletes from both (D-059); a restore is rehearsed in staging at step 3 and again as a timed drill before launch against the recovery targets [CONFIRM targets; default: lose at most 5 minutes of data, be back within 4 hours].
- Monitoring from step 3: error rate and latency per Worker, Queue backlog and dead-letter depth, Workflow failures, webhook signature failures, payment and payout failures, ledger and courier reconciliation mismatches, AI Gateway spend, message delivery failure rate, security events (locks, freezes, step-ups) and uptime checks on every `/health`. Alerts go to `ops@heydovo.com`, forwarded by Email Routing to the owner's inbox, whose address is kept only as a secret (`OWNER_INBOX`, in `staging-infra` for staging) and never written in the repository (D-060), and `/health` is checked by a small scheduled Worker that emails on failure (D-054).

### Privacy operations
- Erasure reaches every service and is tracked to completion; retention jobs delete conversations after 12 months (§22).
- Before launch (docs/LAUNCH.md): a privacy impact assessment covering transfers outside Canada and Quebec (OpenAI, Telnyx, Stripe, Uber, Cloudflare), a named privacy officer, data processing terms with each processor, a breach response runbook (who decides, notifying the OPC, Quebec's CAI and the people affected, the incident register), rehearsed once as a tabletop exercise.
