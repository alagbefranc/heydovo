# auth-security-service

## Purpose
Everything about proving who someone is: phone OTP, transaction PIN, the second factor for a PIN reset (a passkey or an emailed code, D-076), secure single-use links (including the vendor's one-tap action link, D-074), vendor/staff session checks and roles, re-verification. Read docs/AUTH.md, docs/ALGORITHMS.md §7–9 and §15 and docs/SECURITY.md first.

## Owns (schema `authsec`: Supabase owns `auth`, D-056)
- `otp_challenges` (id, phone_e164, code_hash, purpose, expires_at, attempts, consumed_at)
- `pins` (user_id PK, pin_hash, set_at, failed_attempts, locked_at, reset_required_at, reset_at, spend_hold_until, spend_hold_kind cap|blocked)
- `secure_links` (id, token_hash UNIQUE, user_id, purpose, ref_type, ref_id, amount_cents, summary_hash, expires_at, used_at)
- `pin_approvals` (id, link_id, user_id, ref_type, ref_id, amount_cents, summary_hash, expires_at, redeemed_at, redeem_key)
- `action_codes` (id, phone_e164, action, ref_type, ref_id, code_hash, expires_at, used_at): the vendor action records; the code goes (D-074, "Vendor actions" below)
- `staff_roles` (auth_user_id, role owner|support|finance|ops), `vendor_staff_index` (auth_user_id → vendor_id, role) synced from vendor-service events
- `security_events` (id, user_id, kind, detail, at)
- To add at this step (D-076; tables and policies go into docs/RLS_POLICIES.md with them): each customer's passkeys (credential id and public key, never a private key) and the emailed reset-code challenges.

## Key logic
- OTP: 6 digits, hashed, 5 min, 5 attempts, send-rate limits; delivered via `message.send`. One-time codes stay texted and are typed only on our secure page or in the dashboard, never to Dovo (D-075). Telnyx keeps every text we send, and users of the shared Telnyx account can read them, codes and links included (D-073 item 4); D-076 limits what that gives them.
- PIN: weak-PIN rejection, peppered argon2id (versioned pepper), constant-time verify, 5-attempt lock, a 24 h spending cooldown after reset and a support check for long-inactive resets (docs/AUTH.md §2). Pepper in Secrets Store. RESET_REQUIRED after an exposure in chat (§7): `verifyPin` refuses with `PIN_RESET_REQUIRED`, open `pin_approve` links are voided, and the new PIN must differ from the old one.
- PIN reset (D-076): the texted `pin_reset` link opens the page and the SIM-change check runs first; then a second factor that never goes through Telnyx: the passkey saved at wallet setup (WebAuthn, checked on our secure page against the public key kept here), or without one a code emailed to the person's confirmed email (sent by notification-service through Cloudflare, never Telnyx). With neither (no passkey and no confirmed email, or both lost), support checks the person's identity before the wallet unlocks, as for the `inactive_reset` block; no new PIN is set until then and the old PIN stays in place, so nobody can replace a customer's PIN and lock them out. After any reset the cooldown of D-004 applies. The wallet is optional (D-076): a locked wallet never stops paying by link.
- Secure links: 256-bit token, store sha256 only, purpose-bound, TTLs, single use, Turnstile on POST.
- `verifyPin(token, pin)` for pin_approve → record a one-time approval and emit `pin.verified` with bound refType/refId/amount/summaryHash and the `approvalId` (docs/ALGORITHMS.md §8). `redeemApproval`, on its own entrypoint bound only by wallet-payments-service, answers yes once, before expiry, and only when every bound field matches; a retry with the same idempotencyKey gets the same answer.
- `checkSecretExposure({sender, candidates})` (docs/ALGORITHMS.md §15) lives on its own named entrypoint, which only messaging-gateway and mcp-connector-service bind (enforced by the binding allow-list in `infra/`), and is never routable from api-gateway. `sender` is exactly one of an E.164 number or a WhatsApp BSUID. Find the user through user-service (`getByPhone` / `getByBsuid`), then answer per candidate `pin`, `otp`, `none` or `unavailable` exactly as §15 defines, including the cases where no comparison is made and the limit of 5 non-matching comparisons per user per 24 h. A lookup failure or internal error is `unavailable`, never `none`. On `pin`, set RESET_REQUIRED straight away (do not wait for the event). On `otp`, cancel that code. Write each non-matching comparison to `security_events` without the digits. It never counts as a PIN attempt and never approves or unlocks anything.
- After a PIN reset (docs/ALGORITHMS.md §7): a 24-hour cap on wallet approvals ($50 in total by default), reported by `getSpendAllowance(userId)` and enforced in `createSecureLink` for `pin_approve` (`PIN_RESET_HOLD`). Before a reset, a SIM-change lookup through messaging-gateway (`lookupNumber`); a reported change blocks approvals completely for 72 hours (`simChangeHoldHours`, D-059) and flags the account for staff review; the block ends by itself after 72 hours if there are no other risk signals; when it ends, the PIN-reset cooldown follows and the first spend needs OTP + PIN (D-059, D-060).
- Vendor actions (D-074, docs/ALGORITHMS.md §14, §17): ready on a delivery order (it books a courier) and pausing a store (it stops the store) are confirmed through a one-tap link our code texts to the staff phone, in place of the reply codes. The link has its own purpose: one use, only for that order and action, valid until the order moves on; for a pause, which has no order, bound to that store's pause and short-lived, as the pause code was. Opening it does nothing: the page has one button behind Turnstile (D-075). On WhatsApp and RCS a button whose tap reaches our code with its live token still works in its place [Q6]. Each action record keeps its button token; the code goes. Vendor commands that neither cost money nor stop the store stay plain text (D-006). Which services ask for these links is [CONFIRM] (read so far: notification-service and agent-orchestrator; "Allowed callers" below); the link token reaches only api-gateway and this service (D-021).
- Vendor/staff: validate Supabase JWTs, require 2FA (AAL2), resolve roles.
- Re-verification triggers (90-day inactivity, secret exposure, risk signals) → `auth.reverify_required`.

## Events
Publishes: auth.phone_verified, pin.set, pin.reset, pin.verified, pin.failed, pin.locked, auth.reverify_required.
Consumes: security.secret_exposed, vendor staff changes, user.closed.

## Must never
- Log or return PINs, OTPs, tokens or hashes. Accept a PIN from anywhere but the secure page route (`checkSecretExposure` is a leak check, not a way to submit a PIN: its only effects are a forced reset or a cancelled code). Accept a code typed in chat: one-time codes are entered only on our page or in the dashboard (D-075), and reply, alert and step-up codes are not used any more (D-074). Log, store or queue the digits passed to `checkSecretExposure`. Allow a link to be used twice or for another purpose/amount. Let a PIN reset rest on texts alone, or send anything for its second factor through Telnyx (D-076).

## Tests
Weak PIN list, hashing + pepper, lockout and unlock, timing-safe compare, link expiry/replay/tamper/wrong purpose, Turnstile failure, OTP limits, JWT without 2FA rejected, role matrix, exposure check (digits match the PIN, match a live OTP, match nothing, sender has no PIN; every `unavailable` case: limit reached, PIN locked, reset required, open setup or reset link, unlinked BSUID, user lookup failure; never counts toward the lockout; digits absent from logs, errors and traces; only the exposure entrypoint exposes it), RESET_REQUIRED (blocks `verifyPin`, voids open approve links, rejects reuse of the old PIN), approvals (redeemed once, expired, wrong amount, ref or user, retry with the same key, reachable only from the wallet entrypoint), post-reset cap (under, at and over the cap, ends after 24 hours, the first PIN is not a reset), SIM-change block, PIN reset factors (D-076: a passkey that passes and one that fails, an emailed code to a confirmed email and to an unconfirmed one, neither factor → no new PIN until support has checked and the old PIN still works), vendor action links (one use, wrong order or action, expired when the order moves on, a pause link for another store or after its short life, opening it does nothing, Turnstile on the button, a button token that is live, reused or voided).
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).

