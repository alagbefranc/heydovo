# notification-service

## Purpose
Messages outside the customer's chat thread: vendor alerts (new order, reminders, payouts, document expiry), emails (receipts, statements, vendor/admin account emails), web push for portals, and admin alerts.

## Owns (schema `notify`)
- `notification_log` (id, recipient_type, recipient_id, channel sms|email|push, template_key, status, provider_id, at)
- `preferences` (recipient, channel, kind, enabled), `push_subscriptions` (portal user, endpoint, keys)

## Channels
- RCS/SMS or WhatsApp to vendors via `message.send` (messaging-gateway, Telnyx). Vendor alerts carry Accept / Decline buttons on WhatsApp and RCS and, by text, ask naturally and name the ref ("New order D4821 … Can you take it, and when will it be ready?"); they never ask for a keyword (docs/CONVERSATION.md §5, D-039). A one-time reply code from `auth.issueActionCode` is added only where docs/ALGORITHMS.md §14 requires one, worded naturally ("just tell me and add 4F9").
- Email via **Cloudflare Email Service** from Workers [CONFIRM sending limits]. From addresses: receipts@, vendors@, security@, no-reply@heydovo.com. SPF, DKIM, DMARC in Cloudflare DNS. Supabase Auth emails routed through the same provider.
- Inbound mail (support@, privacy@, vendors@) is handled by Cloudflare Email Routing (configured in infra), not here.
- Web Push for vendor/admin portals (new order sound + push).

## Rules
- Templates in EN/FR from `packages/contracts/src/templates`, versioned.
- CASL: marketing only with express consent; every marketing message identifies Hey Dovo and has an unsubscribe. Marketing texts end with `marketing.footer_stop` ("Reply STOP to unsubscribe" / "Répondez ARRÊT pour vous désabonner"), the only keyword any message shows (D-039). Transactional messages are allowed without marketing consent and carry no STOP line.
- Never send PINs, wallet-spending codes or full card details by any channel.
- Vendor step-up codes (D-034): during a step-up hour, fetch the number's code with `auth.getStepUpCode` and send it to the vendor owner by web push and email only, never by SMS (or any message) to the number in step-up. The SMS to that number is `vendor.stepup_code_required`, which never contains the code. When 3 wrong tries block the number, alert the owner the same way.
- Bounces and complaints tracked; repeated bounces disable that address.

## Events
Consumes: order.confirmed (vendor alert), order.* reminders, booking.*, payout.sent/failed, payout_account.changed (email to the vendor owner, D-036), vendor.document_expiring/expired, vendor.approved, refund.issued (email receipt), dispute.*, pin.locked, pin.reset (email alert if an email is on file), security.block_set (step-up hour and blocked number alerts to the owner), delivery.absorbed_over_cap and delivery.over_cap_cancelled (ops alerts), handoff.requested (staff alert), consent.changed, messaging.opted_out.
Publishes: message.send.

## Tests
Template rendering (EN/FR, missing vars fail), consent gating, quiet hours, email headers (SPF/DKIM alignment in staging), push delivery, idempotency, vendor alerts (buttons on WhatsApp/RCS, natural wording by text with no keyword, a reply code only where §14 requires one), PIN-reset email alert, the step-up code never sent by SMS to the number in step-up, the STOP line only on marketing.
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).

## Added scope (designed 2026-11-27)
- Vendor alerts go to the recipients from `vendor.getAlertRecipients` (docs/ALGORITHMS.md §17; by default the owner and the location's managers, D-059), one action record each, with a reminder at half the accept time. New-order alerts ignore quiet hours while the location is open.
- Security emails carry a `not_me` link (docs/ALGORITHMS.md §18): PIN changed, Muse client linked, account frozen or unfrozen, payout account changed.
- Erasure consumer (docs/ALGORITHMS.md §22).
- Added tests: recipients per location, one action per recipient, the reminder, the PIN-reset email with its link, erasure.
