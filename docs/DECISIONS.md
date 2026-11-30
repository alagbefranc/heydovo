# Hey Dovo — Decisions

Every decision the owner made in a question-and-answer round, dated, so later sessions follow it. Read this before coding (root CLAUDE.md, golden rule 2).

- A decision here wins over an older doc until that doc is updated. "Docs still to align" names those docs; they are updated only with the owner's OK when they are on the protected list (SECURITY, AUTH, RLS_POLICIES, ENV, THREAT_MODEL, ALGORITHMS).
- Add a new entry for every new decision, with the next number. Never rewrite an old one: mark it "Superseded by D-NNN" instead.
- Status: **Applied** (in the files listed), **Partly applied** (what is left is named), or **Open** (waiting for the owner).

## 2026-11-27

### D-001 Models for building this repo
- **Decision:** Opus 5.5 for everyday work, Fable 5.2 as advisor and for hard or ambiguous tasks, Mythos 5.2 for security work. Mythos cannot be selected in this environment, so security passes run on Fable and say so.
- **Files:** CLAUDE.md ("Claude Code model routing").
- **Status:** Applied.

### D-002 Refero design references
- **Decision:** use the Refero MCP server for design work; its token comes from the `REFERO_API_KEY` environment variable and is never committed.
- **Files:** .mcp.json, .claude/settings.json, CLAUDE.md ("MCP servers").
- **Status:** Applied.

### D-003 Courier: Uber Direct only
- **Decision:** Uber Direct is the only courier at launch (in-house drivers later behind the same interface). No DoorDash.
- **Files:** docs/ARCHITECTURE.md, docs/ALGORITHMS.md §11 and §19, services/delivery-service/CLAUDE.md, packages/contracts (`DeliveryProvider`).
- **Docs still to align:** docs/AUTH.md §1, docs/ENV.md (delivery-service keys and the dashboard list), docs/THREAT_MODEL.md §3, services/delivery-service/.dev.vars.example, and the heydovo.com copy, all of which still name DoorDash.
- **Status:** Partly applied.

### D-004 to D-008 The five design issues (owner picked the recommended option for each)
- **D-004 PIN reset:** after any reset, wallet approvals are capped at $50 in total for 24 hours and the person is alerted; a SIM change or port reported by the number lookup blocks wallet approvals for 72 hours (options 1B + D). docs/ALGORITHMS.md §7, §18.
- **D-005 The wallet trusts a PIN only through a one-time approval** that it redeems with auth-security (option 2C). docs/ALGORITHMS.md §8.
- **D-006 Spoofable vendor text commands:** a reply code only for commands that cost money or stop the store, buttons on WhatsApp and RCS, and the same rule for customer cancellations that cost money (option 3B). docs/ALGORITHMS.md §14, §17.
- **D-007 The tracking link never shows the pickup code** (option 4B). docs/ALGORITHMS.md §16.
- **D-008 Delivery fee:** the customer pays exactly the fee shown; the platform absorbs increases and keeps decreases, both through `delivery_subsidy_expense` (option 5B). docs/ALGORITHMS.md §3, §6.
- **Status:** Applied.

### D-009 Low friction
- **Decision:** the conversation must feel smooth for customers and vendors. Buttons before typing, one plain word where the risk is low, an extra step only where a mistake or a faked message would cost money or stop a store, and every rule that adds friction says why.
- **Files:** CLAUDE.md ("Product principle"), docs/CONVERSATION.md ("Guiding principle").
- **Status:** Applied.

## 2026-11-28

### D-010 Design in the Hey Dovo brand
- **Decision:** design work starts from the brand as published on heydovo.com (colours, Funnel Display and Funnel Sans, logo files), researched with the refero-design skill, and is rendered and checked before it is shown.
- **Files:** docs/design/VENDOR_PORTAL.md, .claude/skills/refero-design.
- **Status:** Applied.

