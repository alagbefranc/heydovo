# Plan: D-152 (our pay page with embedded card) and D-153 (short tracking link)

Owner decisions (2026-12-05):
- D-152: "Our page + embedded card". Dovo texts a short Hey Dovo `pay_link` secure link; our page shows the store, items, fees and total (the summary the customer said YES to), with Stripe's Payment Element embedded. Stripe handles card data (SAQ A). Payment methods: card, Apple Pay, Google Pay; Stripe Link OFF.
- Link payments become authorise-then-capture (manual capture), captured at fulfilment like PIN holds (D-089: we never hold customer money). Trades bookings whose slot ends more than 5 days after payment: charge at once as today (cancellation = refund).
- D-153: "Short redirect to Uber": reuse the `track` secure link; TrackFlow forwards to Uber's tracking page while in transit, only to listed hosts.
- Contract changes below: approved by the owner. Build all parts, one folder per session, merge each on green CI.

## Findings
1. secure-pages `PayFlow` (apps/secure-pages/src/components/flows-order.tsx) already shows order-booking's summary then calls `getCheckoutUrl` and redirects to Stripe. wallet `createPaymentLink` (services/wallet-payments-service/src/links.ts) returns the raw Checkout URL and agent-orchestrator (src/tools.ts ~1155) texts it. Nobody mints the `pay_link` secure link, though the contract allows the wallet to (`SECURE_LINK_PURPOSES_BY_CALLER`) and auth-security's `WalletApi.createSecureLink` exists. Staging diverges from D-074 item 1 / ALGORITHMS §8.
2. Link payments today capture at once (Checkout Session, src/stripe.ts); money sits as `user_hold:<id>`, release = refund (src/payments.ts ~436). D-152 moves links to manual capture.
3. Secure link tokens are 43 chars: the texted link ~73 chars on staging.
4. The tracking URL is texted raw: agent-orchestrator src/updates.ts:173 from `delivery.picked_up` or `getStatus.courierTrackingUrl`; delivery-service accepts any https URL (src/webhook.ts:122).
5. A `track` link purpose exists (7 days, multi-use, read-only, order-booking may mint), `TrackFlow` renders it.