## Fakes in use
- user-service `getByPhone` / `getByBsuid` (for `checkSecretExposure`) until docs/BUILD_PLAN.md step 7.
- messaging-gateway `lookupNumber` (the SIM-change check before a PIN reset) until docs/BUILD_PLAN.md step 8.

## Open (D-076, for the owner) [CONFIRM]
- Adding or changing the email or the passkey today needs only the secure link and a one-time code (docs/AUTH.md §2), both texts that pass through Telnyx. Proposed: either needs the existing factor; with none yet, the new one counts for a reset only after 72 hours, with an alert to the phone (and the old email, if any), and support can cancel it.
- Support's identity check uses the name, saved address and a recent order, all visible in the records Telnyx keeps; it needs something an account user cannot read (docs/ALGORITHMS.md §18's list is still [CONFIRM]).
- The PIN at onboarding: with the wallet optional, whether only people who choose a wallet set a PIN; if so, how a customer without a PIN unfreezes after "That wasn't me" and links Muse.
- After support approves a reset with neither factor, how the new PIN is set without a texted link and code that an account user could race the customer to.
- With a passkey, whether the texted one-time code is still asked for at a reset (proposed: no; with an email code it stays).
- A voluntary PIN change uses a `pin_reset` link (D-050): proposed, entering the current PIN replaces the second factor.
- The unfreeze link and the first spend after a reset: whether they need the passkey or email code too (proposed: yes for unfreeze).
- How this service learns that an email is confirmed, and how the emailed code reaches notification-service without an event carrying it, are set with the contract change at this step.
- The WebAuthn library for passkeys is a new dependency, asked first at this step.
- Also open (D-074): whether a one-tap link texted to a number before its step-up hour began still works during that hour.

