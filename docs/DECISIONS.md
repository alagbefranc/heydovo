# Hey Dovo — Decisions

Every decision the owner made in a question-and-answer round, dated, so later sessions follow it. Read this before coding (root CLAUDE.md, golden rule 2).

- A decision here wins over an older doc until that doc is updated. "Docs still to align" names those docs; they are updated only with the owner's OK when they are on the protected list (SECURITY, AUTH, RLS_POLICIES, ENV, THREAT_MODEL, ALGORITHMS), except an edit that only brings one in line with a decision already logged here (standing permission, D-052).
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
- **Status:** Partly applied. The repo docs were aligned on 2026-11-30 (D-040); only the heydovo.com copy (outside this repo) still names DoorDash.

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
- **Status:** Applied. Colours and their roles superseded on the public website by D-065 (2026-12-01); the fonts and the logo files stand, and the portals keep these colours until their own steps decide.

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
- **Status:** Applied. The two open questions were answered by D-036 (payout setup takes the actor) and D-038 (`verifyStepUp` before closing a wallet).

### D-022 Courier price above the cap once the order is ready
- **Decision:** (a) re-quote every provider once, waiting up to 3 minutes; (b) still above the cap: message the customer with three choices: pay the extra (a new summary, YES, and the PIN if the wallet pays), switch to pickup (delivery fee refunded), or cancel (full refund; the platform pays the vendor for the prepared items); (c) no reply in 10 minutes: book anyway and absorb the extra. Never charge the customer without consent. Alert ops on every absorb above the cap. Staff are no longer in the loop by default.
- **Files:** packages/contracts (order-booking, events, settings, templates), services/order-booking-service/CLAUDE.md, services/admin-service/CLAUDE.md, services/delivery-service/CLAUDE.md.
- **How it was applied:** `delivery.over_cap` goes to agent-orchestrator with the extra and its summary hash; paying the extra is a YES on that summary (`requestExtraConfirmation`), pickup or cancel is `chooseOverCapOption`, matched in code, never by the model. The wallet gains `compensateVendor` and an optional `part` on `hold` / `createPaymentLink` for the extra. `delivery.absorbed_over_cap` alerts ops. Settings: `overCapRequoteWaitMinutes` 3, `overCapReplyMinutes` 10. Removed: `decideDeliveryOverCap`, the `delivery_over_cap` review item and staff approval.
- **Docs still to align:** docs/ALGORITHMS.md §19 step 3, §18 (the `delivery_over_cap` review item), §20 (the `delivery_over_cap` staff approval), §5 (a READY → READY_FOR_PICKUP transition for the pickup choice) and §6 (the compensation entry); the root CLAUDE.md business constant "never more" (now "never more without a new summary and consent").
- **Open:** whether the extra is the whole rise or only the part above the cap; whether commission and tax apply to the vendor's compensation; the advisor suggested a hard ceiling on what is absorbed when the customer does not reply; `part` is an optional addition to the `hold` shape that D-012 keeps as documented.
- **Status:** Applied. The open questions were answered by D-037; the docs were aligned under D-040.