## Sessions (merge in order)
| # | Folder | Work |
|---|---|---|
| 0+1 | docs + packages/contracts | Log D-152, D-153 in docs/DECISIONS.md; align AUTH §2 "Pay by link", ALGORITHMS §4/§6/§8, SECURITY (headers), THREAT_MODEL, ENV under D-052. Contract changes (§2). |
| 2 | services/wallet-payments-service (+ its migration in infra/db/migrations, pgTAP, RLS_POLICIES) | PaymentIntent link flow, mint the pay_link, new webhook events, flag PAY_LINK_MODE. |
| 3 | services/api-gateway | Route getPaymentSession and getTrackLink as needed; tests. |
| 4 | apps/secure-pages | Embedded PayFlow, CSP + Permissions-Policy, publishable key, e2e, design. |
| 5 | services/order-booking-service | D-153 getTrackLink; pass summaryHash to createPaymentLink; pass `slotEndsAt` (the booked slot's end) for bookings, the 5-day rule's input. |
| 6 | services/delivery-service | D-153 host allow-list on tracking URLs. |
| 7 | services/agent-orchestrator | D-153: text the track link on delivery.picked_up. |
| 8 | apps/secure-pages | D-153: TrackFlow forwards to Uber. |
| 9 | infra / Stripe dashboard | Payment method domain staging.heydovo.com in "heydovo sandbox", webhook event list, staging flag flip. |

## Contract changes (additive, draft v1; regenerate REVIEW.md and contract.lock.json; docs/CONTRACTS.md; test/docs-coverage.test.ts)
wallet-payments-service:
- `createPaymentLink`: input gains optional `summaryHash: SummaryHash` (bound into the secure link); `sensitiveOutput: ["url"]`; note: URL is a Hey Dovo pay_link link.
- `createPaymentLink`: input gains optional `slotEndsAt: IsoUtc` (bookings only, the booked slot's end; refused on an order), so the wallet applies the 5-day rule: slot ending more than 5 days after payment, charge at once; otherwise authorise and capture at fulfilment (owner, 2026-12-05).
- New `getPaymentSession`: kind read, callers [], `web: viaLink(["pay_link"], { supplied: ["userId","refType","refId"] })`, strict rate limit, Turnstile on; input {userId, refType, refId}; output { clientSecret: string(max 200, /^pi_.+_secret_.+$/), amountCents: PositiveCents, expiresAt: IsoUtc }, sensitiveOutput ["clientSecret"]; errors NOT_FOUND, FORBIDDEN, CONFLICT (already paid), LINK_EXPIRED; added to SecurePagesApi.
- `getCheckoutUrl` stays, deprecated with a date, for in-flight links.
order-booking-service (D-153):
- New `getTrackLink` on AgentApi: kind write, callers ["agent-orchestrator"]; input {refId: Uuid, userId: Uuid, idempotencyKey}; output {url: HttpsUrl, expiresAt: IsoUtc}, sensitiveOutput ["url"]; errors NOT_FOUND, UNAVAILABLE.
common (D-153):
- `COURIER_TRACKING_HOSTS` (exact hosts) and `isCourierTrackingUrl(url)`; shared by delivery-service and secure-pages. Start with `www.ubereats.com` (superseded: removed 2026-12-07, Hey Dovo uses Uber Direct, not Uber Eats; only `direct-order.uber.com` is listed, D-153 amendment); confirm real hosts from staging delivery.deliveries.tracking_url (the staging test app gave `direct-order.uber.com`).
No change: link purposes (pay_link, track reused), events, resolveLink. Templates: delivery.picked_up unchanged (trackUrl carries our link); confirm.pay_link optional wording "Review your order and pay $X here: …" / "Vérifiez votre commande et payez X $ ici : …".

## Stripe design: PaymentIntent, capture_method manual (not Checkout custom mode)
- createPaymentLink creates an unconfirmed PI on the platform: amount, cad, capture_method manual, payment_method_types ["card"] (Apple/Google Pay ride on card), transfer_group refId, metadata as today + purpose order_link; no customer, no setup_future_usage. Browser confirms with the Payment Element.
- Reasons: wallet already speaks PIs (capturePaymentIntent, cancelPaymentIntent, getPaymentIntent); link hold = PIN hold (capture final at fulfilment, void on cancel, no refund, no money in our balance). Custom-mode Checkout API unstable across versions (basil → clover → dahlia rename); adapter pinned to 2025-09-30.clover.
- Exception (owner): booking whose slot ends > 5 days after payment → capture immediately (as today), cancellation = refund.
- Webhook: add `payment_intent.amount_capturable_updated` (only metadata.purpose === order_link; find link row by PI id; re-read PI from Stripe and check requires_capture, amount, cad, hold id; then existing fate → linkPaid). send_back → cancelPaymentIntent (void). `payment_intent.canceled` → link expired. `payment_intent.payment_failed` → count; cancel after N failures (card testing). Keep checkout.session.* handlers for in-flight links.
- Ledger/holds: new hold kind (e.g. `link_auth`) following the card branches (capture at Stripe, source stripe_clearing at charge, release = cancel, no link_paid posting). Old `link` kind keeps refund path until drained. Migration: wallet.links.session_id nullable, add payment_intent_id, url stores our link, widen kind check; RLS_POLICIES + pgTAP.
- Idempotency: PI create `wallet:link-pi:<holdId>`; createSecureLink `paylink:<holdId>`; capture/cancel keys as for cards.
- Expiry: link row and secure link 30 min (D-087 item 4). getPaymentSession refuses after expiry; replaced amount cancels the old PI first; an authorisation after expiry is voided by the webhook; wallet cron sweep cancels open link PIs past expiry. Client secret read from Stripe on every getPaymentSession call; never stored or logged.
- Auth window 7 days (CIT); store capture_before on the hold.
- 3DS: stripe.confirmPayment({ redirect: "if_required", return_url: <origin>/l/paid }); page then polls getStatus; the webhook, never the browser, confirms the order.
- Apple/Google Pay: register staging.heydovo.com as payment method domain in "heydovo sandbox"; check whether /.well-known/apple-developer-merchantid-domain-association must be served (secure-pages Worker 404s outside /l/). Manual capture is supported for Apple Pay.

## secure-pages
- PayFlow: resolveLink → getStatus → approvableAmount gate (AWAITING_PAYMENT, total == link amount) → show store, lines, fees, total (OrderSummary) → "Pay $X" → getPaymentSession → load https://js.stripe.com/clover/stripe.js only now, only this flow (typed wrapper like src/lib/turnstile.ts, no new dependency) → mount Payment Element under the summary → confirmPayment → "confirming" state, poll getStatus until CONFIRMED/BOOKED → Done. Decline: Stripe's localised message inline. CONFLICT: already paid. LINK_EXPIRED: ask Dovo for a new link.
- Step-up unchanged: no PIN, Turnstile on every call, OTP only when resolveLink says otpRequired; strict rate limit.
- NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY per build (docs/ENV.md row); test that pk_live_ appears only in production builds.
- Headers: frame-src + https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com; connect-src + https://api.stripe.com; script-src + https://js.stripe.com https://*.js.stripe.com; Permissions-Policy payment allows self + Stripe origins (today payment=() blocks wallets); style-src 'self' stays; verify no CSP violations in e2e. Rewrite the "Stripe is not listed" comment.
- Design (direction C, Astryx): keep Screen with the wallet sketch, OrderSummary list, sticky ActionBar; Payment Element flat under the total (no card in card); Appearance API theme flat with variables from packages/ui tokens; locale from page language; wallets applePay/googlePay auto; Link off. Refero first; screenshot critique at phone size.

## Security and tests
- THREAT_MODEL deltas: Stripe.js on the token-bearing origin only in the pay flow; client secret only to the link holder after Turnstile, never logged/stored/in URL (gateway no-store); card testing (verified users only, strict rate limit, Radar, cancel PI after N failures); new webhook events behind signature, dedupe and re-read; late authorisation voided; a freeze cancels open link PIs (wallet sweep).
- Tests (TDD, real Stripe test mode, D-126): contracts fixtures/security/lock; wallet integration (real PI created, confirmed server-side with pm_card_visa → requires_capture; signed amount_capturable_updated → one hold, one payment.succeeded; redelivery duplicate; partial capture; cancel = void; wrong amount/replaced/late → void; PIN-hold PI event ignored; old Checkout events still work; secret absent from DB and logs; URL is ours and resolves through the real auth-security Worker); gateway (getPaymentSession only with pay_link; OTP_REQUIRED; supplied fields refused); secure-pages (vitest headers/endpoint; Playwright e2e-real with 4242, 3DS card, declined card, EN/FR, axe; CSP violation fails; Stripe.js absent from PIN/setup/track pages); order-booking bindings (pay-by-link ends CONFIRMED with capture).
- Reviews: independent Fable review per diff; security pass (Mythos if available, else Fable saying so) on wallet and secure-pages sessions.
- In-flight: keep getCheckoutUrl, checkout.session.* handlers, /l/paid, /l/pay-cancelled; old link holds drain by refund; cleanup later.
- Flag: wallet var PAY_LINK_MODE=checkout|embedded (default checkout, staging embedded once the secure-pages step lands (checkout until then), validated at start-up). Page tries getPaymentSession first, falls back to getCheckoutUrl on NOT_FOUND.
- Rollout: register domain + add payment_intent.* events to both Stripe webhook endpoints → deploy contracts + wallet with flag off → gateway + pages → flip flag → owner's real test order (daytime), card and Apple Pay → hold uncaptured in Stripe, captured at hand-over.

## D-153 short tracking link
- order-booking `getTrackLink`: checks the order is the user's and a delivery, calls auth.createSecureLink({purpose: "track", userId, refType: "order", refId, idempotencyKey}).
- agent-orchestrator calls getTrackLink on delivery.picked_up, key `<orderId>:track:<eventId>`; on failure sends no link rather than the raw URL.
- Link https://<host>/l/<43-char token>, 7 days, multi-use, read-only; Uber URL not copied anywhere new.
- TrackFlow: resolveLink → getStatus → location.replace(courierTrackingUrl) only while in transit and isCourierTrackingUrl passes; otherwise our tracking page. Referrer-Policy no-referrer.
- Open-redirect protection twice: delivery-service drops unlisted hosts on arrival (webhook.ts, uber-direct.ts, poll.ts; logs host only); page checks again.
- Retention/erasure: auth-security's existing link retention and user.closed.

## Ranked risks
1. Money path change (authorise-then-capture): wrong branch could double-capture or leave a hold uncaptured. Real-Stripe tests; flag off by default.
2. Lapsed authorisations on far bookings: handled by the 5-day rule.
3. Payment after expiry: sweep + webhook void; page shows the order's real status.
4. Apple Pay on staging: domain registration, well-known file, Permissions-Policy unverified until a real device.
5. Third-party script on token origin, looser CSP: pay-flow-only loading, CSP-violation e2e.
6. Stripe webhook endpoints missing payment_intent.* events: orders never confirm. Rollout step 1.
7. Uber host list wrong: lands on our tracking page (safe).
8. Session coupling: contracts first; gateway before pages.