### D-011 Skills
- **Decision:** install the refero-design skill and eight Telnyx JavaScript skills (messaging, messaging profiles, WhatsApp, voice, AI assistants, numbers, number settings, verify for Number Lookup). The Telnyx skills are reference only: adding the `telnyx` package is still a dependency decision, and one-time codes stay in auth-security.
- **Files:** .claude/skills, skills-lock.json, CLAUDE.md ("Skills").
- **Status:** Applied.

## 2026-11-29, Step 1 (packages/contracts), first round

### D-012 Shapes the docs do not give
- **Decision:** design the missing shapes from each service's doc, keep them minimal, put them in packages/contracts and mark them v1 draft until that service is built. Follow the conventions (cents, E.164, UUID v7, correlationId, idempotencyKey on writes). Keep `pin.verified`, hold/capture and the confirm shapes exactly as documented. The owner reviews the wallet, auth-security and order-booking tables (packages/contracts/REVIEW.md) before those services are built.
- **Files:** packages/contracts, packages/contracts/REVIEW.md.
- **Status:** Applied.

### D-013 Method groups with no names
- **Decision:** leave out admin settings, flags, audit and reports, user erasure tracking and vendor seller tax details; add them at their service's step.
- **Status:** Applied.

### D-014 Settings
- **Decision:** one typed settings schema with defaults and validation ranges: service fee 250, commission goods 500 / trades 800 bps, accept timeout 10 min, pickup hold 120 min, pickup max 25 km, summary 30 min, link lifetimes, PIN attempts 5, OTP limits, re-verify after 90 days, ETA tolerance 15 min, payout buffer 7 days, refund threshold, wallet limits. Absorb cap `deliveryAbsorbCapCents` = 500: the platform absorbs up to the cap; the customer is never charged more than the summary showed.
- **Files:** packages/contracts/src/settings.
- **Status:** Applied (values later changed by D-026 and D-022).

### D-015 Who did it, and through which door
- **Decision:** the event envelope's actor gains an optional `via`: portal, admin_portal, sms, rcs, whatsapp, voice, mcp or system.
- **Files:** packages/contracts, docs/ARCHITECTURE.md, docs/CONTRACTS.md.
- **Status:** Applied.

### D-016 Top-up link
- **Decision:** one method, `wallet.createTopUpLink(userId, amountCents)`. For the top-up page, api-gateway resolves the link token through auth-security (purpose `topup`) and calls the same method.
- **Status:** Applied. Generalised by D-021.

### D-017 Docs Claude may edit (first round)
- **Decision:** docs/CONTRACTS.md and the envelope section of docs/ARCHITECTURE.md, only to match what lands in packages/contracts, in the same commit.
- **Status:** Superseded by D-027.

### D-018 Four `secret.*` templates
- **Decision:** build four (`secret.exposed_warning`, `secret.otp_in_chat`, `secret.reminder`, `secret.number_hidden`); the pack never defined five.
- **Files:** packages/contracts, docs/CONTRACTS.md.
- **Status:** Applied.

### D-019 Templates
- **Decision:** write the listed templates now. Keys the flows need that have no text are named TODOs in packages/contracts/src/templates/todo.ts, written at the step that sends them. Every key that will be a WhatsApp UTILITY template goes on the Meta submission list in docs/OPEN_ITEMS.md early (approval takes 24 to 48 hours).
- **Status:** Applied.

### D-020 System design checklist
- **Decision:** every step is checked against the 19 points in docs/SYSTEM_DESIGN.md. The two gaps found (an outbox so an event is never lost, and a circuit breaker for providers) are built in step 2.
- **Files:** docs/SYSTEM_DESIGN.md, docs/BUILD_PLAN.md ("In every service step", step 2).
- **Status:** Applied.

## 2026-11-29, Step 1, second round