## Added scope (designed 2026-11-27)
Read docs/ALGORITHMS.md §17, §18, §20 and §24 as well.

### Allowed callers
Enforced like the wallet's table: one named entrypoint per caller, plus the CI check of service bindings in `infra/`. The rows marked "(D-074)" or "(D-076)" describe the contract change asked first at this step; until then packages/contracts holds the old methods (docs/CONTRACTS.md, "Changes for D-074 to D-078").

| Method | Allowed callers |
|--------|-----------------|
| `createSecureLink` for `pin_approve`, `track`; `getSpendAllowance` | order-booking-service |
| `createSecureLink` for `topup`, `pay_link`; `redeemApproval`; `redeemStaffApprovals`; `verifyStepUp` | wallet-payments-service |
| `createSecureLink` for `setup`, `privacy`, `not_me` (also when `report_not_me` resends it, D-078 rule 7), `unfreeze`, `clients`, the vendor action link [CONFIRM, below]; `startPinReset`; `getCommandPolicy`; `recordCommandSignal`; `freeze` (button token); `issueActionCode` (the action record and its button token; the code goes, D-074) | agent-orchestrator |
| `issueActionCode` (as above); `createSecureLink` for `not_me` (email copy) and the vendor action link [CONFIRM, below] | notification-service |
| `createSecureLink` for `muse_link`; `checkSecretExposure` | mcp-connector-service |
| `checkSecretExposure` | messaging-gateway |
| `startOtp` / `verifyOtp` for `vendor_staff_phone` | vendor-service |
| `resolveLink`, `startOtp`, `verifyOtp`, `setPin`, `verifyPin`, `startPinReset` (from a locked approve page), `freeze` (link token), `unfreeze` (link token, OTP, PIN), the vendor action link (D-074), passkey registration and check and the emailed reset code (D-076) | api-gateway for secure-pages (the link token is the proof; this service is the only one that ever receives a link token, D-021) |
| `verifyStaffSession`, `verifyVendorSession`, `approveStaffAction`, `listBlocks`, `liftBlock` | api-gateway (the session is the proof) |
| `requireReverification` | wallet-payments-service, admin-service |

`verifyActionCode` (agent-orchestrator), `getStepUpCode` (notification-service) and `listStepUpCodes` (api-gateway) served typed reply, alert and step-up codes; they go with them (D-074), in the same contract change.