### D-023 Vendor sign-up
- **Decision:** the applicant creates a Supabase account (email and password, email verified) and must enrol TOTP (AAL2) before applying. api-gateway lets an AAL2 user with no vendor membership call only the applicant endpoints: apply, getApplication and upload URLs for their own application. `vendor.apply` creates the vendor in `applied` status, makes the caller owner and writes `app_metadata { vendor_ids: [id], vendor_role: "owner" }`. Until approval only the onboarding endpoints work. Also: Turnstile, rate limits per IP and per email, one open application per account, and the owner's phone verified by OTP.
- **Files:** packages/contracts (vendor-service, define.ts), services/vendor-service/CLAUDE.md, services/api-gateway/CLAUDE.md.
- **How it was applied:** new proofs `applicant_session` (sign-up routes only: `apply`, `getApplication`, `getApplicationUploadUrl`) and `vendor_session` with `vendorStatus: "any"` for the onboarding routes (`getVendor`, `getUploadUrl`, `updateProfile`, the staff-phone methods, the Stripe Connect link). The owner's phone is verified with the staff-phone methods during onboarding, and approval refuses without it (`PHONE_NOT_VERIFIED`). `APPLICATION_OPEN` for a second application.
- **Docs still to align:** docs/AUTH.md §1, §3 and §8 (2FA "before any access beyond the onboarding pages", and the membership check without the applicant exception), and docs/RLS_POLICIES.md (policies must check the vendor's status as well as membership, since `app_metadata` is written before review).
- **Status:** Applied; AUTH.md and RLS_POLICIES.md aligned under D-040.

### D-024 A number that is both vendor staff and customer
- **Decision:** no new magic words ("YES MINE" / "OUI MOI" rejected). Vendor commands from such a number must include the order ref (YES D4821, READY D4821). A bare YES or OUI only ever applies to that person's own customer summary. Buttons carry ids, so they are never ambiguous. If a bare YES could still mean either, ask a one-line question instead of guessing.
- **Files:** packages/contracts (templates), services/agent-orchestrator/CLAUDE.md.
- **How it was applied:** `vendor.which_do_you_mean` now asks one line ("Is that for store order D4821? To answer for the store, reply YES D4821.") with a single button; "YES MINE" / "OUI MOI" are gone.
- **Docs still to align:** docs/ALGORITHMS.md §14 (YES without a ref when there is one pending order) and §17 ("A number that is both staff and customer"), and docs/CONVERSATION.md ("Vendor conversation").
- **Status:** Applied; the docs were aligned under D-041 and D-042. The "reply YES D4821" wording is superseded by D-039 (no command words).

### D-025 Alert reply codes
- **Decision:** one code answers both YES and NO for an alert. The code (for example 4F9) is a reference to which alert is being answered, uses the no-lookalike alphabet and expires with the alert. A YES by SMS must never by itself unlock money, a PIN reset or a sensitive change, because in a SIM swap the attacker controls SMS: YES can only continue to the secure link plus OTP or PIN step. NO always acts immediately (block or freeze).
- **Open:** the owner asked to be quoted the "step-up hour" section if it means something else. It does (docs/ALGORITHMS.md §14 and §17: a vendor rule for unusual plain SMS commands); the quote and the question went back to the owner on 2026-11-29.
- **Status:** Applied. The step-up hour question was answered by D-034.

### D-026 Refund approvals
- **Decision:** `refundTwoPersonThresholdCents` = 10000 ($100). Refunds decided by policy (vendor declined, auto-cancel, never delivered, missing items with a photo) are system refunds with no staff approval. Staff goodwill refunds: one approver up to $100, two above. Per-staff daily cap `refundStaffDailyCapCents` = 50000 ($500); above it a second approver is needed.
- **Files:** packages/contracts (settings, wallet refund), services/wallet-payments-service/CLAUDE.md, services/auth-security-service/CLAUDE.md, services/admin-service/CLAUDE.md.
- **How it was applied:** system refund reasons carry no approvals and `item_issue` needs the item and a photo; person-decided reasons (`goodwill`, `other`, `dispute_outcome`) always carry approvals; auth-security counts the per-staff daily cap when it redeems them.
- **Open:** the advisor flagged that photo refunds pay out with no person involved (THREAT_MODEL risk 4) and suggested a per-customer limit per 30 days, then a dispute.
- **Status:** Applied. The open point was answered by D-038.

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
- The first spend after 90 days without activity, a secret exposure or a PIN reset needs an OTP before the PIN (`OTP_REQUIRED`). (Since D-051: a PIN exposure only, not a card.)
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

## 2026-11-30, third round (answers to the open questions of D-021 to D-026)

### D-034 Vendor step-up hour
- **Question:** D-025 asked whether "step-up hour" meant something else (docs/ALGORITHMS.md §14 and §17: every vendor command needs a code for an hour after unusual plain SMS activity). Keep it, and how is the code delivered?
- **Decision:** keep it. The code is secret: shown in the vendor portal (logged in with 2FA) and sent to the owner by push and email, never by SMS to the same number. One code covers any vendor action in that hour. At most 3 wrong tries; then vendor actions from that number are blocked for the rest of the hour (portal only) and the owner is alerted.
- **Files:** packages/contracts (auth-security `getStepUpCode`, `listStepUpCodes`, `verifyActionCode` note; settings `codeMaxTries.vendorStepUp` = 3), docs/CONTRACTS.md, services/auth-security-service/CLAUDE.md, services/notification-service/CLAUDE.md, services/agent-orchestrator/CLAUDE.md; template `vendor.stepup_code_required` (D-043).
- **Status:** Applied in the contracts and service docs; docs/ALGORITHMS.md §14 and §17 under D-040 and D-042.

### D-035 "That wasn't me" freezes; unfreezing
- **Question:** may a customer's "this wasn't me" freeze the account, and how is it answered by SMS?
- **Decision:** yes. On RCS and WhatsApp a button whose id carries the alert id. By SMS a typed reply with the alert code ("not me 4F9"); the agent may read natural wording, but the code is checked in code, never by the model. At most 3 wrong codes per alert, then typed freezes stop for that alert. A freeze blocks wallet spending and voids open PIN and payment links. Unfreezing needs the secure link, an OTP and the PIN. "Yes, it was me" never unlocks anything.
- **Files:** packages/contracts (auth-security `freeze` with `phoneE164` + `code`, `unfreeze`, link purpose `unfreeze`, `refType: alert` on action codes, settings `codeMaxTries.notMe` = 3), docs/CONTRACTS.md, services/auth-security-service/CLAUDE.md, services/agent-orchestrator/CLAUDE.md, services/api-gateway/CLAUDE.md, services/wallet-payments-service/CLAUDE.md; templates `security.was_this_you`, `security.frozen`, `security.unfrozen` (D-043).
- **Status:** Applied in the contracts and service docs.

### D-036 Payout setup takes the verified actor
- **Question:** D-021 left `wallet.createConnectOnboardingLink` taking the vendor's session token. Keep the exception or switch to the actor?
- **Decision:** switch to the actor; no token exception. The wallet's `VendorPortalApi` checks role = owner, AAL2 and a 2FA step-up within 10 minutes. Every payout account change emails the owner.
- **Files:** packages/contracts (wallet `createConnectOnboardingLink({actor, twoFactorAt, idempotencyKey})`, event `payout_account.changed`, `freshTwoFactor` on vendor and staff session proofs, `twoFactorAt` from the session checks; auth-security `verifyVendorSession` callers: api-gateway only), docs/CONTRACTS.md, services/wallet-payments-service/CLAUDE.md, services/auth-security-service/CLAUDE.md, services/api-gateway/CLAUDE.md, services/notification-service/CLAUDE.md, services/admin-service/CLAUDE.md.
- **How it was applied:** api-gateway checks the fresh 2FA before routing and passes `twoFactorAt`, so the wallet checks the 10 minutes again. A contract test now fails if any service other than auth-security takes a session token.
- **Status:** Applied.

### D-037 Courier above the cap: what the customer pays, and a ceiling
- **Question:** D-022's open points: the whole rise or only the part above the cap; commission and tax on the vendor's compensation; a ceiling on what is absorbed without a reply; `part` on `hold`.
- **Decision:** the customer pays only the part above the cap. Under $1 (`deliveryAskMinCents` = 100) the platform absorbs it without asking. The vendor is paid the items subtotal minus the normal commission, tax [CONFIRM with the accountant], no customer tax. Hard ceiling `deliveryAbsorbMaxCents` = 1500: with no reply and a rise above $15, do not book; cancel with a full refund, pay the vendor, alert ops (staff may book by hand). `part` on `hold` is fine: additive, optional, versioned, and part of the idempotency key and of the ledger's unique key.
- **Files:** packages/contracts (settings, events `delivery.over_cap` note, `delivery.absorbed_over_cap` cause `below_ask_minimum`, new `delivery.over_cap_cancelled`; wallet `hold` and `compensateVendor` notes), docs/CONTRACTS.md, CLAUDE.md (business constants), services/order-booking-service/CLAUDE.md, services/wallet-payments-service/CLAUDE.md, services/admin-service/CLAUDE.md, services/notification-service/CLAUDE.md, services/agent-orchestrator/CLAUDE.md.
- **Derived (flagged to the owner):** an extra the customer agreed to but did not pay in time is treated like no reply (absorbed up to $15, cancelled above).
- **Status:** Applied in the contracts and service docs; docs/ALGORITHMS.md §19 under D-040.

### D-038 Photo refunds limited; closing a wallet confirms its step-up
- **Question:** D-026's open point (photo refunds pay out with no person involved) and D-021's (how the wallet confirms the OTP step before closing).
- **Decision:** photo refunds stay automatic, capped at 2 per customer per rolling 30 days and $75 per 30 days; beyond that, staff review (not a denial); flag repeat patterns across vendors. Closing a wallet: auth-security issues a short-lived step-up assertion (userId, purpose `close_wallet`, verifiedAt) and the wallet calls `auth-security.verifyStepUp(...)` before closing.
- **Files:** packages/contracts (settings `photoRefunds`; wallet `refund` error `REVIEW_REQUIRED` and event `refund.review_required`; review item `photo_refund_review`; auth-security `verifyStepUp`), docs/CONTRACTS.md, services/wallet-payments-service/CLAUDE.md, services/admin-service/CLAUDE.md, services/auth-security-service/CLAUDE.md.
- **How it was applied:** the wallet enforces the limit, because it holds the ledger and is the only service that moves money: over the limit nothing moves, it answers `REVIEW_REQUIRED` and publishes `refund.review_required`, and admin-service opens the review item.
- **Status:** Applied.

### D-039 No command words for customers (and vendors)
- **Question:** should messages tell people what to type?
- **Decision:** no. Dovo asks naturally ("Want me to place it?"); a typed YES / NO still works silently. Only STOP / ARRÊT is shown, where law or carriers require it (marketing). Security alerts ask "Was this you?" with buttons and a coded SMS fallback. Pickup codes stay. The owner's new docs/CONVERSATION.md §5 applies the same to vendors: short forms still work, but Dovo never asks vendors to use them.
- **Files:** docs/CONVERSATION.md (D-041), packages/contracts (templates, agent tool guard text), docs/CONTRACTS.md, services/agent-orchestrator/CLAUDE.md, services/notification-service/CLAUDE.md, services/messaging-gateway/CLAUDE.md, packages/contracts/CLAUDE.md.
- **How it was applied:** the SMS reply codes of D-006 (READY for a delivery order, PAUSE, a cancellation that costs the customer money) stay, because they defend against a faked sender; only their wording changes ("When it's ready, just tell me and add 4F9"). Supersedes the "reply YES D4821" wording of D-024.
- **Status:** Applied in the contracts and service docs.

### D-040 Protected docs aligned with D-003 and D-021 to D-039
- **Question:** may the protected docs be updated to match these decisions?
- **Decision:** yes, for docs/ALGORITHMS.md §5, §6, §14, §17 to §20, docs/AUTH.md §1, §3 and §8, docs/RLS_POLICIES.md, docs/CONVERSATION.md and the DoorDash mentions (AUTH, ENV, THREAT_MODEL, SECURITY, the delivery example). RLS: the vendor's status travels in the actor (api-gateway sets `app.vendor_status` from vendor-service, cached briefly); operational tables (customer-visible catalogue writes, orders, payouts) need an approved vendor; applicants (`applied`, `under_review`) reach only their own onboarding rows (vendor profile, locations, documents); catalogue search hides vendors that are not approved. Log each change here.
- **What changed:**
  - docs/ALGORITHMS.md: §3 the delivery fee is never more without a new summary and consent; §5 READY → READY_FOR_PICKUP (over-cap pickup) and READY → CANCELLED (over-cap cancel or the $15 ceiling); §6 the `delivery_extra` hold, the vendor compensation entry (items minus commission, tax [CONFIRM]), the ledger unique key and the idempotency key with `part`, closing a wallet through `verifyStepUp`; §7 the PIN-reset cooldown names, `inactive_reset`, the OTP before a spend, `security.was_this_you` for the reset alert; §8 the `unfreeze` link (30 min, [CONFIRM]); §12 over-cap refunds and the photo refund limits; §14 vendor mode (D-042); §17 natural messages through the vendor tools, `actions` on action records, the step-up column in "What each action needs", the dual-role rule without magic words, step-up codes never by SMS; §18 the PIN-reset cooldown and `inactive_reset` rows, the Frozen row (button, link or coded SMS reply; open links voided; the owner's own unfreeze), "Was this you?", review items `inactive_reset` and `photo_refund_review` (the `delivery_over_cap` item removed); §19 step 3 rewritten for D-022 and D-037; §20 system refunds, the $100 threshold, the per-staff daily cap, staff approvals open to owner, finance and support with a fresh 2FA, the `close_wallet` approval action (the `delivery_over_cap` approval removed); §24 linking refused under `inactive_reset`.
  - docs/AUTH.md: §1 AAL2 for all vendor staff, DoorDash removed; §3 sign-up as in D-023, membership never opens operational access by itself, payout account changes as in D-036; §8 the applicant exception and the vendor status check, with two tests.
  - docs/RLS_POLICIES.md: `app.vendor_status` and `ctx.vendor_status()`; "Vendor status travels in the actor"; approved required on catalogue writes and public reads, orders, payouts and the vendor inbox; onboarding rows open to any status; a `notify.vendor_status_cache` table; three new required tests.
  - docs/ENV.md, docs/THREAT_MODEL.md, services/delivery-service/.dev.vars.example: DoorDash removed. THREAT_MODEL also gains rows for a faked or SIM-swapped vendor SMS, a faked "not me", an applicant acting as a live vendor, the payout owner check, and the photo refund caps (risk 4). docs/SECURITY.md never named DoorDash.
  - packages/contracts: `VendorActor` gains `vendorStatus`; new event `vendor.status_changed` so the status caches follow every change (a vendor's status had no event of its own for paused, rejected or closed). services/api-gateway/CLAUDE.md sets `app.vendor_status`.
- **Open (for the owner):** before approval, may the owner see only their own `vendor_staff` row (needed to verify the owner's phone) [CONFIRM in RLS_POLICIES]; hours and closures were made approved-only, following the list literally; "paused" in RLS means the vendor status, not a store paused for the day.
- **Docs still to align (protected, not in the list above):** docs/SECURITY.md (line 105 "never a typed command", line 104 "post-reset cap", line 53 the ledger key without `part`), docs/ALGORITHMS.md §4 (the YES matcher; CONVERSATION.md §3 now uses a consent check with an isolated classifier).
- **Status:** Applied (questions above open).

### D-041 docs/CONVERSATION.md replaced with the full-agent version
- **Decision:** the owner's full-agent CONVERSATION.md replaces the old one. Dovo is a full agent (any input, multi-step plans, background tasks, memory with permission, proactive help, household questions, handoff). No command words. Approval is natural but checked in code: a button or an obvious approval word, otherwise an isolated classifier that sees only the summary and the customer's latest message (`approve | change | decline | question | unclear`); the PIN or checkout always follows. Vendors talk naturally (§5). "Was this you?" security alerts (§6). Marketing ends with the STOP line (§7.9). Up to 12 tool calls per turn (§10).
- **Files:** docs/CONVERSATION.md; aligned to it: packages/contracts (agent tool guard text), docs/CONTRACTS.md (agent tools table), CLAUDE.md ("Product principle" now points to §1, §3 and §5; the "Guiding principle" heading no longer exists), docs/design/VENDOR_PORTAL.md, docs/BUILD_PLAN.md step 16, services/agent-orchestrator/CLAUDE.md, services/messaging-gateway/CLAUDE.md, services/notification-service/CLAUDE.md.
- **Open (for the owner):** the vendor example "I'll book the driver for then" books the courier at acceptance, but ALGORITHMS §19 books at ready, and booking at acceptance would let an accept (which needs no code) book a courier, the thing the READY code prevents. Kept §19 [CONFIRM]. CONVERSATION §8 calls the courier delay `delivery.delayed`; the contracts have `delivery.short_delay` (not renamed, question to the owner). (Superseded in part by D-059: the courier is booked at vendor acceptance, with the pickup time set to the ready time, where Uber Direct supports a scheduled pickup [CONFIRM], otherwise at ready; not built until D-059's [CONFIRM]s are answered, so the courier is booked at ready until then (docs/ALGORITHMS.md §11); the `delivery.delayed` name is still open.)
- **Status:** Applied (questions above open).

### D-042 ALGORITHMS §14 in vendor mode
- **Decision:** (owner's request with D-041) apply the vendor-mode part of CONVERSATION.md §5 to ALGORITHMS §14.
- **What changed in §14:** retitled "Vendors by text"; verified staff numbers get a vendor-mode agent with vendor tools only, reading natural messages ("got it, ready in 20", "out of palm oil", "close early today"); every action is confirmed back with the ref; "the model reads, the tools act" (role, location, state and first-action-wins checks as on the dashboard; codes checked in code; the pickup code still needed); "ask, don't guess" (one-line question when a message could mean more than one order); short forms parsed in code but never asked for; the SMS reply codes of D-006 kept, worded without keywords ("When it's ready, just tell me and add 4F9", "Close orders for the rest of today? If yes, reply with 9CX"); the 5-wrong-codes rule unchanged; the step-up hour as in D-034 (secret code, portal and owner push/email, never SMS, one code per hour, 3 tries, dashboard only); a costly customer cancellation by SMS needs a reply with the code, not "YES <code>".
- **Read literally (flagged to the owner):** "every vendor action from that number" during a step-up hour includes WhatsApp, and a handover then needs both the pickup code and the step-up code.
- **Status:** Applied.

### D-043 Template keys for the full-agent conversation
- **Decision:** (owner's request with D-041) new keys `security.was_this_you`, `security.frozen`, `security.unfrozen`, `vendor.stepup_code_required`, `marketing.footer_stop`.
- **How it was applied:** `security.was_this_you` replaces `pin.reset_alert` (one alert for a PIN reset, a new device or number change, or an unusual payment attempt; "Yes, it was me" / "That wasn't me" buttons; the alert code on SMS, "not me 4F9"). `security.frozen` and `security.unfrozen` replace `account.frozen` and `account.unfrozen`; `security.frozen` carries the unfreeze link. `vendor.stepup_code_required` replaces `vendor.step_up` and never contains the code. `marketing.footer_stop` is the STOP / ARRÊT line, the only keyword any template shows. Every template now asks naturally (D-039): the summaries end "Want me to place the order?" with a "Place order" button; vendor plain forms name the ref and ask in plain words; reply codes are asked for in plain words. `vendor.sms_locked` gains `lock` (reply codes, or 3 wrong step-up codes: dashboard only). `vendor.accepted_ready_prompt` gains `readyBy`. `muse.linked` asks "Was this you?" with the alert code instead of a link. TODO keys renamed to match CONVERSATION §8: `booking.completed` → `booking.done`, `order.declined` → `order.vendor_declined`; new TODO `task.working_on_it`. 51 templates, 18 for vendors.
- **Files:** packages/contracts (src/templates, tests, fixtures, CLAUDE.md), docs/CONTRACTS.md, docs/OPEN_ITEMS.md (Meta list), services/messaging-gateway/CLAUDE.md.
- **Open (for the owner):** CONVERSATION §8 names `delivery.delayed`; the contracts keep `delivery.short_delay` until you confirm the rename. The French copy still needs a native speaker (`FRENCH_COPY`).
- **Status:** Applied.

### D-044 Hey Dovo Workers use heydovo.com addresses, never the shared workers.dev one
- **Question:** the first dev deploy showed at `heydovo-worker-template-dev.edgemail.workers.dev`. Why "edgemail"?
- **Decision:** (owner: "create a new worker for heydovo and let's move any edgemail") the Cloudflare account that holds heydovo.com also hosts the owner's other projects, and its one `*.workers.dev` subdomain is named after one of them (edgemail). Renaming it would change every Worker in the account. So Hey Dovo Workers never use workers.dev or its preview URLs; each deployed environment gets a heydovo.com hostname (a Workers Custom Domain, DNS and certificate made by Cloudflare). The dev template is at `template-dev.heydovo.com`.
- **Files:** templates/worker/wrangler.jsonc (`workers_dev` and `preview_urls` off everywhere, the dev custom domain), .github/workflows/deploy-dev.yml (health check on the heydovo.com address; the token's three permissions listed).
- **Owner action:** add Zone > Workers Routes > Edit on heydovo.com to the CI token. `heydovo-preview` and `heydovo-vendor-preview` are not deployed from this repo; give them heydovo.com custom domains in the dashboard and switch off their workers.dev routes.
- **Open:** at launch, consider a Cloudflare account of Hey Dovo's own (move the heydovo.com zone), so a token or member of the shared account cannot change Hey Dovo's Workers and the other projects' cannot reach Hey Dovo (docs/ENV.md rule 6, least privilege).
- **Status:** Applied in the repo; the deploy waits for the token permission.

### D-045 An independent Fable review before every commit
- **Question:** the owner wants a second pair of eyes on Claude's work, not anchored on Claude's own view ("independent model (Fable). you can add this too").
- **Decision:** a separate Fable 5.2 subagent reviews Claude's changes against the specs (root CLAUDE.md, the docs, the owner's decisions here), never given the author's reasoning. It only reports findings, ranked, each with a concrete failure scenario; Claude fixes the ones it verifies within the task's scope, asks the owner about the rest, and tells the owner what was found, fixed and left open. Security-sensitive changes also get the security pass (D-001).
- **Files:** CLAUDE.md ("How to run a session", step 7).
- **How it was applied:** Claude read "add this too" as a review of the final staged diff before every commit [owner to confirm]. Today's two earlier commits (cfa15a0, 98abd9d) were reviewed after the fact; this entry's own commit was reviewed before it.
- **Status:** Applied (the "every commit" reading open).

### D-046 Independent review of the 2026-11-30 commits: what was fixed
- **Question:** what did the first independent Fable review (D-045) of cfa15a0 and 98abd9d find? The money path (summary + approval + PIN or checkout), tokens, secrets, DoorDash removal and the money fixtures were found sound; the freeze/unfreeze design was the weak point.
- **Fixed (mistakes or overreach on Claude's side):**
  - The `unfreeze` page could not work: `resolveLink`, `startOtp` and `verifyOtp` did not accept the `unfreeze` link, and `OtpPurpose` had no `unfreeze`. Added; `startOtp` never answers ACCOUNT_FROZEN on that page.
  - `unfreeze` could not refuse a freeze the owner may not lift: it now answers BLOCK_NOT_LIFTABLE unless the freeze came from the owner's own "That wasn't me"; `security.frozen` (with its unfreeze link) is only for that kind of freeze.
  - The text door had no source for the new `VendorActor.vendorStatus`: `getStaffByPhone` now returns it, so it is never hardcoded.
  - `closeWallet`: OTP_REQUIRED added (and on `user.closeAccount`); the owner's own closing needs the step-up, a staff closing (approvals, also when user-service passes them on) does not; the step-up lasts `closeWalletStepUpMinutes` (10).
  - During a step-up hour only the step-up code is accepted (a reply code or a button from that number is refused); the step-up code is stored encrypted, not hashed, because the portal shows it.
  - Wrong typed "not me" codes: the reply names no alert, so a wrong code counts against each alert open for that phone; 3 stop typed freezes for those alerts, and a new alert starts with its own 3 tries (as the owner decided, "per alert").
  - Settings: `deliveryAbsorbMaxCents` can no longer be set below `deliveryAbsorbCapCents`; a ceiling cancel first releases any open `delivery_extra` hold or link.
  - Claude had extended the consent classifier to cancellations and the over-cap choice. Reverted: the classifier is only for approving a summary (a PIN or checkout follows); a cancellation or an over-cap choice needs a button or an obvious word, matched in code, otherwise Dovo asks again (as ALGORITHMS §14 and §19 say).
  - The dual-role question (`vendor.which_do_you_mean`) had no usable SMS answer. Proposed, not applied as a rule [owner to confirm]: a yes as the next message within 10 minutes, with no customer summary sent since, answers it.
  - The Worker template carried a public route every service would copy: the comment and README now say to remove it; internal services get no public hostname. D-044 is read that way. The health check runs with `pipefail`.
  - `security.not_me_link` no longer says a typed message can't freeze. BUILD_PLAN step 2 describes the consent fast path instead of the old YES matcher.
- **Files:** packages/contracts (domain, auth-security, wallet, vendor-service, settings, order-booking events, agent tool guards, templates, fixtures, tests), docs/CONTRACTS.md, docs/BUILD_PLAN.md, services/agent-orchestrator/CLAUDE.md, templates/worker (wrangler.jsonc, README.md), .github/workflows/deploy-dev.yml.
- **Second review:** an independent pass over these fixes found three problems in them (per-phone code counting broke "per alert"; a staff account closing through user-service would have failed the step-up; the dual-role answer overrode ALGORITHMS §17); all three were corrected before the commit.
- **Open (for the owner):** the dual-role answer rule; self-unfreeze after an attacker's PIN reset; a link fallback in the SMS "Was this you?"; vendor-mode tools as a contract; the step-up lock-out a spoofer can trigger; paused or closed vendors seeing their in-flight orders and payouts; protected docs still describing the old YES matcher (SECURITY.md lines 38, 48, 53, 104, 105; THREAT_MODEL.md line 57; AUTH.md §2 has no unfreeze row; ALGORITHMS §4 and the §17 dual-role answer).
- **Status:** Applied (questions above open).

## 2026-11-30, fourth round ("all recommended")

### D-047 Answers to the review's security questions (D-046)
- **Question:** the open questions of D-046, each with a recommended answer; the owner accepted all the recommendations.
- **Decision:**
  1. No self-unfreeze while a PIN-reset cooldown or a SIM-change block is active (after a SIM swap the link, the OTP and the new PIN can all be the attacker's): staff only then.
  2. After 3 wrong step-up codes, vendor actions from that number by SMS and RCS are off for the rest of the hour; WhatsApp (verified sender, still with the step-up code) and the dashboard keep working. Supersedes "every channel, portal only" in D-034.
  3. The vendor-mode agent's tools and guards are designed in packages/contracts for the owner's review before step 16.
  4. The SMS form of a "Was this you?" alert carries the alert code and the secure `not_me` link (a fallback once typed tries are used up; it can only freeze).
  5. After `vendor.which_do_you_mean`, a yes as the very next message from that number, within 10 minutes and with no customer summary sent since, answers it.
  6. A paused or closed vendor keeps read-only access to its own in-flight orders and bookings, payouts, earnings and statements; writes stay approved-only.
  7. The protected docs are aligned with D-034 to D-046 and these answers.
- **Files:** packages/contracts (`unfreeze` note, `verifyActionCode` note, `vendorStatus: "approved_or_inactive"` on the five read routes, "Was this you?" templates with `notMeUrl`, `vendor.sms_locked`, tests), docs/CONTRACTS.md, docs/BUILD_PLAN.md (step 16 prerequisite), services/agent-orchestrator, auth-security-service, api-gateway, order-booking-service, wallet-payments-service CLAUDE.md; docs/ALGORITHMS.md, docs/SECURITY.md, docs/THREAT_MODEL.md, docs/AUTH.md, docs/RLS_POLICIES.md, docs/CONVERSATION.md §5 and §6 (one sentence each).
- **How it was applied (docs):** a paused or closed vendor may read all of its own order, booking and payout rows, history included (its own data, no writes). The protected docs and CONVERSATION.md §5, §6 and the §9 alert example were aligned in a separate commit.
- **Status:** Applied (3 is a task before step 16).

### D-048 Step 2 decisions
- **Question:** the four questions of the Step 2 (packages/sdk) plan.
- **Decision:**
  1. Reply, alert and step-up codes have at least one letter and one digit and are never digits followed only by letters (4F9 and R2D are codes; 9CX, 5PM, YES are not); pickup codes have at least one letter and one digit. Draft contract change.
  2. Only a well-formed code that fails verification counts as a wrong try; a mistyped code is re-prompted (capped as before).
  3. STOP / ARRÊT always unsubscribe. On a verified vendor staff number, HELP / AIDE gets the vendor help (with the support line carriers require) and REPRENDRE opts back in if the number had unsubscribed, otherwise resumes the store.
  4. In step 2, Claude may add the fake-import lint rule in packages/config and the outbox entry in docs/RLS_POLICIES.md.
- **How it was applied:** `ActionCode` and `PickupCode` regexes (shared by the generator and the sdk parser), sample codes 7KQ → 7K3 and 9CX → 9C4. messaging-gateway keeps STOP/ARRÊT and opting back in, and passes HELP / AIDE / REPRENDRE to the agent, which knows staff numbers (no new caller permission needed).
- **Files:** packages/contracts (primitives, fixtures, tests), docs/CONTRACTS.md, docs/BUILD_PLAN.md (step 2 "Done when"), packages/sdk/CLAUDE.md, services/messaging-gateway, agent-orchestrator, auth-security-service, order-booking-service CLAUDE.md, docs/ALGORITHMS.md §14, §16, §17, docs/RLS_POLICIES.md.
- **Open (for step 3):** two conventions for internal database access predate this: docs/RLS_POLICIES.md treats background work as actor kind `system`, while docs/SECURITY.md and vendor-service use `app.scope = 'internal'` (the outbox entry follows `app.scope`). Settle one with the first service's RLS baseline. (Settled in D-054: `system` only.)
- **Status:** Applied.

### D-049 TypeSafe skill
- **Question:** the owner asked to install the TypeSafe skill and use it on this project; which installation method?
- **Decision:** the recommended one: the skill goes in the repo's `.claude/skills/typesafe-ai`, pinned in `skills-lock.json` (commit 302eea6), like the Telnyx and Refero skills, so every session has it. Claude read the whole skill first: guidance only, MIT, no scripts.
- **How it applies:** the skill guides design of model judgments (CLAUDE.md "Skills"). Using TypeSafe in the product is a separate decision: a new AI provider, a privacy check, a THREAT_MODEL boundary and `TYPESAFE_API_KEY` for one service. The API key the owner pasted in chat is treated as exposed: rotate it and add the new one to the environment settings as `TYPESAFE_API_KEY`.
- **Files:** .claude/skills/typesafe-ai, skills-lock.json, CLAUDE.md ("Skills").
- **Status:** Applied.

## 2026-11-30, fifth round (secret masking)

### D-050 Secret masking: hide generously, force a reset only on proof
- **Question:** the four owner questions left by step 2d (packages/sdk `masking`): the fail-safe reset when the exposure check is down, the reply while a PIN is being chosen, phone-number pieces, and false cards on calls.
- **Decision** (principle: hide generously, force a reset only on proof):
  1. **Check service down.** Hide the number and warn, but never force a reset. Queue a re-check for when auth-security is back (retried with backoff, given up after 24 h); a reset happens only if the re-check matches the real PIN (an OTP match cancels the code). A spoofed SMS cannot match a PIN the sender does not know, so it cannot trigger resets. Location and address context is never PIN detection: "drop a pin", "pin at", "pin location", a shared location, and a number followed by a street word (St, Ave, Rd, Blvd, Dr, Main, rue, boul…). "drop a pin at 1250 Main" is not a PIN.
  2. **A `setup` or `pin_reset` link is open.** Always hide the digits and reply with the guidance and the link, in natural wording ("I've hidden that for your safety. PINs are only set on the secure page: <link>"). No check (no PIN exists yet), no reset, whether or not a check call would succeed.
  3. **Phone-number pieces.** Phone-number shapes (10-11 digits, +1, 3-3-4) are still never checked. Split groups that join to 4-6 digits next to pin / nip / code / password / mot de passe ("pin 482 913") are candidates: joined and checked (counted in the 5 a day). When the day's checks are used up: hide and warn, no reset. A house number after the code is excluded by the address rule in 1.
  4. **Cards on a call.** The default is approved for now, to revisit at the voice step (21) with real call transcripts, with these changes: Luhn runs on a whole number as said (13-19 digits bounded by pauses or separators), not on windows inside longer runs, so phone numbers said back to back are not a card; with card words in the call (card, visa, mastercard, credit, debit, expiry, CVV / carte, crédit) a card is also looked for inside longer runs; the warning is mild ("If that was a card number, please don't share it on calls. I've hidden it."); never a PIN reset; a single phone number is never affected.
- **How it was applied:**
  - docs/ALGORITHMS.md §15 (candidates, the check, the decision table, the re-check) and §23 (voice cards).
  - packages/sdk `masking`: no fail-safe reset (`checkFailed`, and an optional `recheck` hook that receives the unchecked candidates in memory so the caller can queue the re-check); no check while a PIN is being chosen, every candidate hidden; map pins ("drop a pin", "pin at", "pin location", "map pin", "location pin", a shared location's label) and house numbers before a street word are not candidates; a phone number's first groups are not trimmed before a house number ("the code is 482 913 1250 Main" checks 482913); `maskTranscript` looks for cards inside longer spoken runs only when card words are present.
  - Readings applied where the answers left room (independent review, same day): a number before a street word is never checked; it is still hidden when a secret word comes right before it with no other number between ("pin 4821 main account", "unit 12, pin 4821 main": a PIN must not reach storage; hide generously), while a delivery address elsewhere stays ("my pin is 4821, drop it at 1250 Main", "1250 Main, pin 4821"); before a street word, a 3-3-4 number is still a phone number when it starts with a Canadian or toll-free area code or its last group starts with 0, so a code like "482 913" is read as a code there (a code starting with an area code, "204 913", is read as a phone number); "pin at" is a map pin only when a number follows ("pin at 1250 Main"; "my pin at the bank is 4821" is a PIN) and only words written right next to "pin" count; "drop a pin" / "dropped the pin" (not "dropped my pin"); while a PIN is being chosen every number of 4-8 digits is hidden (refs, money and a price with a decimal point aside); card words said earlier in the call count (`cardWordsInCall`, kept per call by the voice adapter), possessives ("my card's number") and a few more words (amex, expiration, cvc, "creditcard"); an OTP match on re-check cancels the code and each re-checked candidate counts once in the 5 a day, as §15 already says; the re-check hook gets at most 1 s.
  - packages/contracts (draft templates, backward compatible): `secret.reminder` takes an optional `setupUrl` (the setup reply), `secret.exposed_warning` an optional `onCall` (the mild card warning on a call). REVIEW.md and contract.lock.json regenerated.
- **Open [CONFIRM]:** the re-check needs the candidate digits to wait up to 24 h, while §15 says they are never stored or queued. Proposed: the gateway seals them so only auth-security can read them (HPKE to an auth-security public key, the private key in Secrets Store), queues only the sealed blob with a 24 h expiry, and deletes it after the re-check; auth-security compares on re-check and acts only on a match. Needs: a new key pair in docs/ENV.md, a re-check contract (an auth-security method or event), a THREAT_MODEL entry, and the owner's OK. Until then a failed check hides and warns and nothing is re-checked. Built with messaging-gateway (step 8) and auth-security.
- **Open (owner):** a card heard on a call still reports `security.secret_exposed(kind: card)`, and docs/ALGORITHMS.md (AUTH re-verification) and docs/SECURITY.md re-verify a customer after a card exposure. With the mild "if that was a card" wording, should a card on a call skip that re-verification (hide and warn only)? Unchanged until decided.
- **Files:** docs/ALGORITHMS.md, packages/sdk (masking, CLAUDE.md), packages/contracts (templates, fixtures, REVIEW.md, contract.lock.json), docs/CONTRACTS.md.
- **Status:** Applied. The re-check carrier and card exposures were decided in D-051; the readings above were approved as built (D-051).
- **Note (2026-12-02):** partly superseded by D-073 for texts answered by the Telnyx assistant: Telnyx's model sees a text before our code; the rest applies only to what our code receives.

### D-051 The re-check carrier, and card exposures
- **Question:** the two questions D-050 left open: how a re-check after a failed exposure check carries the digits for up to 24 h, and whether a card heard on a call should trigger re-verification. Also: the readings applied in D-050.
- **Decision:**
  1. The three readings in D-050 are approved as built.
  2. **Re-check storage:** approved, with these constraints. The gateway encrypts each candidate with auth-security's public key (HPKE, X25519 sealed box); only auth-security holds the private key (Secrets Store, versioned, rotated with the pepper schedule), and the gateway cannot read a sealed candidate back. The payload holds only `{ userId, candidate, messageId, createdAt }`, with `userId` and `messageId` bound as associated data. A dedicated queue with a 24 h expiry; its dead-letter queue also expires within 24 h; never logged, never in analytics; no retries past 24 h. auth-security decrypts in memory only, compares, discards and emits the result. Each re-check counts toward the 5 daily checks; at most 3 pending re-checks per user. The warning also offers a one-tap "change my PIN" link right away, so the customer does not depend on the re-check. §15 now says the digits are never stored or queued "in readable form".
  3. **Cards:** no re-verification for a card exposure, on calls or in chat: re-verifying the Dovo identity does not protect a card. A card exposure is hide and warn (the mild wording on calls; in chat the warning also says to call the bank if the card number was shared anywhere else). No PIN reset. Re-verification stays for a PIN exposure only; docs/SECURITY.md and docs/AUTH.md say "after a PIN exposure".
- **How it was applied:**
  - docs/ALGORITHMS.md §15 (the re-check carrier, the "in readable form" wording, the change-PIN link on a failed check), §7 and §10 (re-verification and the OTP before a spend: after a PIN exposure, not a card), docs/SECURITY.md (Accounts and identity), docs/AUTH.md §2, docs/CONTRACTS.md.
  - packages/contracts (draft, backward compatible): `secret.reminder` and `secret.number_hidden` take an optional `changePinUrl` (a `pin_reset` link, not shown with `setupUrl`) or `changePinLater` (the link could not be made: an offer to send one); the chat card warning says "If you shared this card number anywhere else, call your bank."; the `resolveLink` note says a PIN exposure. REVIEW.md and contract.lock.json regenerated.
  - Readings applied where the answers left room (independent review, same day): a re-check compares with the PIN in place when the message arrived, so an open `pin_reset` link (the change-PIN link included) does not stop it, and a PIN changed since ends it with nothing more; the change-PIN link is an ordinary `pin_reset` link, so it brings the reset cooldown and alert of AUTH.md §2; when auth-security is down and the link cannot be made, the warning offers to send one; beyond 3 pending re-checks a failed check still hides and warns, without a re-check; while the change-PIN link is open (30 min), new messages are handled as "a PIN is being chosen" (every number hidden, no check and no re-check), as for any open `pin_reset` link.
  - packages/sdk masking needs no change: `checkFailed` tells the caller to attach `changePinUrl`, and the `recheck` hook hands it the candidates to seal.
- **To build with the services (steps 6 and 8), each listed here so it is not missed:**
  - packages/contracts: the re-check queue message (only the sealed blob, the key version, `userId` and `messageId`); a `message.received` field telling the agent the check call failed (the redaction kinds alone cannot tell it from "unavailable"), so it attaches `changePinUrl`; auth-security as a producer of `security.secret_exposed` (it emits it on a re-check match).
  - infra: the re-check queue and its dead-letter queue with a 24 h retention and a retry cap that never runs past 24 h. (Refined by D-058: 12 h of retries, then up to 12 h in the dead-letter queue, never more than 24 h in all.)
  - The 3-pending count per user, without any digits (a counter per user that expires within 24 h), shared by every producer of re-checks (messaging-gateway and mcp-connector-service, D-052), so the cap stays 3 per customer.
  - Key rotation: the old private key stays until the last blob sealed with it has expired (24 h after rotation).
  - docs/ENV.md: the key pair (auth-security's private key in Secrets Store; its public key for messaging-gateway, and for mcp-connector-service per D-052).
  - The sealing and queueing helper lives in packages/sdk, shared by messaging-gateway and mcp-connector-service (D-052).
  - docs/THREAT_MODEL.md: an entry for the sealed re-check queue, with messaging-gateway and mcp-connector-service as its producers (the "PIN or card typed into chat" row was corrected in D-052).
  - The HPKE library (a new dependency, asked for then).
  - Tests: nothing logged, `userId` and `messageId` bound as associated data (a blob replayed for another user or message fails), expiry and the retry cap.
  - services/messaging-gateway and services/auth-security-service CLAUDE.md (sealed re-checks; re-verification after a PIN exposure only).
- **Decided in D-052:** mcp-connector-service, which also calls the exposure check (Meta Muse tool arguments, step 22), follows the same path.
- **Status:** Applied (the items to build with the services are open).

### D-052 THREAT_MODEL aligned, a standing permission for aligning protected docs, and re-checks for Meta Muse
- **Question:** the two questions D-051 left open: may the THREAT_MODEL "PIN or card typed into chat" row be corrected, and are mcp-connector-service's failed exposure checks re-checked the same way?
- **Decision:**
  1. The THREAT_MODEL row is corrected to match D-050 and D-051: "PIN or card typed into chat: hidden before storage or AI. PIN: reset only when a check confirms it matches the real PIN (encrypted re-check if the check service is down), plus a one-tap change-PIN link right away. Card: hide and warn; no reset, no re-verification."
  2. **Standing permission:** Claude may edit any protected doc (SECURITY, AUTH, RLS_POLICIES, ENV, THREAT_MODEL, ALGORITHMS) when the change only brings it in line with a decision already logged in DECISIONS.md, citing the decision id in the commit and in DECISIONS.md. New rules or behaviour changes still need the owner's approval.
  3. **Meta Muse:** the same path for mcp-connector-service. It reuses the shared masking and re-check module from packages/sdk (no second implementation), with the same hide-and-warn rules, the same encrypted re-check queue and the same daily check limit per customer. The warning goes back in the MCP tool response and also says the message may be kept by Meta, so the customer should change their PIN with the link Dovo sends. Built at the MCP step (22).
- **Readings applied:** the link is sent to the customer's own phone, since links never go to Muse (ALGORITHMS §24); the "change your PIN" part applies to a hidden number that may be the PIN, not to a card (a card stays hide and warn, D-051).
- **Open [CONFIRM]:** which Muse outcomes send the change-PIN link. Proposed: a confirmed PIN (the reset link, as in chat), a failed check and a check that could not be made ("unavailable", the daily limit reached included), since Meta may keep the message either way; not a number the check found is not the PIN.
- **How it was applied:** docs/THREAT_MODEL.md (the row, D-050, D-051); docs/ALGORITHMS.md §23 Meta Muse bullet (aligned with this decision, under 2); D-051's to-build list (the sealing helper in packages/sdk; the public key for mcp-connector-service too; the 3-pending count shared by both producers; the THREAT_MODEL re-check queue entry naming both producers); packages/sdk/CLAUDE.md; CLAUDE.md ("Ask before you": the standing permission, with the owner's OK).
- **To build at step 22:** the MCP tool response's warning wording (EN and FR), using the sdk helper; the change-PIN link sent to the customer's phone.
- **Status:** Applied (3 is built at step 22).

## 2026-11-30, sixth round (environments)

### D-053 Two hosted environments: staging and production
- **Question:** the owner asked what dev and staging are each for, and whether two environments (staging and production) are enough, with production in the same Supabase organization.
- **Decision:**
  1. Two hosted environments: **staging** and **production**; no hosted dev environment. Until launch, staging is where everything is built, broken and tested; after launch it is the rehearsal before production (migrations as in production, end-to-end, load and security tests, the restore rehearsal). Local development stays on each developer's machine (`ENVIRONMENT: local`). A dev environment can be added later as one more Terraform workspace if it is ever needed.
  2. Supabase: `heydovo-staging` in the owner's existing Supabase organization (Pro plan), region Canada (Central), created on 2026-11-30 with the owner's OK; production (`heydovo-prod`) goes in the same organization at step 23. D-044's open item (consider a separate Cloudflare account at launch) stays open.
- **How it was applied:** docs/BUILD_PLAN.md steps 3 and 4, infra/CLAUDE.md, docs/ARCHITECTURE.md ("Environments"), docs/LAUNCH.md, docs/ENV.md (aligned under D-052).
- **To do at step 3 (the infra session):** the `staging` GitHub environment with `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `SUPABASE_ACCESS_TOKEN` (the owner adds them; the `dev` environment is deleted once nothing uses it; superseded in part by D-055: `dev` is kept, as the staging deploy environment); the deploy workflow (`.github/workflows/deploy-dev.yml`) and the Worker template (`templates/worker/wrangler.jsonc`, `src/lib/env.ts`, its README and the `deploy:dev` script in `package.json`) move from `dev` to `staging` (`template-staging.heydovo.com`), README.md's deploy section follows, the old `heydovo-worker-template-dev` Worker and its hostname are removed, and `dev` leaves the `ENVIRONMENT` values; the staging database owner password is set by the owner in the Supabase dashboard and kept in the password manager (and as `SUPABASE_DB_OWNER_PASSWORD` in the `staging` environment when migrations need it). (Superseded by D-054: `SUPABASE_ACCESS_TOKEN` and `SUPABASE_DB_OWNER_PASSWORD` belong in `staging-infra`, not `staging`.)
- **Status:** Applied. Step 3 so far: the deploy workflow ("Deploy staging"), the Worker template, its README and script, README.md and docs/ENV.md moved to `staging`; still open: removing the old `heydovo-worker-template-dev` Worker (owner, in the Cloudflare dashboard, once the staging deploy is green), the `dev` GitHub environment, and the staging database owner password. (Superseded in part by D-055: the `dev` GitHub environment is kept, as the staging deploy environment.)

### D-054 Step 3 (infra) decisions
- **Question:** the five questions of the Step 3 plan, and who creates the resources.
- **Decision** ("all recommended"):
  1. **Tools:** Terraform 1.14 with the `cloudflare/cloudflare` 5.x and `supabase/supabase` 1.x providers; Checkov in CI; pgTAP (already in Supabase) for the database tests; migrations as plain SQL applied with `psql` (no Supabase CLI). Exact versions pinned, each at least 7 days old.
  2. **Background database access uses actor kind `system`;** `app.scope = 'internal'` is dropped. Setting `system` is confined to one data module per service (lint rule + test). This closes D-048's open item. Request-driven cross-vendor paths keep the actor kinds docs/RLS_POLICIES.md gives them (staff role for admin review, the asking customer for search, `system` for matching on public vendor fields); `getStaffByPhone` is settled at step 9 [CONFIRM].
  3. **Role passwords and Hyperdrive configs are set by a CI job outside Terraform,** so no password is ever in Terraform state: the job generates each runtime role's password, sets it through the Supabase Management API and writes the service's Hyperdrive config through the Cloudflare API, logging nothing. docs/ENV.md rule 4 is aligned.
  4. **A `staging-infra` GitHub environment** for Terraform, migrations and that job (the Terraform Cloudflare token, `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_OWNER_PASSWORD`), separate from `staging`, which only deploys Workers; applies need the owner's approval. (D-055: the Workers-deploy environment is named `dev`.)
  5. **Hostnames and alerts:** `vendors-staging.heydovo.com` and `admin-staging.heydovo.com` (production names at step 23; settled by D-059: `vendors.heydovo.com` and `admin.heydovo.com`, and staging keeps the `-staging` names above); alerts to `ops@heydovo.com`, which Email Routing forwards to the owner's inbox; uptime checked by a small scheduled Worker that calls every `/health` and emails on failure.
  6. **Who creates what** (the owner asked Claude to create the resources with the connectors): Claude creates what the Cloudflare and Supabase connectors can reach, and Terraform in CI the rest; the owner creates the Terraform Cloudflare API token (connectors cannot create tokens). Created so far: the Terraform state bucket `heydovo-tfstate` (R2, 2026-11-30). The staging database owner password was set by the owner and stored in GitHub.
- **Note (3a, same day):** the plan named Terraform 1.14, which was out of date; the current releases at least 7 days old are pinned instead: Terraform 1.17.2, `cloudflare/cloudflare` 5.29.0, `supabase/supabase` 1.11.1, Checkov 3.4.6.
- **Proposed, for the owner to confirm:** derive the state bucket's R2 keys in CI from the Terraform token (Cloudflare documents that a token's id and the SHA-256 of its value work as R2 S3 keys), so no separate R2 key is needed; otherwise `TF_STATE_ACCESS_KEY_ID` and its secret go in `staging-infra` as listed in docs/ENV.md. Trade-off: derived keys carry the token's R2 access, which covers every bucket (vendor documents and evidence included), while a separate key can be limited to the state bucket. Built as an opt-in (`TF_STATE_FROM_TOKEN=true`), off until the owner chooses.
- **How it was applied:** docs/SECURITY.md (Platform: the `system` actor; Infrastructure: the rotation job and the alert contact), docs/RLS_POLICIES.md (outbox and processed events), docs/ENV.md (rule 4; the CI table), docs/BUILD_PLAN.md step 3, services/vendor-service/CLAUDE.md (its RLS lines), infra/CLAUDE.md (aligned under D-052).
- **Status:** Partly applied: the derived R2 keys are proposed (above) and `getStaffByPhone` is [CONFIRM] at step 9 (docs/OPEN_ITEMS.md); the Terraform token is the owner's next step.

### D-055 The GitHub environment for staging deploys is named `dev`
- **Question:** the owner's deploy secrets were in the GitHub environment `dev`, while the deploy workflow had moved to `staging` (D-053), so the staging deploy failed closed. Re-add them under `staging`, or keep `dev`?
- **Decision:** keep `dev` ("dev will be considered as staging"): the GitHub environment named `dev` is the one that deploys Workers to staging.
- **Readings applied:** only the GitHub environment's name changes; everything else stays staging as D-053 set it (the Wrangler environment `--env staging`, `ENVIRONMENT=staging`, the `-staging` hostnames, the `heydovo-staging` Supabase project), so there is still no hosted dev environment; `staging-infra` (D-054) is unchanged.
- **Supersedes:** in D-053, deleting the `dev` GitHub environment; in D-054 item 4, the name `staging` for the Workers-deploy environment.
- **How it was applied:** `.github/workflows/deploy-staging.yml` (`environment: dev`), README.md, docs/ENV.md (CI table, aligned under D-052), infra/CLAUDE.md.
- **Owner to do (GitHub settings):** limit `dev`'s deployment branches to the default branch (`claude/stoic-turing-tdfe7q`), so a workflow edited on another branch cannot read its secrets; and if `SUPABASE_ACCESS_TOKEN` or `SUPABASE_DB_OWNER_PASSWORD` are in `dev`, add them to `staging-infra` and delete them from `dev` (D-054: `-infra` only). No workflow in `dev` reads them.
- **Also aligned:** docs/LAUNCH.md, docs/BUILD_PLAN.md step 3, infra/CLAUDE.md (the GitHub environments line), and D-053's "To do" line.
- **Status:** Applied (the owner's two GitHub settings above are open).

## 2026-11-30, seventh round (database baseline)

### D-056 auth-security's schema is `authsec`, and the database tests run on Supabase's Postgres image
- **Question:** auth-security-service was documented as owning the schema `auth`, which Supabase already uses for its own login system (and which the vendor inbox policy reads `auth.jwt()` from), so it cannot hold the service's tables. What should it be called? And may the database tests use Supabase's Postgres Docker image, a new test dependency?
- **Decision** (the owner's answers, 2026-11-30: "authsec" and "Yes, use the image", both the recommended options):
  1. auth-security's schema is **`authsec`**. Only the schema name changes: its roles stay `svc_auth_app` and `svc_auth_owner`, and its events (`auth.*`) and RPC client name are unchanged.
  2. The database tests use **`supabase/postgres:17.12.0.002`**, the version `heydovo-staging` runs (checked through the Supabase connector the same day), pinned by digest (`sha256:0b64586f…`), in local runs and in CI. Checked before use: built 2026-11-19 (11 days old), Apache-2.0, about 1.6 GB, used only for tests and never deployed.
- **Found while applying it (owner decisions pending, docs/OPEN_ITEMS.md "Database"):** the security pass found that Supabase's supautils lets any database role create and drop its listed extensions (PostGIS and pgvector among them), that a runtime role can change its own password and settings, and that Supabase's platform roles read every schema. (Settled by D-059, item 4.)
- **How it was applied:** infra/db (the step 3b baseline: migrations and pgTAP tests), scripts/db-migrate.sh and scripts/db-test.sh, `.github/workflows/infra.yml` ("Database baseline (pgTAP)"), infra/CLAUDE.md, docs/RLS_POLICIES.md (the table summary, aligned under D-052), services/auth-security-service/CLAUDE.md, docs/TESTING.md, README.md.
- **Status:** Applied.

## 2026-11-30, eighth round (Cloudflare resources)

### D-057 Queue layout, the settings key, and R2 placement
- **Question:** the docs said only "Queues plus dead-letter queues" and "seed the KV settings cache", without the layout or the key. How should events reach their consumers, and where do the settings live in KV?
- **Decision** (the owner's answers, 2026-11-30, both the recommended options):
  1. **One inbox queue per service**, each with a dead-letter queue; a producer puts each event in the inbox of every service that consumes it (docs/CONTRACTS.md, "Queues"). Plus the D-051 re-check queue with its 24-hour expiry. (Refined by D-058: private lanes for PIN and money events; the re-check queue 12 + 12 hours.)
  2. **Settings under one key, `settings:v1`**: one JSON value in the shape of `Settings` from packages/contracts (`SETTINGS_KV_KEY`), seeded by Terraform with `SETTINGS_DEFAULTS` and owned by admin-service afterwards; an incompatible change gets a new key.
- **Readings applied:** every service Worker gets an inbox (all consume `settings.changed` and `flag.changed`), so 15 inboxes; queue names carry the environment (`heydovo-staging-…`), since staging and production share one account for now (D-044); the dead-letter link and retry settings live in each consumer's wrangler.jsonc. Terraform writes the settings value once and then ignores changes to it. R2 buckets use the location hint "enam" (eastern North America, nearest Canada; R2 has no Canadian jurisdiction, and docs/SECURITY.md keeps only the main database in Canada), with no public address, and unfinished uploads removed after a day (the placement became an owner decision in D-058).
- **Also settled by the owner's action:** D-054's proposed derived state keys were not taken; the Terraform state uses an R2 key scoped to `heydovo-tfstate` (`TF_STATE_ACCESS_KEY_ID` / `TF_STATE_SECRET_ACCESS_KEY` in `staging-infra`).
- **How it was applied:** infra/terraform/modules/platform (queues.tf, storage.tf, settings-defaults.json, outputs), envs/staging outputs and tests (`terraform test` with mocked providers, in CI); packages/contracts (`SETTINGS_KV_KEY`, a test keeping the seed file and the Terraform key equal to the contract); docs/CONTRACTS.md; docs/ENV.md (aligned under D-052); infra/CLAUDE.md.
- **Open (for the owner, at the backups part of step 3):** "R2 versioning" (infra/CLAUDE.md, BUILD_PLAN step 3) does not exist in R2; the nearest feature, bucket locks, would also block the deletions that account erasure needs (docs/ALGORITHMS.md §22). Options are in docs/OPEN_ITEMS.md ("Database" and backups). (Settled by D-059: option (a), a nightly copy to a backup bucket.)
- **Status:** Applied (the R2 backup question was settled by D-059).

### D-058 Private lanes for PIN and money events, the re-check's 24 hours, and where files live
- **Question:** the review of the first 3c slice found three things D-057 left open. (1) With one inbox per service, any service allowed to send to an inbox could slip in a forged PIN or money event, though docs/SECURITY.md promises these come only from auth-security and the wallet, checked by who may send to which queue. (2) A queue's retention counts from when a message enters it, so a re-check dead-lettered late could live about 48 hours, not 24. (3) R2 has no Canadian location.
- **Decision** (the owner's answers, 2026-11-30, all the recommended options):
  1. **Private lanes:** auth-security and the wallet each get a queue into every service that receives their events (`<receiver>-from-auth-security`, `<receiver>-from-wallet`); only they may send to it, and a receiver refuses those event types on its ordinary inbox.
  2. **Re-checks 12 + 12:** retried for up to 12 hours, then kept up to 12 more in the dead-letter queue; never more than 24 hours in all.
  3. **Files with Cloudflare R2 in eastern North America**, disclosed in the privacy policy and the privacy assessment.
- **Readings applied:** "their events" are the ones each is the only producer of in packages/contracts (`pin.*`, `auth.*`, `security.block_*`; `payment.*`, `hold.*`, `refund.*`, `payout.*`, `payout_account.*`, `chargeback.*`, `wallet.*`), the same set the contracts security test already pins to those producers; that gives 5 lanes from auth-security and 7 from the wallet, listed in `private-lanes.json` and kept equal to the event table by a test. A lane dead-letters into its receiver's dead-letter queue, so only Cloudflare Queues writes to a dead-letter queue: no Worker holds a producer binding to a `-dlq`, and a lane-only event taken back out of one goes back through its lane. `message.send`, which auth-security shares with other producers, stays on the ordinary inbox. Files: the location is a hint Cloudflare follows on a best-effort basis when a bucket is created, and the disclosure says so.
- **Also fixed from the same review (no decision needed):** the settings key can no longer be deleted by Terraform (prevent_destroy; a `settings:v2` is a new resource); the r2.dev public address is held off by Terraform; the unused derived-state-key path was removed (D-057); the contracts tests now re-run when the infra files they check change.
- **How it was applied:** infra/terraform/modules/platform (queues.tf, private-lanes.json, storage.tf, outputs) and its tests; packages/contracts (the lanes test); docs/CONTRACTS.md ("Queues"); docs/ALGORITHMS.md §15 and docs/SECURITY.md (Payments and money; Privacy), aligned under D-052; docs/LAUNCH.md (privacy items); infra/CLAUDE.md.
- **Open (for the owner, at step 6):** contracts list messaging-gateway as the only producer of `security.secret_exposed`, while docs/ALGORITHMS.md §15 has auth-security emit it after a re-check confirms a PIN; settle the producers (and, if auth-security emits it, whether it travels in a lane).
- **To build with the services:** each receiver's consumer refuses lane-only event types on its ordinary inbox (packages/sdk consumer helper, with a test), and the allow-list check (step 3d) covers the lanes; auth-security's re-check consumer retries for up to 12 hours (step 6).
- **Status:** Applied (the consumer checks are built with the services and step 3d).

## 2026-11-30, ninth round (open items)

### D-059 The open items: commands, blocks, vendors, retention, voice and photos, hostnames, and the database security pass
- **Question:** the open items in docs/OPEN_ITEMS.md before and during step 3, and the owner decisions the 3b security pass and D-057 left open.
- **Decision** (the owner's answers, 2026-11-30; the owner asked to log them as "D-058", which was taken, so they are D-059):
  1. **Already decided, now marked resolved:** the refund two-person threshold ($100), the per-staff daily cap ($500) and policy refunds needing no staff are D-026. The over-cap delivery with no reply follows D-022 as changed by D-037 (the old "book after 10 minutes" default is superseded): re-quote once, offer the customer only the part above the cap, absorb it if under $1; no reply in 10 minutes: book and absorb up to $15 in total; above that, cancel with a full refund, pay the vendor for prepared items, alert ops.
  2. **Courier booking time** (D-041's open point): book the courier at vendor acceptance, with the pickup time set to the vendor's ready time, where Uber Direct supports a scheduled pickup [CONFIRM]; otherwise book at ready.
  3. **Command words** (follows D-039): the French shortcuts RAMASSAGE, PLUS and REPRENDRE are silent synonyms only, never shown to customers (low priority; the native-speaker check matters for templates, not these). CANCEL is not a shortcut: carriers may treat a lone CANCEL, END or QUIT as an opt-out, so a message that is only one of those words is handled as an opt-out where Telnyx or the carriers do, and Dovo then confirms what happened; "cancel my order" is not a keyword and goes to the agent; Dovo never asks anyone to type CANCEL. RCS: the sender of an inbound RCS message is treated like SMS (spoofable) unless Telnyx confirms senders are verified.
  4. **Database security pass** (docs/OPEN_ITEMS.md "Database"):
     - Extensions: the mitigations are approved: every service sends single parameterised statements only; a scheduled check of the extension list and the `public` schema; point-in-time recovery. A Supabase support ticket asks to limit supautils' extension list to the privileged role.
     - A runtime role changing its own password or settings: network restrictions (Hyperdrive and CI only), the rotation job resetting passwords and settings, and the test are approved.
     - Supabase's platform roles reading every schema: accepted and recorded in docs/THREAT_MODEL.md; the dashboard login uses 2FA and is owner-only.
  5. **R2 backups:** option (a): a nightly copy of `docs` and `evidence` to a backup bucket, with a lifecycle that expires copies at the retention period; erasure deletes from both.
  6. **Blocks and freezes:** a SIM-change block ends by itself after 72 hours if there are no other risk signals, and the first spend afterwards needs OTP + PIN. Freezes the customer raised are lifted by the customer (secure link + OTP + PIN), with no staff. Fraud freezes applied by staff need one staff member to lift, with a reason (two if the account has open fraud or chargeback flags). Chargebacks: the first pauses top-ups and ordering pending a support review; a confirmed fraudulent chargeback closes the account, and any remaining balance goes back to the original payment method minus amounts owed.
  7. **Vendors:** alerts go to the owner and managers by default; one person may be staff at two vendors, and vendor-mode actions then need an order ref when it is unclear which store; the owner and managers may pause a store; substitutions work by text through vendor mode.
  8. **Retention:** the defaults are approved: security events 24 months, vendor documents 12 months after closing, financial records 7 years; legal holds override.
  9. **Voice and photos:** no call recording by default; Telnyx transcript retention set to the minimum. No OCR at launch, but the vision model is told never to repeat long numbers from images, and its replies still go through the output filter. (D-073: on texts answered by the Telnyx assistant, the output filter does not see its replies.)
  10. **Hostnames:** `vendors.heydovo.com` and `admin.heydovo.com`, the admin one behind Zero Trust.
- **Readings applied:** the hostnames are production's (step 23); staging keeps `vendors-staging.heydovo.com` and `admin-staging.heydovo.com` (D-054), with admin behind Zero Trust in both. "Network restrictions (Hyperdrive and CI only)" is applied with the step 3 role-password job, which also connects from CI; Supabase's restrictions work by address, so they allow Cloudflare's IP ranges (where Hyperdrive connects from, shared by every Cloudflare customer) and the running CI job's own address. "Lifted by the customer ..., with no staff" is read as "no staff needed": staff can still lift such a freeze, and must while a PIN-reset cooldown or SIM-change block is active (D-047).
- **How it was applied:** docs aligned under D-052: docs/OPEN_ITEMS.md (each answered item marked done or partly done, the "Database" and "Backups for R2" sections); docs/ALGORITHMS.md §1 (PLUS), §4 (a lone CANCEL, END or QUIT), §7 (SIM-change block, OTP after it), §11 and §19 (courier booking time), §14 (RCS; two vendors; a [CONFIRM] on the ready code once an accept books the courier), §17 (substitutions, French words, pause roles, staff at two vendors, alert recipients), §18 (SIM-change block ending, freeze lifting, the chargeback pause; the chargeback freeze kept with a [CONFIRM]), §21 (chargeback policy; the freeze when the balance is lower than the dispute and the policy for a lost chargeback that is not fraud kept as [CONFIRM], since D-059 does not mention them), §22 (retention, legal holds, R2 backup copies), §23 (photos, voice); docs/AUTH.md §2, §3, §4; docs/SECURITY.md (rule 3, PIN, payments, accounts, Platform "Database", privacy, masking, rotation, backups); docs/THREAT_MODEL.md (SIM swap, faked RCS sender, extensions, platform roles, role password and settings, an abuse case); docs/ENV.md (rule 4, dashboard logins); docs/CONVERSATION.md §1, §5, §6; docs/CONTRACTS.md (`liftBlock`, `unfreeze`, `lookupNumber`, settings); docs/LAUNCH.md (legal wording, the decided refund and chargeback row, hostnames, the Supabase ticket, the dashboard login, Telnyx transcript retention); docs/BUILD_PLAN.md step 3 and docs/SYSTEM_DESIGN.md point 9 (R2 backups); services/messaging-gateway, agent-orchestrator, auth-security-service, wallet-payments-service, vendor-service, notification-service, order-booking-service, delivery-service and admin-service CLAUDE.md (admin-service's settings names also corrected to the current ones); docs/ARCHITECTURE.md (a note on the booking time); and short notes in D-041, D-054, D-056 and D-057. After an independent review the same day: booking at acceptance is written as not built until its [CONFIRM]s are answered (the courier is booked at `order.ready` until then), the PIN-reset cooldown still follows the SIM-change block, the photo rule keeps "never read numbers out of a photo", and the readings below were added to "Open" and docs/OPEN_ITEMS.md.
- **To build (contracts and sdk, with the owner's OK for each contract change):** `simChangeHoldHours` out of `SETTINGS_UNCONFIRMED`; RAMASSAGE, PLUS and REPRENDRE out of the templates' `wordsToConfirm` (and its test and REVIEW.md); `messaging.stop_confirmed` worded for a lone CANCEL, END or QUIT; the `getStaffByPhone` note (one item per vendor); a block kind for the chargeback pause (and the `unfreeze` note on a lost-chargeback freeze, once the §21 [CONFIRM] is answered); auth-security receiving `chargeback.*` to know open chargeback flags; how a confirmed fraudulent chargeback closes the account; the sdk guards (`CANCEL_CONFIRM_WORDS`, over-cap words) and the `chooseOverCapOption` note, which accept a lone CANCEL; who refuses new orders during the chargeback pause (order-booking checking the block, or the agent) [CONFIRM]; booking the courier at acceptance, after launch (D-060): a pickup time on `delivery.book` (today `book({orderId, quoteId})`), docs/ALGORITHMS.md §5 and §12 and docs/ARCHITECTURE.md's product-order flow, which book at `order.ready` until then; infra/CLAUDE.md ("R2 versioning", production hostnames).
- **Open (for the owner):** booking the courier at acceptance means an accept books it, while only ready carries a reply code by SMS (docs/ALGORITHMS.md §14, D-041's original concern) [CONFIRM] (answered by D-060); how the over-cap choices work when the courier is booked at acceptance (§5 moves from READY) [CONFIRM] (answered by D-060); with Uber Direct's scheduled pickup (item 2), these are the three [CONFIRM]s that booking at acceptance waits for: it is not built until they are answered, and until then the courier is booked at `order.ready`, where the READY reply code protects it (docs/ALGORITHMS.md §11 step 6) (answered by D-060, except the scheduled pickup, which now matters only after launch); how many staff lift a customer's own freeze, or a freeze after a chargeback (kept at two, the §18 rule from before D-059) [CONFIRM]: as read now, staff lifting a customer's own "That wasn't me" freeze need two staff members, while a fraud freeze set by staff needs one (two only with open fraud or chargeback flags), so the customer's own freeze is the harder one for staff to lift [CONFIRM]; read so far: when the SIM-change block ends, the PIN-reset cooldown still follows (the $50 cap for 24 hours, the rule before D-059, which D-059 does not remove) and the first spend needs OTP + PIN (answered by D-060); with other risk signals open it stays until staff lift it; staff may still lift it early [CONFIRM]; which signals count as other risk signals (read so far: any open risk signal or review item other than the SIM change's own) [CONFIRM]; for chargebacks, who confirms one as fraudulent, which review ends the pause (the `chargeback` review item is finance's evidence item) and what ends it otherwise, whether later chargebacks pause too, what counts as an open fraud or chargeback flag, the policy for a lost chargeback that is not fraud, whether a disputed top-up larger than the balance still freezes the account, and, when a fraudulent chargeback closes the account, that the disputed charge and its reserve are not paid back (no paying twice) and that the closing needs `closeWallet`'s staff approval (D-021) [CONFIRM]; a lone CANCEL answering the over-cap choice is an opt-out where carriers treat it as one, so with no other reply the order is booked and the rise absorbed after 10 minutes (docs/ALGORITHMS.md §4, §19) [CONFIRM] (answered by D-060); where a lone CANCEL is not treated as an opt-out (WhatsApp, RCS, or SMS where Telnyx and the carriers do not treat it as one), read so far as an ordinary reply: the obvious word "cancel" for the over-cap choice, matched in code, and anywhere else a message for the agent like "cancel my order" (§4) [CONFIRM]; for a person who is staff at two vendors, an action with no order (PAUSE, RESUME, an item out of stock) cannot carry an order ref; read so far: Dovo asks which store ("Ask, don't guess", docs/ALGORITHMS.md §14, §17) [CONFIRM]; the retention period for dispute evidence, which the R2 backup copies expire at (§22 gives none) [CONFIRM] (answered by D-060).
- **Status:** Partly applied (the step 3 infra items are built in infra/; left: the "To build" items and the owner's answers under "Open").

### D-060 The owner's answers to D-059's questions, and the inputs for the rest of step 3
- **Question:** the [CONFIRM]s of D-059 that later steps need first (courier booking time, the end of a SIM-change block, a lone CANCEL during the over-cap choice, how long dispute evidence is kept), and the four inputs the rest of step 3 needs (the alert inbox, the admin sign-in, the AI Gateway budget, HSTS).
- **Decision** (the owner accepted every recommendation, 2026-11-30):
  1. **Courier booking:** at launch the courier is booked at `order.ready`, where READY carries the reply code by SMS (docs/ALGORITHMS.md §11, §14, §19). Booking at vendor acceptance (D-059 item 2) waits until after launch, and needs first a reply code on an SMS accept and a way for the over-cap choices to work at acceptance.
  2. **The end of a SIM-change block:** when it ends by itself (72 hours, no other risk signals), the PIN-reset cooldown follows ($50 in total for 24 hours, as before D-059), and the first spend needs OTP + PIN (D-059).
  3. **A lone CANCEL during the over-cap choice:** a message that is only CANCEL, END or QUIT while the over-cap choice (docs/ALGORITHMS.md §19) is open is handled as the opt-out where Telnyx or the carriers treat it as one (D-059), and it also cancels that order, as choosing "cancel" does: a full refund, and the vendor is paid for the prepared items (§6). Dovo's one confirmation says both.
  4. **Dispute evidence** is kept 24 months [CONFIRM with the lawyer]; the backup copies of the R2 `evidence` bucket expire then (D-059, option a).
  5. **Alerts:** `ops@heydovo.com` forwards through Email Routing to the owner's own inbox. The address is not written in the repository: the owner sets it as the `staging-infra` secret `OWNER_INBOX`, and Email Routing asks the owner to verify it once.
  6. **Admin sign-in:** Cloudflare Zero Trust Access with Google as the login method, in front of the admin portal (then Supabase Auth with 2FA, docs/AUTH.md). The Google login method is added by the owner in the Zero Trust dashboard, so its client secret never enters Terraform state (D-054); Terraform refers to it by id.
  7. **AI Gateway budget:** a spend limit of $50 a month for staging. It covers the text agent's model calls (customers, and vendors in vendor mode). Telnyx Voice AI's own model is billed by Telnyx and is outside it. Which model the text agent uses stays open (docs/OPEN_ITEMS.md); a provider other than the one recorded needs the owner's OK. (Superseded in part by D-073: the conversation's model is billed by Telnyx; this limit covers only what our own code sends to OpenAI.)
  8. **HSTS** on for heydovo.com.
- **Readings applied:** HSTS with a max-age of one year and `includeSubDomains`, without `preload` (preload is hard to undo; it can be added once production is settled), and `nosniff`. The AI Gateway is authenticated (Cloudflare requires it for new gateways; Workers reach it through their AI binding, which needs no token), keeps logs (docs/ALGORITHMS.md §22) and never caches responses (docs/SECURITY.md). Item 3 applies only while an over-cap choice is open; a lone CANCEL at any other time is the opt-out of D-059 alone. WAF and rate-limit rules are built with the public routes they protect (api-gateway and the website routes, docs/BUILD_PLAN.md step 4), not before. With HSTS: Always Use HTTPS (a browser reads HSTS only over HTTPS) and TLS 1.2 at least (docs/SECURITY.md, "TLS everywhere"). Item 5 decides only `ops@`: where `support@`, `privacy@` and `vendors@` go, and the DMARC policy (monitoring only, `p=none`, until then), are the owner's (docs/OPEN_ITEMS.md). The zone-wide settings (HSTS, TLS, Email Routing rules, DMARC) are set by one environment only, staging until production exists, since both share heydovo.com (D-044).
- **Status:** Applied in docs (this entry's items replace the matching [CONFIRM]s); infra items built with step 3.
### D-061 Monitoring for staging: the database check, the R2 backups and a weekly all-clear
- **Question:** how the monitoring part of docs/BUILD_PLAN.md step 3 runs the daily database check of D-059, the nightly R2 backup copy of D-059 (option a) and its erasure, and how the owner knows the monitoring itself still runs.
- **Decision** (the owner, 2026-11-30, each the recommended option):
  1. **Database check:** a monitoring Worker checks the extension list and the `public` schema of the staging database once a day and emails `ops@` when either changed. It connects through its own Hyperdrive config as a new read-only login role, `svc_monitor_app`, with no schema and no grants (the catalogs it reads are readable by any role). It needs a Postgres driver in that Worker: a new dependency, approved (MIT, exact version, at least 7 days old, CVEs checked).
  2. **R2 backups:** two backup buckets, one for vendor documents (copies expire after 12 months) and one for dispute evidence (24 months, D-060), written only by a backup Worker. Account erasure deletes backup copies through that Worker's two entrypoints (a contract change, approved), so the services that own the originals never bind a backup bucket.
  3. **Weekly all-clear:** the monitoring Worker emails `ops@` once a week to say it is running, so silence means something is wrong.
- **Readings applied:** alerts reach the owner's own inbox, the one `ops@` forwards to, straight through Email Routing's `send_email` binding (it sends only to verified destination addresses, which `ops@` is not); that address is the Worker secret `ALERT_TO`. The uptime check covers public `/health` routes; internal services, which have none, get theirs through service bindings later (docs/OPEN_ITEMS.md). The backup copy runs in batches every ten minutes (60 objects per bucket, about 8,600 a day; a bucket over about 17,000 objects needs a bigger batch or more runs, which the two-day alert shows), a full pass at most once a day, and a failing object never stops the rest; each pass's result is kept in the monitor's KV namespace, which r2-backup also binds, and ops-monitor reports a pass older than two days or with failures, daily and in the weekly email. Docs aligned under D-052: docs/ENV.md (both Workers' variables and bindings), docs/THREAT_MODEL.md (three rows), docs/CONTRACTS.md, the vendor-service and reviews-disputes-service CLAUDE.md, infra/CLAUDE.md and the runbooks. The services' retention deletes (vendor documents 12 months after a vendor closes, docs/ALGORITHMS.md §22) remove the copies through the same entrypoints as erasure, right after the original, so no copy outlives its original's retention; the 12- and 24-month expiry of the backup buckets is the backstop, not the rule.
- **Status:** Approved; built with step 3 (monitoring).
### D-062 Where support@, privacy@ and vendors@ go
- **Question:** the open item of D-060: where mail to `support@heydovo.com`, `privacy@heydovo.com` and `vendors@heydovo.com` goes (only `ops@` was forwarded).
- **Decision** (the owner, 2026-11-30): all three go to the owner's own inbox, the same one as `ops@` (D-060), until there is a team.
- **Readings applied:** the address is personal data and the repository is public, so it is never written in the repository: it is the `staging-infra` secret `OWNER_INBOX`, which the forwarding rules already read, and it must be a verified destination address in Email Routing. Privacy requests reaching a personal inbox is the owner's choice; the privacy request flow itself (docs/ALGORITHMS.md §22) is unchanged. The DMARC policy stays the owner's open question (`p=none` until then).
- **How it was applied:** infra/terraform/modules/platform/email.tf (four rules), its test, infra/CLAUDE.md, docs/OPEN_ITEMS.md ("Email").
- **Status:** Applied. The forwards are set by the owner in the Email Routing dashboard (see D-063's status: Cloudflare's account-owned API tokens cannot manage Email Routing).
### D-063 admin@heydovo.com, the owner's admin-portal sign-in
- **Question:** which address the owner signs in to the admin portal with (Zero Trust Access with Google, D-060), and where its mail goes.
- **Decision** (the owner, 2026-11-30): `admin@heydovo.com`, forwarding to the owner's own inbox like the other addresses (D-062).
- **Readings applied:** Access's Google login method needs a Google account for that address. In order: the forward goes live first (the owner adds the `admin@` rule in the Email Routing dashboard, D-063 status); then the owner creates the Google account at accounts.google.com with "use my current email address instead", and Google's verification code reaches them through the forward; if the Google OAuth client behind the login method is "External" and still "Testing", `admin@heydovo.com` is added as a test user (or the app published); `ADMIN_EMAILS` holds the address in lowercase. Whoever controls the owner's inbox can recover that Google account, so turning on its 2-Step Verification is recommended to the owner; Supabase's own login with TOTP still stands behind Access (docs/AUTH.md). `admin@heydovo.com` is the `staging-infra` secret `ADMIN_EMAILS` (kept a secret like any later staff address, though this one is not personal). Mail to it goes to the owner's inbox, which stays out of the repository (`OWNER_INBOX`, D-062).
- **How it was applied:** infra/terraform/modules/platform/email.tf (a fifth rule), its test, infra/CLAUDE.md, docs/ENV.md (D-052).
- **Status:** Applied. (Changed 2026-11-30: Cloudflare's account-owned API tokens cannot manage Email Routing, so the owner creates the five forwards of D-062 and D-063 in the dashboard; Terraform's rules stay off behind `manage_email_rules` and keep DMARC.)

## 2026-12-01

### D-064 The test alert, the landing page, Figma and the legal drafts
- **Question:** what step 3 still needs to close (a test alert reaching the owner) and what step 4 needs first: whether a landing page exists, whether there is a Figma file for the brand, and where the legal drafts stand (docs/LAUNCH.md, "Before step 4").
- **Decision** (the owner, 2026-12-01):
  1. **Test alert:** once `ALERT_TO` is set, send one test alert: a check that fails, so the owner gets one "DOWN" email, then remove it. This is step 3's "a test alert reaches the on-call contact".
  2. **Landing page:** one already exists; step 4 brings it into `apps/website` instead of designing a new one (apps/website/CLAUDE.md). Where it lives is still to come from the owner.
  3. **Figma:** the owner has a Figma file; packages/ui takes its tokens (packages/ui/CLAUDE.md). The link is still to come.
  4. **Legal drafts:** Claude writes first drafts of the Terms of Service, Privacy Policy, Refund and Cancellation Policy and Vendor Terms, in English, from the decisions in this log, for the owner's lawyer to review and approve; the French versions follow the approved English. The drafts are a shared document outside the repository (they are not approved text, and the website takes only approved text with a version and effective date). They mark each point for the lawyer, the owner ([OWNER]: legal name, address, privacy officer, launch provinces, governing law) and the accountant.
- **Readings applied:** the test alert is an unused hostname, `https://alert-test.heydovo.com/health` (the only shape `HEALTH_URLS` accepts; with no record, or under a wildcard record, it cannot answer "ok"), added to ops-monitor's staging `HEALTH_URLS` in one deploy and removed in the next once the email has arrived, away from the Monday 13:23 UTC all-clear. Its "one more email when it is back" never comes, since the check is removed; the state it leaves in `OPS_KV` is not read while the URL is unlisted (the weekly report reads only the listed URLs), but it would silence a repeat: a repeated test (a lost email, or production at step 23) uses a new hostname, or first deletes the key `uptime:https://alert-test.heydovo.com/health`. Step 3's item counts as done only when the owner confirms the email arrived (a sent email can land in spam). Earlier drafts: docs/LAUNCH.md ("drafts updated") and docs/OPEN_ITEMS.md ("policy numbers in brackets") suggest earlier drafts; the owner chose new first drafts, so any earlier text is for the lawyer to merge.
- **Docs aligned:** docs/LAUNCH.md ("Before step 4", status line), docs/OPEN_ITEMS.md (the landing page item). docs/BUILD_PLAN.md step 4 and apps/website/CLAUDE.md already say to bring an existing landing page in, so they stand.
- **Status:** Partly applied. Item 2: the page is heydovo.com (D-065). Item 3: superseded by D-065 (the tokens come from the owner's Refero style). Item 4: the English drafts are written (2026-12-01) and wait for the owner's [OWNER] facts and the lawyer. Item 1 waits for `ALERT_TO`.

### D-065 The website's look, hero, content source and photographs
- **Question:** step 4's visual direction after the design research (docs/design/website): which wins where the owner's chosen Refero style and the heydovo.com brand (D-010) disagree, which hero, where the existing landing page is (D-064), and how the photographs are made.
- **Decision** (the owner, 2026-12-01):
  1. **Look of the website:** the owner's chosen Refero style ("Invisibletech", an editorial sketchbook on graph paper) as-is, the option described as "the style's colour roles wholesale (lime main button, blue for links only); fonts stay Funnel", chosen over a blend that kept the brand's ink and blue in the style's structure and over the current brand alone. Fonts stay Funnel Display and Funnel Sans, free on Google Fonts (the style's own faces are paid).
  2. **Hero:** option A, "Pinned tiles" (docs/design/website/research.md §9).
  3. **Content source:** the existing landing page is the one live at heydovo.com (D-064 item 2).
  4. **Photographs:** generated with OpenAI's newest image model on the owner's OpenAI account (gpt-image-2.6-flare was used), reviewed one by one (one was regenerated for a third arm). Search and answer-engine research runs through Treg.
- **Readings applied:**
  - "As-is", against the blend the owner turned down, means the style's own colour values in its roles: white dot-grid canvas, near-monochrome ink, blue only for wayfinding, lime only for the one conversion action ("Text Dovo"), pills, 12 px cards, 1 px hairlines, no shadows or gradients. The values are in docs/design/website/research.md §4.0, which replaces the colour values of §4.1 and §4.2.
  - The style's blue fails WCAG AA as text (4.17:1 on white), so link text uses `#0164E3`, the same hue darkened (5.3:1 on white, 4.7:1 on the tinted surfaces), and the source blue stays on dots, marks and other non-text. Labels use Funnel Sans uppercase instead of a third family (critique.md).
  - Scope: this replaces D-010's colours and their roles on the public website only. secure-pages and the vendor and admin portals keep docs/design/VENDOR_PORTAL.md until their own steps decide (see "Open").
  - Option A is built as amended by the independent critique (critique.md): three larger photo tiles from three different photographs, the conversation thread visible in the first screen, no floating message fragments and no staggered reveal. The owner can overrule this on the mockup.
  - The tokens come from this style (research.md §4.0), which the owner sent as the source of the design tokens; this replaces D-064 item 3 (taking them from a Figma file). A Figma file, if used, mirrors them.
  - Generated people are never presented as real customers, vendors or staff: no names or quotes beside them, and alt text describes the scene. Real photographs of partner stores replace them when there are some.
  - The style's full text stays out of this public repository (Refero's terms of use). The owner's OpenAI key is not written to the repository.
- **Open:** whether secure-pages (step 14) and the portals (steps 18 and 19) take the same roles, so the customer meets the same main-action colour on the PIN page (recommended; decided at those steps); a light-background Hey Dovo wordmark; launch cities, city pages, a `/faq` page and a Google Business Profile (docs/design/website/seo-aeo.md, which proposes them).
- **Docs aligned:** docs/design/website/ (new: README, research with §4.0, critique, SEO and AEO research, prompts, images), D-010's and D-064's status, docs/OPEN_ITEMS.md (the landing page item).
- **Docs still to align (at step 4, in their own folders):** packages/ui/CLAUDE.md (tokens from research.md §4.0, not Figma) and apps/website/CLAUDE.md (the landing page is heydovo.com; "brand tokens come from Figma").
- **Status:** Applied in docs/design/website; the website is built at step 4.

### D-066 Step 4: dependencies, hosting and the legal pages on staging
- **Question:** what step 4 (packages/ui and apps/website) may install, how the website runs on Cloudflare, and what staging shows for the legal pages while the lawyer reviews the drafts (docs/LAUNCH.md, "Before step 4").
- **Decision** (the owner, 2026-12-01; the owner asked to build step 4 in the same session as step 3):
  1. **Dependencies approved**, pinned exactly: next 16.4.6; react and react-dom 19.3.1; @astryxdesign/core, @astryxdesign/theme-neutral and @astryxdesign/cli 0.7.17 (Meta's Astryx, github.com/meta/astryx, MIT, with provenance); @stylexjs/stylex 0.19.2; @opennextjs/cloudflare 1.20.18; for tests only @playwright/test 1.63.0, @axe-core/playwright 4.14.1 (MPL-2.0) and lighthouse 13.6.0. Each was at least 7 days old with no advisory in npm's database on 2026-12-01.
  2. **Hosting:** full Next.js on Cloudflare Workers through the OpenNext adapter, chosen over a static export served by a small Worker.
  3. **Legal pages on staging:** the drafts, under a "DRAFT, not in effect" banner, kept out of search engines. Production shows only the lawyer-approved text, so building starts now and going live waits for it. (Changed by D-068: no draft text on staging either; the drafts stay out of the public repository.)
- **Readings applied:**
  - Pages are rendered on request, so docs/ARCHITECTURE.md's "static" no longer holds for the website (aligned).
  - `@opennextjs/cloudflare` brings about 400 packages with it (among them the AWS SDK, express and `cloudflare`), mostly build tooling; what ends up in the deployed Worker bundle is checked in part 2.
  - Next.js puts small bootstrap scripts inline in every page; they run only under a nonce made for each request, never `'unsafe-inline'`.
  - The website's staging address is `www-staging.heydovo.com`, following `vendors-staging` and `admin-staging` (D-054).
  - The Funnel fonts (SIL Open Font License) are served from the site itself, since the content security policy allows only the site and Cloudflare Web Analytics.
  - Photographs are served as pre-sized WebP files from the Worker's static assets on Cloudflare's network, in place of the Cloudflare Images binding apps/website/CLAUDE.md names.
  - @playwright/test 1.63.0 matches the Chromium preinstalled in the build container; CI installs the WebKit and Firefox builds for that version.
  - The plain npm name `astryx` is an unrelated, empty package and is never installed; Meta's packages are the `@astryxdesign` scope only (unofficial Vue and Svelte ports exist under other scopes).
- **Later the same day** (the owner, after part 1 was built):
  - The nonce reading is approved for the website: docs/SECURITY.md now says that on `apps/website` an inline script runs only with a nonce made for that request, never `'unsafe-inline'` or `'unsafe-eval'`. secure-pages and the portals keep "no inline scripts" until their own steps ask.
  - Type definitions approved as dev dependencies: @types/react and @types/react-dom 19.3.0, and @types/node 24.19.2, which Next.js requires (22.x failed pnpm's trust check through `undici-types`).
  - lighthouse 13.6.0 failed pnpm's trust check (its dependency chromium-bidi is published as a pre-release build) and is not installed. The page-speed budget is tested with Playwright instead: on a throttled phone profile, the largest image's load time, layout shift, total bytes and script size, each failing above a set limit.
- **Status:** Applied on staging (step 4; what is left: docs/PENDING.md).

### D-067 The QR code library and the security contact
- **Question:** `/start` shows desktop visitors a QR code (apps/website/CLAUDE.md), which needs an encoder; and `security.txt` needs a contact address (apps/website/CLAUDE.md, "[CONFIRM contact address]").
- **Decision** (the owner, 2026-12-01):
  1. **QR codes:** `uqr` 0.1.3 (unjs, MIT, no dependencies, 79 KB, SVG output; published 2026-04-03, no advisory in npm's database on 2026-12-01), pinned exactly, in apps/website.
  2. **Security contact:** `security@heydovo.com`, a sixth Email Routing forward to the owner's inbox, which the owner adds in the dashboard like the other five (D-062, D-063).
- **Docs still to align:** infra/terraform/modules/platform/email.tf (`forwarded_addresses`, which documents the dashboard rules) and its test; infra/CLAUDE.md's list of forwards.
- **Status:** Applied on staging; the email.tf alignment is in docs/PENDING.md.

### D-068 The legal drafts stay out of the public repository
- **Question:** the website's legal pages on staging were built from the drafts (D-066 item 3), but committing them would publish the unapproved text and the open questions for the lawyer to anyone, since the repository is public on GitHub (independent review of step 4 part 2a).
- **Decision** (the owner, 2026-12-01): the drafts stay only in the private shared document (D-064 item 4). Until the lawyer approves the text, each legal page on staging shows its real layout, marked "Under legal review" and not in effect, with a contact address and `noindex`, and no draft text. This replaces D-066 item 3's "the drafts, under a DRAFT banner".
- **Readings applied:** the `/start` counts store a campaign tag with a run of seven or more digits (it could be a phone number) as no tag; the first message keeps every tag that matches messaging-gateway's pattern, so attribution is unchanged (independent review of step 4 part 2a). A test fails if any file under `apps/website/src/content/legal` holds bracketed `[OWNER`, `[LAWYER` or `[ACCOUNTANT` marks or draft prose; a production build fails while any legal page lacks approved text, an effective date or a real version (the launch gate). No draft text was ever committed.
- **Docs aligned (D-052):** docs/THREAT_MODEL.md (the website: `/start`, script injection, campaign tags, unapproved or staging pages, abuse cases) and docs/ENV.md (the website's `ENVIRONMENT`, build stamp and `START_EVENTS`), for D-066 and D-067.
- **Status:** Applied.

### D-069 A time-boxed waiver for the cross-spawn CVE
- **Question:** CI's Trivy scan blocks on CVE-2026-137199 (critical), command injection in cross-spawn 7.0.6 when spawning batch files on Windows. The fix, 7.1.0, was published on 2026-11-28, so the workspace's 7-day release-age rule (`pnpm-workspace.yaml`) blocks it until 2026-12-05.
- **Decision** (the owner, 2026-12-01): a time-boxed waiver. `.trivyignore` ignores this one finding until 2026-12-06 (read as through that day: `exp:2026-12-07`, the date from which Trivy reports it again). On or after 2026-12-05, cross-spawn is pinned to 7.1.0 through pnpm overrides and the waiver is removed. Every other finding still blocks.
- **Readings applied:** the npm package cross-spawn reaches the repository only through developer tools (ESLint, in `@heydovo/config`); Next.js keeps its own vendored copy, which the Worker does not bundle, and Workers cannot spawn processes; CI runs on Linux. 7.1.0 passes the release-age rule from 2026-12-05T18:48Z.
- **Status:** Waiver applied; the pin is due on 2026-12-05 (docs/OPEN_ITEMS.md).

### D-070 Local stores for every community, not "African grocers"
- **Question:** the website's headline and copy said "your African grocer" (from the design research's brief and the root CLAUDE.md "focus: African and specialty grocers").
- **Decision** (the owner, 2026-12-01): Dovo is not limited to African stores; it is for every community. The site says "your local store".
- **Readings applied:** the headline is "Order from your local store by text." (French "Commandez à votre épicerie de quartier par texto.", the usual Canadian French for a local grocer); the descriptions name what Dovo orders from, the grocers and specialty stores in your neighbourhood; the root CLAUDE.md product line says local grocers and specialty stores for every community, still focusing on those not on Uber Eats/DoorDash; where docs/design/website (research, critique, SEO research) treats African grocers as the focus, this replaces it.
- **Open (for the owner):** the example conversation (a jollof order) and the photographs (mostly Black Canadian households and store owners, plantains and yams) still show one community: change the example order, and add photographs of other communities (new generated ones, or real photographs of partner stores).
- **Later the same day** (the owner: "yes", use OpenAI, and more illustration images, both photos and drawings): four new photographs (a Chinese Canadian shopkeeper, a Lebanese Canadian man in his seventies receiving a delivery, a Latin American bakery still life, a Punjabi Canadian family grocer) and seven hand-drawn line illustrations, generated with gpt-image-2.6-flare on the owner's OpenAI account and reviewed one by one; on wide screens the hero's three tiles show three communities (phones show two of them, and the page as a whole shows five); after an independent visual review the drawings were redrawn looser, as hand-made fineliner sketches, and the grocer photograph regenerated so the scale holds the lentils. The example order is everyday (milk, eggs, bread, bananas, rice: $34.31, tax rounded half up per line, docs/ALGORITHMS.md §3), and the Groceries request spans communities. The Open Graph image uses the bakery still life. Plan and prompts: docs/design/website/images-v2.md and prompts-v2.json. Still open: real photographs of partner stores when there are some; the French example uses the same 13% as English rather than Quebec's rates.
- **Docs aligned:** CLAUDE.md, docs/CONVERSATION.md (an example), docs/design/website/README.md, apps/website copy (English and French), the Open Graph images, the launch gate's evidence phrases, the e2e headline checks.
- **Status:** Applied.

### D-071 Illustrations and big icons as the asset style; channel icons in the hero
- **Question:** what the website's asset images are from now on, and how the ways to reach Dovo (text, WhatsApp, Meta's assistant, a call) are shown in the hero.
- **Decision** (the owner, 2026-12-02):
  1. **Asset style:** from now on the site's asset images are illustrations or big icons in the hand-drawn style already on it (made with OpenAI's gpt-image-2.6-flare), with some colour.
  2. **Colour:** one warm wash for illustrations and icons, apricot `#FFC7A6` (coral `#FF8C69` for small accents), laid behind the black ink line; lime stays only on the "Text Dovo" action and the wayfinding blue only on marks. This adds an illustration-only colour to D-065.
  3. **Channels:** the hero shows every way to reach Dovo with an icon: Text (SMS and RCS), WhatsApp, Meta AI (Muse) and Call. The WhatsApp icon is Meta's official glyph from its brand resource pack, and the Muse icon is Muse's official mark from muse.ai (Meta's Muse site), both downloaded at the owner's request ("get Meta AI icon, is the Muse icon"); Text and Call are our own drawn icons.
- **Readings applied:** trademarks are never redrawn or generated: WhatsApp's official glyph is used unaltered (Meta's WhatsApp brand guidelines: unaltered colours, never the most prominent feature); Google's RCS mark needs Google's approval, so Text covers SMS and RCS with our own icon; the Muse mark is used unaltered from Meta's own site (Meta publishes no brand page for it). On the live site a channel shows only once it works (WhatsApp and RCS step 8, calls step 21, Muse step 22), and the WhatsApp glyph and the Muse mark only once the owner confirms Meta's permission for each on a website (Meta's permission page is unclear on websites): the launch gate tracks all of these. Design and style guide: docs/design/website/channels-v1.md; brand sources and rules: docs/design/website/brand/README.md.
- **As built:** the row sits under the hero's actions (one line from 768 px, two by two on phones); Text and WhatsApp open `/start` in the page's language, Call is the configured number, Muse is a plain item until it is built. WhatsApp uses the official PNG from the pack, scaled only (its SVG keeps its colour in an internal style the site's static-file CSP could strip); Muse uses the official SVG unchanged. Production leaves out a channel whose claim is not ready (Muse until step 22); `whatsapp-mark-permission` blocks a production build until the owner confirms Meta's permission; `muse-mark-permission` blocks once Muse is ready. The French "Texter Dovo" buttons now open `/fr/start` (they opened the English page).
- **Open (for the owner):** Meta's permission for the WhatsApp logo and the Muse mark on a website, and whether the WhatsApp logo may sit inside the outlined "Open WhatsApp" button on `/start` (docs/PENDING.md).
- **Status:** Applied on staging.

## 2026-12-02 (Telnyx)

### D-072 Telnyx's omnichannel AI assistant as Dovo's conversation, and Hey Dovo's own Telnyx resources
- **Question:** the owner shared Telnyx's "omnichannel agent" stack (one Telnyx AI assistant across SMS, RCS, WhatsApp and calls) and asked for Hey Dovo's own Telnyx resources, without touching the account's other projects. The build docs give text conversations to Hey Dovo's own agent (agent-orchestrator, OpenAI through AI Gateway) and only calls to a Telnyx Voice AI assistant (D-060 item 7).
- **Decision** (the owner, 2026-12-02):
  1. **Conversation:** Telnyx's omnichannel AI assistant answers Dovo's conversations on every channel, with Hey Dovo's services as its tools, in place of the plan's own text agent. A redesign comes first (below); nothing is built on it until the owner approves that redesign.
  2. **Number:** a Toronto number for Hey Dovo, bought now.
- **How it was applied (2026-12-02):** in the shared Telnyx account, only two new resources named for Hey Dovo: the messaging profile `heydovo-staging` (id `4001a234-63ae-4013-bba4-0ed6ff2d871c`; destinations Canada only; a daily spend limit of 5.00 in the account's currency, USD; no webhook; no assistant) and the number `+14375633122` on it (a Toronto local number with SMS, MMS and voice, 1.00 USD a month; customer reference `heydovo-staging`; no voice connection). The account's other profiles, numbers, assistants and applications were left as they were. Nothing else is created in the account without the owner's OK; the provider registrations (RCS, SMS sender, WhatsApp, Voice AI, Number Lookup) stay the owner's (docs/LAUNCH.md).
- **Readings applied:**
  - The golden rules hold whatever answers the conversation: every charge needs a summary, an explicit yes and the PIN or a paid link, enforced in our code; only wallet-payments-service moves money; the assistant reaches our services only through tools whose checks are in code. Until those tools and checks are built and tested, no assistant is attached to the number, so nothing can promise an order. The website keeps its placeholder number until the channels work.
  - **Until the owner approves the redesign, the docs stand as written:** docs/ARCHITECTURE.md, docs/CONVERSATION.md, CLAUDE.md's stack line, docs/BUILD_PLAN.md and the CLAUDE.md of agent-orchestrator and messaging-gateway (which holds the voice adapter). Step 5 (api-gateway) goes ahead as written; tool routes the redesign may add come later as a versioned contract change. Steps 8, 16, 21 and 22 wait for the approved redesign.
  - **The key:** the Telnyx API key the owner shared in the conversation is to be rotated. It belongs to the shared account, so it reaches the other projects' numbers and billing too; docs/ENV.md rule 6 asks for one Telnyx key per environment, so ask Telnyx whether a key can be limited to Hey Dovo's resources, or give Hey Dovo its own Telnyx account. The new key is a secret, never in the repository.
- **Open (the redesign, an architecture memo for the owner's approval), at least:**
  - where conversation state and memory live, and the one-conversation-per-user Durable Object (ARCHITECTURE);
  - secret masking before any model sees a message (D-050, docs/ALGORITHMS.md §15 and §23), and untrusted text kept as data (golden rule 5);
  - the consent check, the reply codes and the step-up hour (D-006, D-039, CONVERSATION §3, ALGORITHMS §4, §14, §17), the PIN flow and secure links as tools, "this wasn't me" (§18), vendor mode, and Meta Muse (§24, step 22);
  - data location and retention: conversations kept 12 months (§22) against D-059 item 9 (Telnyx transcript retention at the minimum), Quebec's Law 25, a privacy assessment and a THREAT_MODEL boundary (docs/SECURITY.md);
  - cost and model: D-060 item 7's $50 AI Gateway limit covers the text agent's model calls; a model billed by Telnyx leaves the gateway's cap and logging controls, and a provider other than the recorded one needs the owner's OK;
  - which docs and build steps change (agent-orchestrator, messaging-gateway, steps 8, 16, 21, 22).
- **Docs still to align (after the redesign is approved):** docs/ARCHITECTURE.md, docs/CONVERSATION.md, docs/BUILD_PLAN.md, CLAUDE.md, the service CLAUDE.md files above, and the protected docs it touches (SECURITY, THREAT_MODEL, ALGORITHMS, ENV) with the owner's OK for new rules.
- **Status:** Partly applied (the Telnyx resources); the redesign is next (docs/PENDING.md, docs/OPEN_ITEMS.md).

### D-073 The Telnyx assistant attached to the number; consent on the PIN page for calls; the model; the shared account
- **Question:** the four decisions of D-072's redesign memo: how texts reach the assistant, what counts as the explicit YES on a call, how the model is chosen, and whether Hey Dovo gets its own Telnyx account before real customers.
- **Decision** (the owner, 2026-12-02):
  1. **Texts:** the Telnyx assistant is attached to the number (the messaging profile's assistant) and answers SMS, RCS and WhatsApp itself. The owner chose this over the recommended design (our gateway in front, masked text passed through Telnyx's chat API), having been told it breaks secret masking before the model (D-050), the approval check in our code and the reply filter.
  2. **Calls:** a spoken yes only makes Dovo text the secure link; the PIN page, which shows the summary again, is the explicit YES (the Muse rule, docs/ALGORITHMS.md §24).
  3. **Model:** run our test suite (prompt injection, French, tool accuracy) on two or three models Telnyx offers and take the cheapest that passes, preferring one Telnyx hosts itself; the owner approves the provider before production.
  4. **Account:** Hey Dovo stays in the shared Telnyx account, also once real customers use it, relying on our code's checks plus a daily check that alerts if the assistant's settings change. The owner was told the key reaches the whole account; that reach is accepted.
- **What this changes (facts, not new rules):**
  - Telnyx's model sees and Telnyx stores what a person types, secrets included, before our code can act.
  - Whether our code still receives each message (a copy by webhook while the assistant is attached) is not known yet [CONFIRM Telnyx]. Only if it does can the rest of D-050 and D-051 run on texts: hiding secrets before our database stores anything, the forced reset when a PIN appears (§15), the sealed re-check, the card warning. If it does not, none of them run on texts.
  - The reply filter (§23, D-059 item 9) does not see the assistant's text replies.
  - Unchanged: only wallet-payments-service moves money; summaries, hashes and idempotency keys are made in our code; PIN and payment links are sent by our code, never written by the assistant; Muse linking (§24) has its own door. A vendor's reply code is still verified in our code when it reaches us, but now as an argument the model passes to a tool.
- **D-072's reading stands:** no assistant is attached to the number until its tools and their checks are built and tested.
- **Open (for the owner, with the design doc):**
  - **The YES on texts (proposed reading, needs the owner's OK):** with the assistant judging the chat "yes", make the secure PIN page, showing the summary from order-booking, the explicit YES on texts too, as on calls and Muse. It replaces the consent check in code (§4, docs/CONVERSATION.md §3). For payment-link orders, which have no PIN page, our page would show the summary before Stripe's.
  - Actions that cost money without a PIN step today (a cancellation with a fee, the over-cap choice of §4, vendor commands under §14 and §17, "this wasn't me" and STOP): which ones go through the secure page or a code check, now that their words reach us through the model.
  - How the daily check reads Telnyx (messaging-gateway holds the only key today; docs/ENV.md rule 6).
  - D-072's open points not answered here: conversation state and memory, retention (12 months, §22) against Telnyx's minimum (D-059 item 9), erasure, Quebec's Law 25 and the privacy assessment, the tool boundary in THREAT_MODEL.
- **Supersedes:** for texts answered by the Telnyx assistant: D-050's "before any model sees a message", the consent check in code (§4) and the reply filter (§23, D-059 item 9's "replies still go through the output filter"); D-060 item 7's split (the AI Gateway limit covers only what our own code sends to OpenAI; the conversation's model is billed by Telnyx); D-072's question on the key's reach. The old entries carry a note.
- **Docs still to align (after the design doc is approved):** the design doc docs/design/telnyx-assistant.md first, then docs/ARCHITECTURE.md, docs/CONVERSATION.md, docs/CONTRACTS.md, docs/BUILD_PLAN.md (steps 8, 16, 21), CLAUDE.md, services/messaging-gateway and services/agent-orchestrator CLAUDE.md, docs/LAUNCH.md, docs/TESTING.md, and the protected docs: docs/SECURITY.md, docs/THREAT_MODEL.md, docs/ALGORITHMS.md (§4, §14, §15, §17, §22, §23), docs/ENV.md. The privacy drafts (with the lawyer): Telnyx processes conversation content with AI.
- **Status:** Decided (the four answers). The design is not yet approved, so nothing is built on it (D-072).