### D-021 Only api-gateway sees link tokens
- **Decision:** api-gateway resolves a link token through auth-security (checking purpose and expiry), then calls the service with the verified `userId` plus the ref and amount bound to the link. Services never take link tokens as input (auth-security, which issues and resolves them, is the only exception). `wallet.getCheckoutUrl({ userId, refType, refId })`: the wallet checks the payment belongs to that user. `wallet.closeWallet({ userId })` and `user.closeAccount({ userId })`: the gateway calls them only when the link was confirmed with an OTP (step-up, docs/AUTH.md §2).
- **Files:** packages/contracts (auth-security, wallet, user-service, define.ts), services/wallet-payments-service/CLAUDE.md, services/user-service/CLAUDE.md, services/api-gateway/CLAUDE.md, services/auth-security-service/CLAUDE.md, docs/CONTRACTS.md.
- **How it was applied:** a link route can require an OTP on the link (`stepUp: "otp"`): closing an account or a wallet, and a privacy export (AUTH.md §2 lists privacy requests too). `resolveLink` tells the gateway whether an OTP is needed and when one was verified. A contract test fails if any service other than auth-security takes a link token.
- **Open:** `wallet.createConnectOnboardingLink` still takes the vendor's session token so the wallet verifies the payout owner itself; confirm this one exception or switch it to the verified actor. The advisor also suggested passing the link's id (not its token) to `closeWallet` so the wallet can confirm the OTP step with auth-security.
- **Status:** Applied (two questions open).

### D-022 Courier price above the cap once the order is ready
- **Decision:** (a) re-quote every provider once, waiting up to 3 minutes; (b) still above the cap: message the customer with three choices: pay the extra (a new summary, YES, and the PIN if the wallet pays), switch to pickup (delivery fee refunded), or cancel (full refund; the platform pays the vendor for the prepared items); (c) no reply in 10 minutes: book anyway and absorb the extra. Never charge the customer without consent. Alert ops on every absorb above the cap. Staff are no longer in the loop by default.
- **Files:** packages/contracts (order-booking, events, settings, templates), services/order-booking-service/CLAUDE.md, services/admin-service/CLAUDE.md, services/delivery-service/CLAUDE.md.
- **How it was applied:** `delivery.over_cap` goes to agent-orchestrator with the extra and its summary hash; paying the extra is a YES on that summary (`requestExtraConfirmation`), pickup or cancel is `chooseOverCapOption`, matched in code, never by the model. The wallet gains `compensateVendor` and an optional `part` on `hold` / `createPaymentLink` for the extra. `delivery.absorbed_over_cap` alerts ops. Settings: `overCapRequoteWaitMinutes` 3, `overCapReplyMinutes` 10. Removed: `decideDeliveryOverCap`, the `delivery_over_cap` review item and staff approval.
- **Docs still to align:** docs/ALGORITHMS.md §19 step 3, §18 (the `delivery_over_cap` review item), §20 (the `delivery_over_cap` staff approval), §5 (a READY → READY_FOR_PICKUP transition for the pickup choice) and §6 (the compensation entry); the root CLAUDE.md business constant "never more" (now "never more without a new summary and consent").
- **Open:** whether the extra is the whole rise or only the part above the cap; whether commission and tax apply to the vendor's compensation; the advisor suggested a hard ceiling on what is absorbed when the customer does not reply; `part` is an optional addition to the `hold` shape that D-012 keeps as documented.
- **Status:** Applied in the contracts and service docs (questions open).

