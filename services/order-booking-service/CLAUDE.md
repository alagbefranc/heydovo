# order-booking-service

## Purpose
Owns every order (delivery or pickup) and every trade booking from draft to completion. Orchestrates payment (wallet-payments) and delivery (delivery-service) with Cloudflare Workflows. Read docs/ALGORITHMS.md §3–5, 12 first.

## Owns (schema `orders`)
- `orders` (id, ref UNIQUE e.g. D4821, user_id, vendor_id, location_id, fulfilment delivery|pickup, status, subtotal_cents, tax_cents, tax_breakdown, delivery_fee_cents, service_fee_cents, total_cents, commission_bps, summary_hash, summary_shown_at, payment_plan jsonb {walletCents, linkCents}, delivery_address snapshot, delivery_quote_id, delivery_booked_fee_cents, pickup_code_hash, ready_by, accept_deadline, idempotency_key UNIQUE, correlation_id, timestamps)
- `order_items` (id, order_id, product_id, name_snapshot, qty, unit_price_cents, status ok|substituted|refunded, substitute_of)
- `bookings` (id, ref UNIQUE e.g. B4821, user_id, vendor_id, service_id, quote_id, slot_start, slot_end, emergency, address snapshot, status, callout_fee_cents, final_amount_cents, final_summary_hash, photos, notes)
- `status_events` (ref_type, ref_id, from, to, actor, reason, at)
- `idempotency_keys` (key, request_hash, response, expires_at)

## Key logic
- One transition module per state machine; reject anything else (`INVALID_TRANSITION`).
- Drafts: re-check live prices/stock (catalogue) and delivery quote; compute fees (§3); compute summaryHash (§4).
- `requestConfirmation`: verify hash + freshness → decide payment plan → ask auth-security for a PIN link (wallet part) and/or wallet for a payment link (remaining) → AWAITING_PAYMENT. After a PIN reset the wallet part is limited: ask `auth.getSpendAllowance(userId)` when building the draft and plan anything above it as a payment link, so the summary already shows the split (docs/ALGORITHMS.md §7).
- On `pin.verified` (bound ref, amount, hash must match) → `wallet.hold` with the `approvalId` from the event (wallet redeems it with auth-security; the event alone moves nothing) → on success, plus `payment.succeeded` for any link part → CONFIRMED → start `OrderWorkflow`.
- `OrderWorkflow`: notify vendor → wait accept (timeout → auto-cancel + release) → wait ready → book delivery or issue pickup code → wait delivered/collected → `wallet.capture` with splits → COMPLETED. At launch the courier is booked at `order.ready` (D-060; docs/ALGORITHMS.md §11, §14, §19). Ready on a delivery order, which books it, comes by text only through the one-tap link our code texts to the staff phone (or a WhatsApp or RCS button tap with its live token), in place of the READY reply code (D-074). Booking at vendor acceptance (D-059) is a post-launch change that needs first a way for the over-cap choices to work at acceptance and the same protection on an accept: D-060 named a reply code on an SMS accept, which D-074 replaced with links, so what protects an accept then is [CONFIRM]. Splits carry the tax lines, the delivery fee shown and the booked courier fee returned by `delivery.book`; any difference between the two becomes the delivery subsidy line, and the user always pays exactly the fee shown (docs/ALGORITHMS.md §3, §6).
- `BookingWorkflow`: hold call-out fee → slot booked → status updates → final quote (new summary + YES + PIN if more) → capture → COMPLETED.
- Cancellations and refunds per §12: call `wallet.release` / `wallet.refund` by RPC. `order.cancelled` carries `refundCents` for information only; wallet never moves money from an event.
- Vendor actions (portal or text via agent): accept, decline, substitution, ready, pickup code check, booking status, final quote. Substitutions work by text through vendor mode (D-059).

## Events
Publishes: order.* and booking.* (see docs/CONTRACTS.md).
Consumes: pin.verified, payment.succeeded, payment.failed, delivery.*, quote.accepted, dispute.resolved, messaging.opted_out (D-112: any opt-out during an open over-cap choice cancels that order, full refund, the vendor paid for prepared items, D-060; idempotent on the event id).