Not decided [CONFIRM]:
- **Who asks for the vendor's one-tap link** (D-074 says only "a link our code texts to the staff phone"). Read so far: notification-service for alerts and agent-orchestrator for its confirmations, the two that issue action records today. Which `actor.via` an action taken on that page records is open too.
- **Who asks for the paid-cancellation and over-cap links** (D-074). order-booking owns the order's state, and its amounts and summary hash are the anchor, as for `pin_approve`, which order-booking asks for. So these links are bound to the order, the amounts and the summary hash as order-booking computes them, never to values the agent supplies; whether order-booking asks for them, or agent-orchestrator with values read from order-booking, is open.

### Added data and logic
- `pins` gains `pepper_version`. `action_codes` gains `button_token_hash` and `voided_at`. New: `command_guards` (phone_e164, step_up_until, coded_lock_until, wrong_codes, declines_streak, unknown_refs), `blocks` (id, subject_type, subject_id, kind, set_at, until, lifted_at, lifted_by, reason), `staff_approvals` (id, staff_id, action, ref_type, ref_id, amount_cents, expires_at, redeemed_at, redeem_key). With no codes typed (D-074), `coded_lock_until` and `wrong_codes` have nothing left to count; whether the coded-command lock goes is settled with the contract change [CONFIRM].
- Actions: one record per recipient phone with a button token (and, where §14 needs it, a one-tap link); void every open action and link for an order and step on `order.*` / `booking.*`, and for a staff member on removal (§17).
- Command state: `getCommandPolicy` and `recordCommandSignal`, with the step-up threshold in config (§17).
- Blocks: the table in §18 is the whole state machine. `freeze` from a `not_me` link or button; `liftBlock` verifies the staff session itself, needs a reason and the identity check result, and a second approval where §18 says so; the post-reset cap cannot be lifted. Emit `security.block_set` / `security.block_lifted`.
- Staff approvals: `approveStaffAction` and `redeemStaffApprovals` exactly as §20.
- Muse linking: OTP then PIN on the `muse_link` page; refuse while any block is active; the 24-hour cap for a newly linked client (§24).

### Added tests
Each row of the caller table (a method is not exposed on any other entrypoint); action records, button tokens and one-tap links (right, wrong, reused, voided by an event, wrong phone); every row and column of the §17 command table; the step-up threshold and expiry, and every vendor text during the hour answered "portal only"; every block in §18 (set, what it stops, how it ends, who may lift, second approval, the cap that cannot be lifted); a typed "not me" freezes nothing; unfreeze needs the link, the OTP and the PIN; `verifyStepUp` only after an OTP on a `privacy` link, and expired after a short time; staff approvals (same person twice, wrong amount, wrong ref, expired, reused, not enough for the amount); pepper rotation re-hash; Muse linking refused under each block.

## Decisions of 2026-11-29 (docs/DECISIONS.md)
- **Link tokens (D-021):** only this service receives them. `resolveLink` gives api-gateway the user, the link id, the ref bound to the link, `otpRequired` and `otpVerifiedAt`; the gateway then calls other services with those verified values. `verifyOtp` with a link token marks that link as confirmed. A route marked `stepUp: "otp"` in packages/contracts (closing an account or a wallet, a privacy export) runs only after that.
- **OTP before a spend (AUTH.md §2):** the first spend after 90 days without activity, a secret exposure, a PIN reset or the end of a SIM-change block (D-059) needs an OTP on the approve link first: `resolveLink` says `otpRequired`, and `verifyPin` refuses with `OTP_REQUIRED` until it is done.
- **PIN reset after 90+ days without activity (AUTH.md §2):** a new block kind, `inactive_reset`, and a review item of the same kind: the wallet stays locked until support has checked identity. The setting names follow AUTH.md: `pinResetCooldownCents` and `pinResetCooldownHours`.
- **Alert codes (D-025):** replaced by the alert's link and button (D-074).
- **Staff approvals (D-026, AUTH.md §4 and §7):** `approveStaffAction` is open to owner, finance and support and needs a fresh 2FA (within 10 minutes). `redeemStaffApprovals` is called only by the wallet, and also counts what each staff member approved alone in the last 24 hours: past `refundStaffDailyCapCents` one approval is not enough. The `delivery_over_cap` approval no longer exists (D-022).
- **Vendor sessions (D-023):** `verifyVendorSession` also returns the vendor's status (from vendor-service, never from the token), so api-gateway can refuse a vendor that is not approved on every route except the onboarding ones. Both session checks also return `twoFactorAt`, for routes that need a fresh 2FA.