### D-023 Vendor sign-up
- **Decision:** the applicant creates a Supabase account (email and password, email verified) and must enrol TOTP (AAL2) before applying. api-gateway lets an AAL2 user with no vendor membership call only the applicant endpoints: apply, getApplication and upload URLs for their own application. `vendor.apply` creates the vendor in `applied` status, makes the caller owner and writes `app_metadata { vendor_ids: [id], vendor_role: "owner" }`. Until approval only the onboarding endpoints work. Also: Turnstile, rate limits per IP and per email, one open application per account, and the owner's phone verified by OTP.
- **Files:** packages/contracts (vendor-service, define.ts), services/vendor-service/CLAUDE.md, services/api-gateway/CLAUDE.md.
- **How it was applied:** new proofs `applicant_session` (sign-up routes only: `apply`, `getApplication`, `getApplicationUploadUrl`) and `vendor_session` with `vendorStatus: "any"` for the onboarding routes (`getVendor`, `getUploadUrl`, `updateProfile`, the staff-phone methods, the Stripe Connect link). The owner's phone is verified with the staff-phone methods during onboarding, and approval refuses without it (`PHONE_NOT_VERIFIED`). `APPLICATION_OPEN` for a second application.
- **Docs still to align:** docs/AUTH.md §1, §3 and §8 (2FA "before any access beyond the onboarding pages", and the membership check without the applicant exception), and docs/RLS_POLICIES.md (policies must check the vendor's status as well as membership, since `app_metadata` is written before review).
- **Status:** Applied in the contracts and service docs.

### D-024 A number that is both vendor staff and customer
- **Decision:** no new magic words ("YES MINE" / "OUI MOI" rejected). Vendor commands from such a number must include the order ref (YES D4821, READY D4821). A bare YES or OUI only ever applies to that person's own customer summary. Buttons carry ids, so they are never ambiguous. If a bare YES could still mean either, ask a one-line question instead of guessing.
- **Files:** packages/contracts (templates), services/agent-orchestrator/CLAUDE.md.
- **How it was applied:** `vendor.which_do_you_mean` now asks one line ("Is that for store order D4821? To answer for the store, reply YES D4821.") with a single button; "YES MINE" / "OUI MOI" are gone.
- **Docs still to align:** docs/ALGORITHMS.md §14 (YES without a ref when there is one pending order) and §17 ("A number that is both staff and customer"), and docs/CONVERSATION.md ("Vendor conversation").
- **Status:** Applied in the contracts and service docs.

### D-025 Alert reply codes
- **Decision:** one code answers both YES and NO for an alert. The code (for example 4F9) is a reference to which alert is being answered, uses the no-lookalike alphabet and expires with the alert. A YES by SMS must never by itself unlock money, a PIN reset or a sensitive change, because in a SIM swap the attacker controls SMS: YES can only continue to the secure link plus OTP or PIN step. NO always acts immediately (block or freeze).
- **Open:** the owner asked to be quoted the "step-up hour" section if it means something else. It does (docs/ALGORITHMS.md §14 and §17: a vendor rule for unusual plain SMS commands); the quote and the question went back to the owner on 2026-11-29.
- **Status:** One code for both answers applied in the contracts; the rest open.

### D-026 Refund approvals
- **Decision:** `refundTwoPersonThresholdCents` = 10000 ($100). Refunds decided by policy (vendor declined, auto-cancel, never delivered, missing items with a photo) are system refunds with no staff approval. Staff goodwill refunds: one approver up to $100, two above. Per-staff daily cap `refundStaffDailyCapCents` = 50000 ($500); above it a second approver is needed.
- **Files:** packages/contracts (settings, wallet refund), services/wallet-payments-service/CLAUDE.md, services/auth-security-service/CLAUDE.md, services/admin-service/CLAUDE.md.
- **How it was applied:** system refund reasons carry no approvals and `item_issue` needs the item and a photo; person-decided reasons (`goodwill`, `other`, `dispute_outcome`) always carry approvals; auth-security counts the per-staff daily cap when it redeems them.
- **Open:** the advisor flagged that photo refunds pay out with no person involved (THREAT_MODEL risk 4) and suggested a per-customer limit per 30 days, then a dispute.
- **Status:** Applied.

### D-027 Docs Claude may edit
- **Decision:** Claude may update any service CLAUDE.md, docs/CONTRACTS.md and the envelope section of docs/ARCHITECTURE.md to match what it builds, in the same commit, listed in its summary. Ask before changing docs/SECURITY.md, docs/AUTH.md, docs/RLS_POLICIES.md, docs/ENV.md, docs/THREAT_MODEL.md or docs/ALGORITHMS.md.
- **Status:** Applied (this is how the docs are kept).

### D-028 Vendor portal list methods
- **Decision:** approved as v1 draft, on a `VendorPortalApi` entrypoint per service: order-booking `listVendorOrders`, `listVendorBookings`; catalogue `listVendorProducts`, `listVendorServices`; reviews `listVendorReviews`; wallet `listVendorPayouts`, `getVendorEarnings`. Cursor pagination, at most 50 per page, filters for status and date. The vendor scope always comes from the actor, never from the request.
- **Files:** packages/contracts, docs/CONTRACTS.md, services/order-booking-service/CLAUDE.md, services/catalogue-quotes-service/CLAUDE.md, services/reviews-disputes-service/CLAUDE.md, services/wallet-payments-service/CLAUDE.md.
- **How it was applied:** all seven, plus `getVendorStatement` moved to the actor. Every vendor-portal method now takes the verified vendor `actor` (docs/AUTH.md §6) and no separate vendor or staff id.
- **Status:** Applied.

### D-029 Record every decision
- **Decision:** every decision from these rounds goes in this file (date, question, decision, affected files).
- **Status:** Applied.

### D-030 The owner's security update (AUTH, RLS_POLICIES, ENV, THREAT_MODEL)
- **Decision:** the owner added docs/AUTH.md, docs/RLS_POLICIES.md, docs/ENV.md, docs/THREAT_MODEL.md, `.gitignore`, `.dev.vars.example` per service and `.env.example` per app, and updated docs/SECURITY.md, CLAUDE.md, README.md, docs/BUILD_PLAN.md (steps 0, 3, 6 and 23 in this repo's numbering), docs/OPEN_ITEMS.md and the service docs. The update was built from the original pack, so it was merged on top of the repo (three-way, the original pack as the base) rather than copied over it.
- **Status:** Applied. Conflicts with earlier decisions are listed under D-003, D-022 and D-023.

## 2026-11-30

### D-031 Fable as advisor
- **Decision:** with the main session on Opus 5.5, use Fable 5.2 as the advisor for design calls (D-001).
- **How it was applied:** a Fable review of decisions D-021 to D-028 against the new AUTH, RLS_POLICIES, ENV and THREAT_MODEL docs; its recommendations were applied where they follow from a decision or from AUTH.md, and the rest are listed as open questions under each decision.
- **Status:** Applied.

### D-032 Applied from docs/AUTH.md while implementing D-021 to D-028
These follow from the owner's own AUTH.md rather than a new answer; listed so they are not mistaken for designs.
- The verified actor shapes of AUTH.md §6 replace the earlier `VendorActor {kind, staffId, via}` and the staff id fields.
- A privacy export needs an OTP on the link (AUTH.md §2 step-up table), like closing an account.
- The first spend after 90 days without activity, a secret exposure or a PIN reset needs an OTP before the PIN (`OTP_REQUIRED`).
- A PIN reset after 90+ days without activity needs a support identity check: block and review item `inactive_reset`.
- Setting names `pinResetCooldownCents` / `pinResetCooldownHours`, as in AUTH.md §2.
- `approveStaffAction` is open to the staff owner as well (AUTH.md §7) and needs a fresh 2FA (AUTH.md §4).
- Vendor managers can read earnings and statements (AUTH.md §7 "view").
- The top-up page reaches `createTopUpLink` through the wallet's `SecurePagesApi`, not `AgentReadApi` as the update's wallet doc had it, so api-gateway cannot read balances (least privilege).
- **Status:** Applied.

### D-033 Step 0 additions from the owner's update
- **Decision:** (owner's request, "can we do those ones?") add the two Step 0 items from the update: a gitleaks pre-commit hook and the start-up env check in the Worker template (docs/ENV.md, rules 8 and 9). GitHub Actions were already pinned to commit SHAs.
- **How it was applied:** `.githooks/pre-commit` runs gitleaks on the staged changes and is switched on by the root `prepare` script during `pnpm install` (no new dependency); `scripts/check-pre-commit-hook.sh` proves in CI that it blocks a secret and passes a clean change. `templates/worker/src/lib/env.ts` checks the env before every request and RPC call, answers a generic 503 on a problem and logs only the variable names; `LOG_LEVEL` now filters the logger.
- **Files:** .githooks/pre-commit, scripts/check-pre-commit-hook.sh, package.json, .github/workflows/ci.yml, templates/worker (src/lib/env.ts, src/lib/logger.ts, src/index.ts, wrangler.jsonc, .dev.vars.example, tests, README), README.md.
- **Status:** Applied.
