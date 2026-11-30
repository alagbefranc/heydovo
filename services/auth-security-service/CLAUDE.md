# auth-security-service

## Purpose
Everything about proving who someone is: phone OTP, transaction PIN, secure single-use links, vendor/staff session checks and roles, re-verification. Read docs/AUTH.md, docs/ALGORITHMS.md §7–9 and §15 and docs/SECURITY.md first.

## Owns (schema `authsec`: Supabase owns `auth`, D-056)
- `otp_challenges` (id, phone_e164, code_hash, purpose, expires_at, attempts, consumed_at)
- `pins` (user_id PK, pin_hash, set_at, failed_attempts, locked_at, reset_required_at, reset_at, spend_hold_until, spend_hold_kind cap|blocked)
- `secure_links` (id, token_hash UNIQUE, user_id, purpose, ref_type, ref_id, amount_cents, summary_hash, expires_at, used_at)
- `pin_approvals` (id, link_id, user_id, ref_type, ref_id, amount_cents, summary_hash, expires_at, redeemed_at, redeem_key)
- `action_codes` (id, phone_e164, action, ref_type, ref_id, code_hash, expires_at, used_at)
- `staff_roles` (auth_user_id, role owner|support|finance|ops), `vendor_staff_index` (auth_user_id → vendor_id, role) synced from vendor-service events
- `security_events` (id, user_id, kind, detail, at)

## Key logic
- OTP: 6 digits, hashed, 5 min, 5 attempts, send-rate limits; delivered via `message.send`.
- PIN: weak-PIN rejection, peppered argon2id (versioned pepper), constant-time verify, 5-attempt lock, reset via OTP, 24 h spending cooldown after reset and support check for long-inactive resets (docs/AUTH.md §2). Pepper in Secrets Store. RESET_REQUIRED after an exposure in chat (§7): `verifyPin` refuses with `PIN_RESET_REQUIRED`, open `pin_approve` links are voided, and the new PIN must differ from the old one.
- Secure links: 256-bit token, store sha256 only, purpose-bound, TTLs, single use, Turnstile on POST.
- `verifyPin(token, pin)` for pin_approve → record a one-time approval and emit `pin.verified` with bound refType/refId/amount/summaryHash and the `approvalId` (docs/ALGORITHMS.md §8). `redeemApproval`, on its own entrypoint bound only by wallet-payments-service, answers yes once, before expiry, and only when every bound field matches; a retry with the same idempotencyKey gets the same answer.
- `checkSecretExposure({sender, candidates})` (docs/ALGORITHMS.md §15) lives on its own named entrypoint, which only messaging-gateway and mcp-connector-service bind (enforced by the binding allow-list in `infra/`), and is never routable from api-gateway. `sender` is exactly one of an E.164 number or a WhatsApp BSUID. Find the user through user-service (`getByPhone` / `getByBsuid`), then answer per candidate `pin`, `otp`, `none` or `unavailable` exactly as §15 defines, including the cases where no comparison is made and the limit of 5 non-matching comparisons per user per 24 h. A lookup failure or internal error is `unavailable`, never `none`. On `pin`, set RESET_REQUIRED straight away (do not wait for the event). On `otp`, cancel that code. Write each non-matching comparison to `security_events` without the digits. It never counts as a PIN attempt and never approves or unlocks anything.
- After a PIN reset (docs/ALGORITHMS.md §7): a 24-hour cap on wallet approvals ($50 in total by default), reported by `getSpendAllowance(userId)` and enforced in `createSecureLink` for `pin_approve` (`PIN_RESET_HOLD`). Before a reset, a SIM-change lookup through messaging-gateway (`lookupNumber`); a reported change blocks approvals completely for 72 hours (`simChangeHoldHours`, D-059) and flags the account for staff review; the block ends by itself after 72 hours if there are no other risk signals; when it ends, the PIN-reset cooldown still follows [CONFIRM] and the first spend needs OTP + PIN (D-059).
- Action codes for the few SMS commands that need one (docs/ALGORITHMS.md §14: READY for a delivery order, PAUSE, a cancellation that costs the customer money, and any command during the step-up hour): `issueActionCode({phoneE164, action, refType?, refId?})` returns a 3-character code once and stores only its hash; `verifyActionCode({phoneE164, code})` returns the bound action and ref, single use, and counts wrong tries (5 in an hour → coded commands by SMS off for that number for an hour + alert). notification-service and agent-orchestrator issue codes; only agent-orchestrator verifies them.
- Vendor/staff: validate Supabase JWTs, require 2FA (AAL2), resolve roles.
- Re-verification triggers (90-day inactivity, secret exposure, risk signals) → `auth.reverify_required`.

