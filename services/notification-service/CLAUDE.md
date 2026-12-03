# notification-service

## Purpose
Messages outside the customer's chat thread: vendor alerts (new order, reminders, payouts, document expiry), emails (receipts, statements, vendor/admin account emails, the PIN-reset code of D-076, the factor-change code and alert of D-079), web push for portals, and admin alerts.

## Owns (schema `notify`)
- `notification_log` (id, recipient_type, recipient_id, channel sms|email|push, template_key, status, provider_id, at)
- `preferences` (recipient, channel, kind, enabled), `push_subscriptions` (portal user, endpoint, keys)
- The customer's optional email address: kept by user-service with the profile (D-094 item 1, superseding the earlier reading that this service keeps it); this service reads it to send, and keeps none.

## Channels
- RCS/SMS or WhatsApp to vendors via `message.send` (messaging-gateway, Telnyx). Vendor alerts carry Accept / Decline buttons on WhatsApp and RCS and, by text, ask naturally and name the ref ("New order D4821 … Can you take it, and when will it be ready?"); they never ask for a keyword (docs/CONVERSATION.md §5, D-039). **Vendor alerts carry links, not codes (D-074):** where docs/ALGORITHMS.md §14 needs more than a plain reply (ready on a delivery order, pausing the store), the message carries a one-tap link from auth-security (opening it does nothing; the page has one button behind Turnstile, D-075); on WhatsApp and RCS a button whose tap reaches our code with its live token works in its place [Q6]. No message asks anyone to type a code.
- Email via **Cloudflare Email Service** from Workers, never through Telnyx [CONFIRM sending limits]. From addresses: receipts@, vendors@, security@, no-reply@heydovo.com. SPF, DKIM, DMARC in Cloudflare DNS. Supabase Auth emails routed through the same provider.
- Inbound mail (support@, privacy@, vendors@) is handled by Cloudflare Email Routing (configured in infra), not here.
- Web Push for vendor/admin portals (new order sound + push).

## Rules
- Templates in EN/FR from `packages/contracts/src/templates`, versioned.
- CASL: marketing only with express consent; every marketing message identifies Hey Dovo and has an unsubscribe. Marketing texts end with `marketing.footer_stop` ("Reply STOP to unsubscribe" / "Répondez ARRÊT pour vous désabonner"), the only keyword any message shows (D-039). Transactional messages are allowed without marketing consent and carry no STOP line.
- Never send PINs, wallet-spending codes or full card details by any channel.
- Vendor step-up hour (D-034, as changed by D-074): there is no step-up code any more. When a step-up hour starts (`security.block_set`), alert the vendor owner and staff by web push and email (docs/ALGORITHMS.md §14): for that hour, store actions from that number work only in the vendor portal. `auth.getStepUpCode` goes with the code (a contract change at step 6).
- The emailed PIN-reset code (D-076): a customer without a passkey resets their PIN with a code emailed to their confirmed email. This service sends that code, and the message that lets the person confirm the email from that mailbox, through Cloudflare Email Service only, never through Telnyx or `message.send`. The optional email given at setup is kept and erased here (Owns, above); it counts as a reset factor only once confirmed. The code reaches this service only through `sendSecurityCode` (packages/contracts, draft; D-094 item 4) on its own entrypoint `AuthSecurityEmailApi`, which only auth-security binds (infra/bindings/allow-list.json): read the address through user-service's private `getSecurityEmail` on the `NotificationEmailApi` entrypoint only this service binds (D-096 item 8; never `getById`, whose profile has no address), compute its keyed hash (HMAC-SHA256 with the key of the `addressKeyVersion` sent, `EMAIL_HASH_KEY_V<n>`, D-095 item 2, over the address trimmed, NFC and lowercased; the keys are shared only with auth-security; an unknown version is FORBIDDEN) and send only when it equals `addressHash` (FORBIDDEN otherwise, NOT_FOUND with no address), straight to Email Service, never through the outbox, an event or a queue retry; keep nothing of the code and never log it; a retry with the same key sends nothing new. "Confirmed" is recorded by auth-security (`authsec.email_factors`). The confirm link comes through `sendEmailConfirm` (D-096 item 1; same entrypoint, auth-security only): read the pending address (`getSecurityEmail`, `which: "pending"`, the `pendingId` sent), send only when its keyed hash equals `addressHash`, never keep or log the link.
- Adding, changing or removing the email or passkey (D-079): when the change is confirmed with the current confirmed email rather than a passkey tap, this service emails the code to that address; after any change, it emails the old address "Your security settings changed. Not you? Tap here." (the person is also texted; the link freezes the account and undoes the change). A new email counts only once confirmed from that mailbox. These emails go by Cloudflare Email Service only, never through Telnyx or `message.send`.
- Bounces and complaints tracked; repeated bounces disable that address.

