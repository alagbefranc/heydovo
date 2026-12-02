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
- Becomes VERIFIED when it has: `auth.phone_verified` + terms & privacy consent recorded + `pin.set` → emit `user.verified`. The wallet is optional (D-076): a customer can always pay by the one-time payment link, so whether VERIFIED should still need `pin.set`, or a PIN be set only by people who choose a wallet, is open [CONFIRM, D-076 "The PIN at onboarding"]; until the owner answers, the condition stays as written.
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
Onboarding state transitions, verified-condition logic, geocode + served-area (inside, outside, edge), consent versioning, close/anonymise, export completeness, RLS/role isolation.

## Added scope (designed 2026-11-27)
- Erasure coordinator (docs/ALGORITHMS.md §22): `user.closed` with `mode`, track `privacy.erasure_completed` from every service in the table, open an `erasure_overdue` review item after 7 days, respect legal holds, and answer the request within 30 days.
- Closing an account: `wallet.closeWallet` with the owner's `privacy` link token as proof; no open orders.
- While an account is Frozen (`security.block_set` / `security.block_lifted`), refuse address and profile changes.
- Tests: erasure tracked to completion and overdue, a legal hold, the frozen flag.

## Decisions of 2026-11-29 (docs/DECISIONS.md)
- **Closing an account and privacy exports (D-021, AUTH.md §2):** `closeAccount({userId, mode})` and `exportData` are reached from the privacy page only when its link was confirmed with an OTP; api-gateway passes the verified user, never a token. A staff closing carries staff approval ids. `closeAccount` then calls `wallet.closeWallet` for the same user.

## Decisions of 2026-12-02 (docs/DECISIONS.md, D-076)
- **The optional email as a reset factor:** the setup page still asks for an optional email (alerts and receipts). notification-service keeps it and erases it on `user.closed` (docs/ALGORITHMS.md §22), and sends email through Cloudflare, never through Telnyx; it is not in user-service's tables. Once the person has confirmed it from that mailbox, it is also a second factor for a PIN reset: a code emailed there when no passkey was saved (auth-security, D-076). Where "confirmed" is recorded and how auth-security reads it are set with the contract change at step 6 [CONFIRM].
- **The wallet is optional:** paying by link always works; a locked wallet never stops it, and while Frozen, new orders by payment link still work (the freeze voids links already open). The chargeback pause is the exception: it blocks ordering (docs/ALGORITHMS.md §18, §21).
- **Open (for the owner) [CONFIRM, D-076]:** adding or changing the email or the passkey (today a secure link and a one-time code, both texts that pass through Telnyx; proposed: the existing factor, or a 72-hour wait with an alert when there is none); what support's identity check uses, since the name, saved address and recent orders are visible in the records Telnyx keeps; the PIN at onboarding (above), and then how a customer without a PIN unfreezes and links Muse.