## Events
Publishes: auth.phone_verified, pin.set, pin.reset, pin.verified, pin.failed, pin.locked, auth.reverify_required.
Consumes: security.secret_exposed, vendor staff changes, user.closed.

## Must never
- Log or return PINs, OTPs, tokens or hashes. Accept a PIN from anywhere but the secure page route (`checkSecretExposure` is a leak check, not a way to submit a PIN: its only effects are a forced reset or a cancelled code). Log, store or queue the digits passed to `checkSecretExposure`. Allow a link to be used twice or for another purpose/amount.

## Tests
Weak PIN list, hashing + pepper, lockout and unlock, timing-safe compare, link expiry/replay/tamper/wrong purpose, Turnstile failure, OTP limits, JWT without 2FA rejected, role matrix, exposure check (digits match the PIN, match a live OTP, match nothing, sender has no PIN; every `unavailable` case: limit reached, PIN locked, reset required, open setup or reset link, unlinked BSUID, user lookup failure; never counts toward the lockout; digits absent from logs, errors and traces; only the exposure entrypoint exposes it), RESET_REQUIRED (blocks `verifyPin`, voids open approve links, rejects reuse of the old PIN), approvals (redeemed once, expired, wrong amount, ref or user, retry with the same key, reachable only from the wallet entrypoint), post-reset cap (under, at and over the cap, ends after 24 hours, the first PIN is not a reset), SIM-change block, action codes (right code, wrong code, reuse, wrong phone, lock after 5 wrong, expiry).
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).

## Fakes in use
- user-service `getByPhone` / `getByBsuid` (for `checkSecretExposure`) until docs/BUILD_PLAN.md step 7.
- messaging-gateway `lookupNumber` (the SIM-change check before a PIN reset) until docs/BUILD_PLAN.md step 8.

## Added scope (designed 2026-11-27)
Read docs/ALGORITHMS.md §17, §18, §20 and §24 as well.

### Allowed callers
Enforced like the wallet's table: one named entrypoint per caller, plus the CI check of service bindings in `infra/`.