## Must never
- Move money itself, confirm without a matching PIN/payment event, or charge more than the shown summary.

## Tests
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).
Every allowed and forbidden transition, Workflow timeouts and retries, price change between summary and confirm, duplicate/out-of-order events, split payment, pickup code, substitution, every cancellation point with correct refund amount, booking final-quote path.

## Added scope (designed 2026-11-27)
- One state, several doors (docs/ALGORITHMS.md §17): every vendor action takes the verified `actor` (docs/AUTH.md §6: staff id, vendor, role, locations, door); `status_events` gains `via` and `staff_id`; first action wins, and the loser gets `INVALID_TRANSITION` with the current state, who acted, how and when, so the caller can answer a late reply.
- Pickup codes (D-048): 6 characters from the pickup-code alphabet with at least one letter and one digit (packages/contracts `PickupCode`), so a word like "THANKS" is never a pickup code.
- Vendor portal reads `listVendorOrders` / `listVendorBookings` also serve a paused or closed vendor, read only, so it still sees its in-flight orders (D-047); every vendor write needs an approved vendor.
- Delivery quotes (docs/ALGORITHMS.md §19, as changed by D-022 below): re-quote at confirmation and at booking, and the absorb cap.
- The pickup code leaves this service once, in `order.ready` for pickup orders; only its hash is stored.
- A dispute-outcome refund passes the staff approval ids from `dispute.resolved` to the wallet (docs/ALGORITHMS.md §20).
- Erasure consumer: names and address snapshots after the dispute and chargeback windows (docs/ALGORITHMS.md §22).
- Added tests: two staff acting at once through different doors, a reply after timeout, the over-cap paths (re-quote succeeds, customer pays the extra, switches to pickup, cancels, does not reply), the split payment after a PIN reset, the pickup code absent from every stored field and every event except `order.ready`.

## Decisions of 2026-11-29 (docs/DECISIONS.md)
- **Courier over the cap at booking (D-022, replaces the staff decision):** re-quote every provider once (`overCapRequoteWaitMinutes`, 3). Still above the cap: the platform absorbs up to the cap and the customer is asked only about the part above it (D-037). If that part is under `deliveryAskMinCents` ($1), absorb it without asking (`delivery.absorbed_over_cap`, cause `below_ask_minimum`). Otherwise publish `delivery.over_cap` with that part and its summary hash; agent-orchestrator texts the customer a link to the over-cap page, where the three choices are made (D-074; the amounts and hash on that page come from this service, and the page's routes here are a contract change [CONFIRM], docs/CONTRACTS.md "Changes for D-074 to D-078"). Pay the extra → `requestExtraConfirmation` → PIN link or payment link (a hold or link with `part: "delivery_extra"`). Pickup or cancel → `chooseOverCapOption`: pickup moves READY → READY_FOR_PICKUP with a pickup code and refunds the delivery fee and its tax (`over_cap_pickup`); cancel refunds everything (`over_cap_cancel`) and pays the vendor for the prepared items (`wallet.compensateVendor`). No reply within `overCapReplyMinutes` (10), or an agreed extra not paid in time: if the whole rise is at most `deliveryAbsorbMaxCents` ($15), book anyway, absorb, and publish `delivery.absorbed_over_cap` (ops is alerted every time). Above $15: do not book; cancel with a full refund (`over_cap_cancel`), pay the vendor (`wallet.compensateVendor`: items subtotal minus the normal commission, tax [CONFIRM with the accountant]) and publish `delivery.over_cap_cancelled` (ops is alerted and may book by hand). The customer is never charged more without consent. Staff are not in the loop by default.
- **Vendor portal (D-028):** `listVendorOrders` and `listVendorBookings` on the `VendorPortalApi` entrypoint, the vendor and its locations from the actor (staff see only their locations), at most 50 per page, filters for status and date. Rows carry the customer's first name only, never a phone number.