### For the step that builds `sendSecurityCode` (from auth-security's step 6 part 2 review)
- Read user-service's confirmed and previous address and send to the one whose hash equals `addressHash` (during a change the old address still counts, D-100 item 1). Compare each computed hash with `addressHash` in constant time (`crypto.subtle.timingSafeEqual` over equal-length bytes), and answer FORBIDDEN when neither matches, NOT_FOUND with no address; never say which part differed.
- No retry and no outbox: one direct call to Email Service per request; a repeat with the same `idempotencyKey` sends nothing new. auth-security treats any failure as "not sent" and leaves the code live (never delivered).
- Never log, return, store or put in an event the code, `addressHash` or the address (both are `sensitive` in the contract).
- Do not re-implement the address normalisation (trim, NFC, lowercase) and keyed hash: auth-security's `services/auth-security-service/src/email-hash.ts` (`normaliseEmail`, `emailAddressHash`) is the one definition. Before this service uses it, move it to `packages/sdk` (a small pure module beside `guards`, Web Crypto only) and import it from both services, so the two hashes can never drift; until then, a shared test vector in both test suites.

## Events
Consumes: order.confirmed (vendor alert), order.* reminders, booking.*, payout.sent/failed, payout_account.changed (email to the vendor owner, D-036), vendor.document_expiring/expired, vendor.approved, refund.issued (email receipt), dispute.*, pin.locked, pin.reset (email alert if an email is on file), security.block_set (step-up hour alerts to the owner), security.factor_added (D-096 item 3: text "Your security settings changed. Not you? Tap here." with a `factor_cancel` link from `createSecureLink`, 72 hours; draft), delivery.absorbed_over_cap and delivery.over_cap_cancelled (ops alerts), handoff.requested (staff alert), consent.changed, messaging.opted_out.
Publishes: message.send.

## Tests
Template rendering (EN/FR, missing vars fail), consent gating, quiet hours, email headers (SPF/DKIM alignment in staging), push delivery, idempotency, vendor alerts (buttons on WhatsApp/RCS, natural wording by text with no keyword, a one-tap link where §14 needs one and never a code), PIN-reset email alert, the step-up alert to the owner by push and email, the emailed reset code sent only by email and never through `message.send`, the code for a factor change and the "Your security settings changed" email to the old address sent only by email (D-079), the STOP line only on marketing.
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).

## Added scope (designed 2026-11-27)
- Vendor alerts go to the recipients from `vendor.getAlertRecipients` (docs/ALGORITHMS.md §17; by default the owner and the location's managers, D-059), one action record each, with a reminder at half the accept time. New-order alerts ignore quiet hours while the location is open.
- Security emails carry a `not_me` link (docs/ALGORITHMS.md §18): PIN changed, Muse client linked, account frozen or unfrozen, payout account changed, the email or passkey added, changed or removed (to the old address, D-079).
- Erasure consumer (docs/ALGORITHMS.md §22).
- Added tests: recipients per location, one action per recipient, the reminder, the PIN-reset email with its link, erasure.
- `security.factor_changed` (D-099 item 1, D-100 items 1 and 3): email the address whose keyed hash and key version the event carries, read from user-service (`getSecurityEmail` `confirmed` or `previous`, and with `removed: true` for a "removed" alert, the one whose hash matches); no match, no email (the text still goes). `addressHash` is `sensitive` in the event: never logged or stored.