| Method | Allowed callers |
|--------|-----------------|
| `createSecureLink` for `pin_approve`, `track`; `getSpendAllowance` | order-booking-service |
| `createSecureLink` for `topup`, `pay_link`; `redeemApproval`; `redeemStaffApprovals`; `verifyStepUp` | wallet-payments-service |
| `createSecureLink` for `setup`, `privacy`, `not_me`, `unfreeze`, `clients`; `startPinReset`; `verifyActionCode`; `getCommandPolicy`; `recordCommandSignal`; `freeze` (button token, or the sender's phone + alert code); `issueActionCode` | agent-orchestrator |
| `issueActionCode`; `createSecureLink` for `not_me` (email copy); `getStepUpCode` | notification-service |
| `createSecureLink` for `muse_link`; `checkSecretExposure` | mcp-connector-service |
| `checkSecretExposure` | messaging-gateway |
| `startOtp` / `verifyOtp` for `vendor_staff_phone` | vendor-service |
| `resolveLink`, `startOtp`, `verifyOtp`, `setPin`, `verifyPin`, `startPinReset` (from a locked approve page), `freeze` (link token), `unfreeze` (link token, OTP, PIN) | api-gateway for secure-pages (the link token is the proof; this service is the only one that ever receives a link token, D-021) |
| `verifyStaffSession`, `verifyVendorSession`, `approveStaffAction`, `listBlocks`, `liftBlock`, `listStepUpCodes` | api-gateway (the session is the proof) |
| `requireReverification` | wallet-payments-service, admin-service |

### Added data and logic
- `pins` gains `pepper_version`. `action_codes` gains `button_token_hash` and `voided_at`. New: `command_guards` (phone_e164, step_up_until, coded_lock_until, wrong_codes, declines_streak, unknown_refs), `blocks` (id, subject_type, subject_id, kind, set_at, until, lifted_at, lifted_by, reason), `staff_approvals` (id, staff_id, action, ref_type, ref_id, amount_cents, expires_at, redeemed_at, redeem_key).
- Actions: one record per recipient phone with a code and a button token; void every open action for an order and step on `order.*` / `booking.*`, and for a staff member on removal (§17).
- Command state: `getCommandPolicy` and `recordCommandSignal`, with the step-up and coded-lock thresholds in config (§17).
- Blocks: the table in §18 is the whole state machine. `freeze` from a `not_me` link or button; `liftBlock` verifies the staff session itself, needs a reason and the identity check result, and a second approval where §18 says so; the post-reset cap cannot be lifted. Emit `security.block_set` / `security.block_lifted`.
- Staff approvals: `approveStaffAction` and `redeemStaffApprovals` exactly as §20.
- Muse linking: OTP then PIN on the `muse_link` page; refuse while any block is active; the 24-hour cap for a newly linked client (§24).

### Added tests
Each row of the caller table (a method is not exposed on any other entrypoint); action codes and button tokens (right, wrong, reused, voided by an event, wrong phone); every row and column of the §17 command table; step-up and coded lock thresholds and expiry; every block in §18 (set, what it stops, how it ends, who may lift, second approval, the cap that cannot be lifted); a typed "not me" without the right alert code does nothing, and 3 wrong codes stop typed freezes for that alert; unfreeze needs the link, the OTP and the PIN; the step-up code (right, wrong, 3 tries, never returned to an SMS path); `verifyStepUp` only after an OTP on a `privacy` link, and expired after a short time; staff approvals (same person twice, wrong amount, wrong ref, expired, reused, not enough for the amount); pepper rotation re-hash; Muse linking refused under each block.

## Decisions of 2026-11-29 (docs/DECISIONS.md)
- **Link tokens (D-021):** only this service receives them. `resolveLink` gives api-gateway the user, the link id, the ref bound to the link, `otpRequired` and `otpVerifiedAt`; the gateway then calls other services with those verified values. `verifyOtp` with a link token marks that link as confirmed. A route marked `stepUp: "otp"` in packages/contracts (closing an account or a wallet, a privacy export) runs only after that.
- **OTP before a spend (AUTH.md §2):** the first spend after 90 days without activity, a secret exposure, a PIN reset or the end of a SIM-change block (D-059) needs an OTP on the approve link first: `resolveLink` says `otpRequired`, and `verifyPin` refuses with `OTP_REQUIRED` until it is done.
- **PIN reset after 90+ days without activity (AUTH.md §2):** a new block kind, `inactive_reset`, and a review item of the same kind: the wallet stays locked until support has checked identity. The setting names follow AUTH.md: `pinResetCooldownCents` and `pinResetCooldownHours`.
- **Alert codes (D-025):** `issueActionCode` takes the answers an alert invites (`actions`, for example accept and decline): one code answers either. `verifyActionCode` takes the command the person sent and checks it is one of those. For vendor commands the code stays hashed and single use: for READY on a delivery and PAUSE it is the only defence against a faked sender number.
- **Staff approvals (D-026, AUTH.md §4 and §7):** `approveStaffAction` is open to owner, finance and support and needs a fresh 2FA (within 10 minutes). `redeemStaffApprovals` is called only by the wallet, and also counts what each staff member approved alone in the last 24 hours: past `refundStaffDailyCapCents` one approval is not enough. The `delivery_over_cap` approval no longer exists (D-022).
- **Vendor sessions (D-023):** `verifyVendorSession` also returns the vendor's status (from vendor-service, never from the token), so api-gateway can refuse a vendor that is not approved on every route except the onboarding ones. Both session checks also return `twoFactorAt`, for routes that need a fresh 2FA.

## Decisions of 2026-11-30 (docs/DECISIONS.md)
- **Vendor step-up hour (D-034):** unusual plain-text activity from a vendor number (for example three declines in a row within 30 minutes) starts a step-up hour: every vendor action from that number needs a one-time step-up code. The code is secret: shown in the vendor portal (`listStepUpCodes`, logged in with 2FA) and given to notification-service (`getStepUpCode`) for the owner's push and email, never by SMS to the same number. One code covers any action in the hour; `verifyActionCode` accepts it. `codeMaxTries.vendorStepUp` (3) wrong tries → vendor actions from that number by SMS and RCS are blocked for the rest of the hour (WhatsApp, with the step-up code, and the portal keep working; D-047), and the owner is alerted (`security.block_set`). The step-up code is shown in the portal, so it is stored encrypted, not hashed, and never logged.
- **"That wasn't me" (D-035):** `freeze` takes a button token, the `not_me` link, or the sender's verified phone with the alert's code (no-lookalike characters, expires with the alert; the code is checked here, never by the model). The typed reply names no alert, so a wrong code counts against each alert open for that phone; `codeMaxTries.notMe` (3) wrong codes stop typed freezes for those alerts, and a new alert starts fresh. A freeze blocks wallet spending and voids every open PIN and payment link. `unfreeze` needs the `unfreeze` link confirmed with an OTP, then the PIN, and only for the owner's own "That wasn't me" freeze; it is refused (BLOCK_NOT_LIFTABLE) for any other freeze and while a PIN-reset cooldown or SIM-change block is active (D-047).
- **Codes (D-048):** generated reply, alert and step-up codes match `ActionCode` (at least one letter and one digit, never digits followed only by letters), so "YES", "THE" or "5PM" are never codes; only a well-formed code that fails counts as a wrong try. "Yes, it was me" never unlocks anything.
- **Payout setup (D-036):** the wallet no longer verifies vendor sessions; a session token reaches only this service, with no exception.
- **Closing a wallet (D-038):** an OTP verified on a `privacy` link records a short-lived step-up (userId, purpose `close_wallet`, verifiedAt); the wallet asks `verifyStepUp` before it closes.

## Decisions of 2026-11-30, ninth round (D-059)
- **SIM-change block:** 72 hours (`simChangeHoldHours`). It ends by itself after that if there are no other risk signals on the account; when it ends, the PIN-reset cooldown still follows (the $50 cap for 24 hours, as before D-059), and the first spend needs OTP + PIN (`otpRequired` on the approve link). Readings, not yet confirmed [CONFIRM]: the cooldown still follows the block; which signals count as other risk signals (read so far: any open risk signal or review item other than the SIM change's own); with other risk signals it stays until staff lift it; staff may still lift it earlier, with the identity check and a second staff member (docs/ALGORITHMS.md §18).
- **Freezes:** a "That wasn't me" freeze is lifted by the customer (`unfreeze`: link + OTP + PIN), with no staff; it is still refused while a PIN-reset cooldown or SIM-change block is active (D-047), and then staff lift it, two staff members as before D-059 [CONFIRM]. A fraud freeze set by staff is lifted with `liftBlock` by one staff member with a reason, or with a second approval when the account has open fraud or chargeback flags. Knowing about open chargebacks needs this service to receive `chargeback.*` (a contract change, to build).
- **Chargebacks:** the account's first chargeback pauses top-ups and ordering pending a support review; a chargeback confirmed as fraudulent closes the account (docs/ALGORITHMS.md §18, §21). §18 lists the pause with the blocks this service owns; its block kind is a contract change, to build.
- **Tests to add:** the SIM-change block ending at 72 hours with and without other risk signals, then the PIN-reset cooldown after the block ends (`PIN_RESET_HOLD` above $50 for 24 hours; wait for the owner's answer to the [CONFIRM] above before building it) and `OTP_REQUIRED` on the first spend; `unfreeze` without staff; a fraud freeze lifted by one staff member, and refused with one when the account has an open fraud or chargeback flag.
