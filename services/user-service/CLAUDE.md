# user-service

## Purpose
Customer accounts: identity by phone number, profile, addresses, consent, onboarding progress, preferences and privacy requests.

## Owns (schema `users`)
- `users` (id, phone_e164 UNIQUE, first_name, language en|fr, status pending|active|suspended|closed, verified_at, last_active_at, created_at)
- `addresses` (id, user_id, label, line1, line2, city, province, postal_code, country, geom geography(Point), provider_place_id, delivery_notes, is_default)
- `consents` (id, user_id, kind terms|privacy|marketing_casl, version, granted, method chat|web, source, at)
- `onboarding_progress` (user_id, step, data jsonb, reminder_sent_at, updated_at)
- `preferences` (user_id, fulfilment_default delivery|pickup, quiet_hours)
- `whatsapp_identities` (bsuid UNIQUE, user_id, linked_at) — WhatsApp users who hide their number; linked only after phone OTP
- `privacy_requests` (id, user_id, kind access|correct|delete|portability, status, due_at)

## Key logic
- `createPending` on first contact; `user.registered`.
- `addAddress`: geocode [CONFIRM provider], confirm with user via agent, check served area against admin-service launch regions (cached) → `NOT_SERVED` + waitlist.
- Becomes VERIFIED when it has: `auth.phone_verified` + terms & privacy consent recorded + `pin.set` → emit `user.verified`. Every customer creates an account and sets a PIN at onboarding, whether or not they use the wallet (D-079): the chat collects name, address and language; the setup link's page confirms a one-time code, takes the terms, privacy and marketing choice, and sets the PIN. The wallet stays optional (D-076): a customer can always pay by the one-time payment link.
- `closeAccount`: requires zero wallet balance or refund started (ask wallet), then anonymise PII, keep financial records per retention rules.
- `exportData` for access/portability (Law 25).
- `getByBsuid`; unknown BSUID → onboarding asks the user to verify a phone number on the setup page, then links the BSUID.

## Events
Publishes: user.registered, user.updated, user.verified, user.closed, consent.changed.
Consumes: auth.phone_verified, pin.set, messaging.opted_out/in, auth.reverify_required.

## Must never
- Store PINs or payment data. Share phone numbers with vendors.

## Tests
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).
Onboarding state transitions, verified-condition logic (no `user.verified` without `pin.set`, wallet or not, D-079), geocode + served-area (inside, outside, edge), consent versioning, close/anonymise, export completeness, RLS/role isolation.

## Added scope (designed 2026-11-27)
- Erasure coordinator (docs/ALGORITHMS.md §22): `user.closed` with `mode`, track `privacy.erasure_completed` from every service in the table, open an `erasure_overdue` review item after 7 days, respect legal holds, and answer the request within 30 days.
- Closing an account: `wallet.closeWallet` with the owner's `privacy` link token as proof; no open orders.
- While an account is Frozen (`security.block_set` / `security.block_lifted`), refuse address and profile changes.
- Tests: erasure tracked to completion and overdue, a legal hold, the frozen flag.

## Decisions of 2026-11-29 (docs/DECISIONS.md)
- **Closing an account and privacy exports (D-021, AUTH.md §2):** `closeAccount({userId, mode})` and `exportData` are reached from the privacy page only when its link was confirmed with an OTP; api-gateway passes the verified user, never a token. A staff closing carries staff approval ids. `closeAccount` then calls `wallet.closeWallet` for the same user.

## Decisions of 2026-12-02 (docs/DECISIONS.md, D-076, D-079)
- **The optional email as a reset factor:** the setup page still asks for an optional email (alerts and receipts), right after the PIN, with the passkey (account setup, not wallet setup, D-079). user-service keeps it with the profile and erases it on closing (D-094 item 1, superseding the earlier reading that notification-service keeps it); notification-service reads it to send email through Cloudflare, never through Telnyx, and auth-security keeps only its keyed hash. How the address arrives (D-095 item 1): the setup or factor page sends it to auth-security, which keeps only its keyed hash and calls this service's private `saveEmailAddress` (packages/contracts, draft) on the `AuthSecurityProfileApi` entrypoint only auth-security binds (infra/bindings/allow-list.json). It keeps the address as pending beside any confirmed one (D-096 item 7) and `confirmEmailAddress` swaps it in once its confirm link is used; until then the confirmed address keeps working. A retry with the same key changes nothing new, and the address is never logged. notification-service reads it through `getSecurityEmail` on its own `NotificationEmailApi` entrypoint (D-096 item 8); the address is never added to `UserProfile`. auth-security's `getById` goes through that entrypoint too. This service is now guarded in the allow-list: every other caller's binding needs its own entrypoint row (api-gateway's `SecurePagesApi` is listed). Once the person has confirmed it from that mailbox, it is also a second factor for a PIN reset: a code emailed there when no passkey was saved (auth-security, D-076). Given at setup and confirmed then, it counts at once; given at setup but confirmed only later is open [CONFIRM D-079; proposed: it counts at once if confirmed while the setup link is still valid, otherwise as a later addition with the 72 hours]; added or changed later, D-079's rules apply (the existing factor, or with neither a SIM-change lookup and a 72-hour wait the person can cancel; auth-security). "Confirmed" is recorded by auth-security (`authsec.email_factors`, D-094). A first email added later that is cancelled (its factor-cancel link or a freeze, D-079, D-097) is removed in auth-security, but its address may already have been swapped in here: a private method to drop it, so it stops being the security email, is this service's work at its step [CONFIRM owner; auth-security's 3b-2 review].
- **The wallet is optional:** paying by link always works; a locked wallet never stops it, and while Frozen, new orders by payment link still work (the freeze voids links already open). The chargeback pause is the exception: it blocks ordering (docs/ALGORITHMS.md §18, §21).
- **Open (for the owner) [CONFIRM, D-076]:** what support's identity check uses, since the name, saved address and recent orders are visible in the records Telnyx keeps. D-079 answered adding or changing the email or passkey and the PIN at onboarding (above). Open from D-079 [CONFIRM]: an email confirmed only after setup (above), and the setup link opened first by someone else (auth-security).
- Security email (D-099 items 1 and 5, D-100 items 2 and 3, draft contract): keep the previous confirmed address after a confirm until auth-security-service drops it, never on a clock (`getSecurityEmail` `which: "previous"`). `removeEmailAddress` on `AuthSecurityProfileApi` (idempotent by key): without `emailId` it drops every address (the email factor removed); with it, only the address saved under that email factor, and when that was the confirmed one the previous becomes confirmed again (a cancelled replacement). A dropped address stays readable 72 hours through `getSecurityEmail` `removed: true`, for the "removed" alert only, then is erased.