## Decisions of 2026-11-30 (docs/DECISIONS.md)
- **Vendor step-up hour (D-034, as changed by D-074):** unusual plain-text activity from a vendor number (for example three declines in a row within 30 minutes) starts a step-up hour, and the owner and staff are alerted (`security.block_set`, docs/ALGORITHMS.md §14). For that hour, vendor actions from that number work only in the vendor portal (signed in with 2-step verification); texts get a reply saying so. There is no step-up code: `getStepUpCode`, `listStepUpCodes` and `codeMaxTries.vendorStepUp` go in the contract change at this step.
- **"That wasn't me" (D-035, as changed by D-074):** `freeze` takes a button token (where its reply reaches our code [Q6]) or the `not_me` link; the typed alert code and `codeMaxTries.notMe` go. `report_not_me` only resends the link (D-078 rule 7). A freeze blocks wallet spending and voids every open PIN and payment link; new orders by payment link still work (D-076). `unfreeze` needs the `unfreeze` link confirmed with an OTP, then the PIN, and only for the owner's own "That wasn't me" freeze; it is refused (BLOCK_NOT_LIFTABLE) for any other freeze and while a PIN-reset cooldown or SIM-change block is active (D-047).
- **Codes (D-048):** this service generates no reply, alert or step-up codes (D-074). "Yes, it was me" never unlocks anything.
- **Payout setup (D-036):** the wallet no longer verifies vendor sessions; a session token reaches only this service, with no exception.
- **Closing a wallet (D-038):** an OTP verified on a `privacy` link records a short-lived step-up (userId, purpose `close_wallet`, verifiedAt); the wallet asks `verifyStepUp` before it closes.

## Decisions of 2026-11-30, ninth round (D-059)
- **SIM-change block:** 72 hours (`simChangeHoldHours`). It ends by itself after that if there are no other risk signals on the account; when it ends, the PIN-reset cooldown follows (the $50 cap for 24 hours, D-060), and the first spend needs OTP + PIN (`otpRequired` on the approve link). Readings, not yet confirmed [CONFIRM]: which signals count as other risk signals (read so far: any open risk signal or review item other than the SIM change's own); with other risk signals it stays until staff lift it; staff may still lift it earlier, with the identity check and a second staff member (docs/ALGORITHMS.md §18).
- **Freezes:** a "That wasn't me" freeze is lifted by the customer (`unfreeze`: link + OTP + PIN), with no staff; it is still refused while a PIN-reset cooldown or SIM-change block is active (D-047), and then staff lift it, two staff members as before D-059 [CONFIRM]. A fraud freeze set by staff is lifted with `liftBlock` by one staff member with a reason, or with a second approval when the account has open fraud or chargeback flags. Knowing about open chargebacks needs this service to receive `chargeback.*` (a contract change, to build).
- **Chargebacks:** the account's first chargeback pauses top-ups and ordering pending a support review; a chargeback confirmed as fraudulent closes the account (docs/ALGORITHMS.md §18, §21). §18 lists the pause with the blocks this service owns; its block kind is a contract change, to build.
- **Tests to add:** the SIM-change block ending at 72 hours with and without other risk signals, then the PIN-reset cooldown after the block ends (`PIN_RESET_HOLD` above $50 for 24 hours, D-060) and `OTP_REQUIRED` on the first spend; `unfreeze` without staff; a fraud freeze lifted by one staff member, and refused with one when the account has an open fraud or chargeback flag.
