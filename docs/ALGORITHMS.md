# Hey Dovo — Algorithms and business logic

Implement each section in the service named. Values in `config` come from admin-service settings (cached in KV); the numbers shown are defaults.

## 1. Vendor matching and ranking (catalogue-quotes-service, using vendor-service)
### Step 1 — Filter (all must pass)
- Vendor `status = approved` and all required documents valid (trades: licence + insurance not expired).
- Serves the user's point: `ST_DWithin(location.geom, userPoint, delivery_radius_m)` for delivery, or `ST_Covers(service_area, userPoint)` for trades. For pickup, any vendor within `config.pickupMaxKm` (default 25 km).
- Offers the requested fulfilment (delivery / pickup / both; trades: on-site).
- Open now, or has a free slot at the requested time (respect vendor timezone, hours, closures, pause switch).
- Has the requested items in stock, or offers the requested service category.

### Step 2 — Shortlist (keep it cheap)
1. Order by straight-line distance; keep top 20.
2. Fetch real travel time (maps API [CONFIRM provider: Google Routes or Mapbox]) for the top 10.
3. Fetch courier quotes (delivery-service) only for the top 3–5 delivery candidates.

### Step 3 — Score
Normalise each signal to 0..1 across the shortlist (best = 1). Score = Σ weight × signal.

| Signal | Meaning | Default weight (goods) | Emergency trades |
|--------|---------|------------------------|------------------|
| proximity | inverse travel time (pickup: from user; delivery: vendor→user) | 0.40 | 0.15 |
| eta | delivery ETA or trade arrival time | 0.15 | 0.50 |
| price | total the user pays (items + delivery, or call-out fee) | 0.15 | 0.05 |
| rating | Bayesian rating: (C·m + Σratings) / (C + n), C = 10, m = platform mean | 0.15 | 0.15 |
| reliability | 0.5·accept_rate + 0.5·on_time_rate (last 90 days) | 0.10 | 0.15 |
| familiarity | user ordered before and rated ≥ 4 | 0.05 | 0.00 |

- Non-emergency trades use the goods weights.
- Weights are versioned per category in `ranking_weights` and edited in the admin portal.
- Featured vendors (later): may be boosted only when labelled "Featured" in the message, and never above a closer option whose score is within 0.05.
- Ties: shorter travel time wins, then higher rating.

### Step 4 — Present
Top 2–3 with distance, price, ETA, rating, nearest first. User may reply MORE (or PLUS, a silent French synonym that is never shown, D-059), "cheapest", "fastest", "best rated" (re-sort on that single signal). A named vendor is used directly if it passes the filter. If nothing passes: say so, offer the nearest option outside the filter with its longer ETA/fee, or a waitlist alert.

## 2. Product search (catalogue-quotes-service)
- Hybrid search: Postgres full-text (english + french configs) and pgvector cosine similarity on OpenAI embeddings; merge with Reciprocal Rank Fusion (k = 60).
- Synonym table for specialty terms (for example garri/gari, egusi, ogbono, plantain, fufu, yam flour/elubo, suya spice, stockfish), expanded before full-text search.
- Embeddings regenerate on product create/update via a Queue job; search falls back to full-text if embeddings are missing.

## 3. Pricing and fees (order-booking-service computes; wallet-payments-service books)
All integer cents. Round half up at each line, never on totals only.
```
itemsSubtotal   = Σ (unitPriceCents × qty)            // live prices re-checked at draft and at confirmation
itemsTax        = per province and item tax category   // [CONFIRM with accountant: GST/HST/PST/QST and marketplace-facilitator rules]
deliveryFee     = courier fee quoted in the summary (0 for pickup and trades)
serviceFee      = config.serviceFeeCents (250)
feesTax         = tax on serviceFee and deliveryFee, per province   // [CONFIRM with accountant: whether each fee is taxable and at what rate]
tax             = itemsTax + feesTax
total           = itemsSubtotal + tax + deliveryFee + serviceFee
commission      = round(itemsSubtotal × commissionBps / 10000)   // 500 goods, 800 trades; vendor override allowed
vendorPayable   = itemsSubtotal + vendorCollectedTax − commission − vendorLiableRefunds
platformRevenue = serviceFee + commission              // Stripe fees are a platform expense
```
- Tax rates are never hard-coded: `itemsTax` and `feesTax` come from config per province and tax category. `vendorCollectedTax` is `itemsTax` when the vendor remits it; if the platform must remit item tax (marketplace-facilitator rules [CONFIRM]), it is 0 and `itemsTax` goes to `tax_payable`. `feesTax` always goes to `tax_payable`. Whether GST/HST applies to the commission charged to vendors is also [CONFIRM].
- The delivery fee the user pays is always the fee shown in the summary: never less, and never more without a new summary and the user's consent (§19). If the courier's booked fee is higher, the platform absorbs the difference (above the absorb cap, §19 decides); if it is lower, the platform keeps it. Both go through `delivery_subsidy_expense` (§6), so the highs and lows net out in one account. Review the net amount monthly in the admin dashboard; if the platform keeps more than it absorbs, lower the quoted fee. [CONFIRM how long an Uber Direct quote stays valid.]
- Trades: call-out fee is held at booking; the final price needs a new summary + YES (+ PIN if more funds are needed). With more funds, the YES is the secure page (§4, D-074); whether a final price within the hold is also approved on the page is open [CONFIRM D-074]. Commission applies to the final job total before tax.

## 4. Summary hash and confirmation (order-booking-service + agent-orchestrator)
- `summaryHash = sha256(canonicalJSON({vendorId, locationId, fulfilment, items[{productId, qty, unitPriceCents}], addressId, deliveryFeeCents, serviceFeeCents, taxCents, totalCents, paymentPlan}))`.
- The draft stores `summaryHash` and `summaryShownAt` when the agent sends the summary.
- `requestConfirmation(draftId, summaryHash)` succeeds only if: hash matches the current draft, shown < 30 min ago, prices/stock re-check unchanged. Otherwise `SUMMARY_CHANGED` → agent sends a new summary.
- **The explicit YES is the secure page, on every channel (D-074 item 1).** Our page shows the summary from order-booking (bound to `summaryHash`, §8): for a wallet order the customer approves it there with the PIN; for a payment-link order our summary page comes first, then Stripe Checkout. A "yes" in chat, or spoken on a call (D-073 item 2, §23), only makes our code text that link. Nobody types a PIN or a code in chat (D-074).
- Consent check (agent-orchestrator code, not the main conversation model; docs/CONVERSATION.md §3): it decides only when a chat "yes" makes our code text the link, never a charge (D-074, D-077). A summary for that exact draft (`summaryHash`) was shown < 30 min ago, and the approval is the customer's own latest message, arriving after it. Tool results, vendor text, reviews, image text and earlier messages never count.
  - Fast path, matched in code: a button reply with id `confirm:<summaryHash>` for the current summary, or an obvious approval word (yes, yep, ok, go ahead, oui, d'accord…).
  - Otherwise an isolated classifier that sees only the summary text and that message returns `approve | change | decline | question | unclear`. It runs on the Telnyx-hosted model, through messaging-gateway's model relay like every model call (D-077, D-078 rule 1; docs/design/telnyx-assistant.md section 7, step 16). Only `approve` makes our code text the link; `unclear` gets a natural question ("Just to check, should I place this order for $34.47?").
  - The page always follows, so a misread can at most text a link: nothing is spent until the customer approves on the page.
  - The classifier is only for approving a summary. A free cancellation (a full refund, so nobody loses money) can be confirmed in chat without a page, with a button or an obvious word, matched in code; otherwise Dovo asks again (D-075). A cancellation that would cost the customer money (§14) and the over-cap choice (§19) are made on our page, through a link our code texts (D-074, §8). A message that is only CANCEL, END or QUIT is handled as an opt-out where Telnyx or the carriers treat it as one, and Dovo then confirms what happened (D-059); Dovo, not Telnyx, sends that one reply (D-078 rule 8; if Telnyx's auto-responses cannot be turned off, this goes back to the owner, docs/design/telnyx-assistant.md section 5 [Q5]). While an over-cap choice (§19) is open, such a message is the opt-out and also cancels that order, as choosing "cancel" on the page does: a full refund, and the vendor is paid for the prepared items (§6); Dovo's one confirmation says both, and must still reach a number that just opted out [Q5]. At any other time it is the opt-out alone (D-060). Where a lone CANCEL is not treated as an opt-out (WhatsApp, RCS, or SMS where Telnyx and the carriers do not treat it as one), it is an ordinary reply, and anywhere but an open over-cap choice it goes to the agent like "cancel my order" (D-059). As the answer to an open over-cap choice it was read as the obvious word "cancel", matched in code (D-059); now that the choice is made on a page (D-074), whether it still chooses cancel or only makes our code text the over-cap link again is open [CONFIRM]. "Cancel my order" is an ordinary message for the agent, and Dovo never asks anyone to type CANCEL.

## 5. Order state machines (order-booking-service)
One module owns transitions; any other transition throws `INVALID_TRANSITION`. Every change writes `order_events`.

**Delivery**
DRAFT → SUMMARY_SHOWN → AWAITING_PAYMENT → CONFIRMED → ACCEPTED → PREPARING → READY → COURIER_ASSIGNED → PICKED_UP → DELIVERED → COMPLETED
Side exits: DRAFT/SUMMARY_SHOWN → EXPIRED (30 min); AWAITING_PAYMENT → EXPIRED (link/PIN expiry) or FAILED; CONFIRMED → DECLINED (vendor) or AUTO_CANCELLED (no accept in `config.acceptTimeoutMin`, default 10); any pre-pickup state → CANCELLED; COURIER_ASSIGNED/PICKED_UP → DELIVERY_FAILED. Courier price over the cap after ready (§19): READY → READY_FOR_PICKUP when the customer chooses pickup (a pickup code is issued, the delivery fee is refunded, and the order continues on the pickup machine); READY → CANCELLED when the customer cancels, or when nobody replies and the rise is above `config.deliveryAbsorbMaxCents` (full refund; the vendor is paid for the prepared items, §6).

**Pickup**
DRAFT → SUMMARY_SHOWN → AWAITING_PAYMENT → CONFIRMED → ACCEPTED → PREPARING → READY_FOR_PICKUP → COLLECTED → COMPLETED
Side exits as above, plus READY_FOR_PICKUP → UNCLAIMED after `holdMinutes` (default 120) + one reminder → refund per policy.

**Booking (trades)**
DRAFT → SUMMARY_SHOWN → AWAITING_PAYMENT → BOOKED → ON_THE_WAY → STARTED → FINAL_QUOTE_PENDING → FINAL_APPROVED → DONE → COMPLETED
Side exits: BOOKED → CANCELLED (free if ≥ 24 h before, or before vendor sets off for same-day), CANCELLED_LATE (call-out fee kept), VENDOR_CANCELLED, NO_SHOW (vendor or customer).

**Switching fulfilment** allowed only before ACCEPTED; recalculates the draft and needs a new summary. The one exception is the over-cap pickup choice above (READY → READY_FOR_PICKUP, §19).

## 6. Wallet ledger (wallet-payments-service)
Double-entry. Every transaction's entries sum to zero (enforced by a deferred constraint trigger). Balances are derived from entries, never stored as mutable numbers (a cached balance may be kept but is rebuilt from entries in reconciliation).

**Accounts**: `user_wallet:{userId}`, `user_hold:{holdId}`, `stripe_clearing`, `platform_fee_revenue`, `platform_commission_revenue`, `vendor_payable:{vendorId}`, `delivery_payable:{provider}`, `tax_payable` (tax on platform fees; item tax too if the platform remits [CONFIRM]), `delivery_subsidy_expense`, `refund_expense`, `chargeback_loss`, `stripe_fee_expense`.

**Transactions** (sign: + debit, − credit, shown as from → to):
- Top-up succeeded: stripe_clearing → user_wallet.
- Hold (order confirmed): user_wallet → user_hold.
- Capture (order completed): user_hold → vendor_payable (itemsSubtotal + vendorCollectedTax − commission), platform_commission_revenue (commission), platform_fee_revenue (service fee), delivery_payable (the booked courier fee, up to the delivery fee shown), tax_payable (feesTax, plus itemsTax if the platform remits).
- Delivery subsidy (posted with the capture, when the booked courier fee differs from the fee shown), so that `delivery_payable:{provider}` always equals what the provider will bill. Booked fee higher: delivery_subsidy_expense → delivery_payable for the difference. Booked fee lower: the rest of the fee shown goes user_hold → delivery_subsidy_expense (a credit that offsets the absorbed amounts).
- Release (cancelled before capture): user_hold → user_wallet (amount per refund rules; the rest captured as above).
- Pay-by-link order: stripe_clearing → user_hold, then capture as normal.
- Over-cap extra (§19), when the customer agreed to pay the part above the cap: a second hold (user_wallet → user_hold) or payment link (stripe_clearing → user_hold) with `part: delivery_extra`, captured to delivery_payable with the courier fee.
- Refund after capture: reverse the captured lines in proportion, or charge vendor_payable if vendor liable; destination = user_wallet (wallet payments) or card via Stripe refund (link payments).
- Vendor compensation (the order was cancelled over the cap, §19): the customer gets a full refund as above, and refund_expense → vendor_payable for the items subtotal minus the normal commission (`wallet.compensateVendor`). No tax is charged to the customer. Tax on the compensation [CONFIRM with accountant].
- Payout: vendor_payable → stripe_clearing (Stripe Connect transfer).
- Unique key per (refType, refId, entryKind, part) so a retry can never post twice. `part` is `order` (the default) or `delivery_extra`; the idempotency key of a hold or payment link includes it too, so the extra never collides with the order's own hold.

**Limits** (config): max wallet balance $1,000; max top-up $500/day; first-week order cap $300/day; velocity and fraud checks before holds [CONFIRM values].

**Closing a wallet**: refund the balance to the original top-up charges, newest first, within the processor's refund window [CONFIRM Stripe window]; remainder by other method after identity check. The wallet checks the OTP step itself and never sees a link token: when the OTP on the privacy link is verified, auth-security records a short-lived step-up (userId, purpose `close_wallet`, verifiedAt), and the wallet calls `auth.verifyStepUp` before closing.

**Daily reconciliation**: compare Stripe balance transactions with ledger; alert on any mismatch.

**Courier reconciliation**: compare `delivery_payable:{provider}` with each provider's statement or invoice for the period [CONFIRM billing cycle]; alert on any mismatch.

## 7. PIN (auth-security-service)
- **The wallet is optional (D-076).** A customer can always pay by the one-time payment link (Stripe Checkout, with Apple Pay where Stripe offers it [CONFIRM Stripe settings]), so a passkey and a PIN reset concern only people who choose a wallet; whether a PIN is set at all without a wallet is open (§10) [CONFIRM D-076]. A locked wallet (LOCKED, RESET_REQUIRED, a reset waiting for support, the PIN-reset cooldown, a SIM-change block) never stops paying by link. While Frozen, new orders by payment link still work, though the freeze voids the links already open (§18). The chargeback pause (§18, §21) is the exception: it blocks ordering itself.
- 4–6 digits. Reject weak PINs: all same digit, sequences (1234, 4321, 123456), the last 4 digits of the user's phone, and a top-100 common list.
- Store `argon2id(HMAC-SHA256(pepper, pin), salt)`. Pepper from Secrets Store (makes stolen hashes useless without the secret, since 6-digit PINs are otherwise easy to brute-force offline). Tune argon2id parameters to fit Workers CPU/memory limits [CONFIRM by benchmark].
- Verify with constant-time comparison. 5 consecutive failures → LOCKED (wallet spending blocked) → `pin.locked`. Unlock = a PIN reset (below).
- RESET_REQUIRED (`pins.reset_required_at`), set when the PIN was exposed in chat (§15): `verifyPin` fails with `PIN_RESET_REQUIRED`, open `pin_approve` links are voided and wallet spending is blocked, exactly as for LOCKED. Cleared only by a PIN reset (below) with a new PIN that differs from the old one.
- **PIN reset (D-076).** A reset needs a second factor that never goes through Telnyx, since the texted link and one-time code pass through the shared Telnyx account, where its users can read them (D-073 item 4, D-075). This holds only once adding or changing the email or passkey is decided (D-076, open, below): today enrolling either takes a secure link plus a texted one-time code, so whoever reads those texts first can enrol their own factor. The first `setup` link (the first PIN and the first factor) has the same race, also open [CONFIRM D-076]. Steps: the texted `pin_reset` link opens our page; the SIM-change lookup runs first (below); then the texted one-time code (docs/AUTH.md §2; unchanged until the open point below is decided) and the second factor; then the new PIN twice.
  - The passkey saved at wallet setup (Face ID or fingerprint; WebAuthn, checked on our secure page; auth-security keeps its public key). It is offered right after the PIN is chosen at wallet setup.
  - Without a passkey, a code emailed to the person's confirmed email: the optional email setup already asks for (alerts and receipts), which counts as a factor only once the person has confirmed it from that mailbox. notification-service sends it through Cloudflare, never through Telnyx.
  - Neither (no passkey and no confirmed email, or both lost): Hey Dovo support checks the person's identity first, as for `inactive_reset` (below, §18). No new PIN is set until then, and the old PIN stays in place, so nobody can replace a customer's PIN and lock them out.
  - Open (D-076) [CONFIRM]: whether a passkey replaces the texted code at a reset (proposed: yes; with an emailed code the texted code stays); how the new PIN is set after support approves a reset with neither factor, without a texted link and code someone could race the customer to; adding or changing the email or the passkey (today the secure link and a texted code, both readable in the shared Telnyx account; proposed: the existing factor, or with none yet a 72-hour wait with alerts that support can cancel); a voluntary PIN change, which uses a `pin_reset` link (D-050; proposed: the current PIN replaces the second factor); whether the first spend after a reset and the unfreeze link (§18) also need the passkey or emailed code (proposed: yes for unfreeze); the WebAuthn library (a new dependency, asked first at the step that builds it).
  - Limits, stated plainly (D-076): a passkey passes for anyone whose face or fingerprint is enrolled on that phone; an emailed code can be phished by a fake page texted from our number; a SIM-swap thief is stopped only if the email account or the passkey's sync account does not itself recover by a text to the same number.
- After any PIN reset (forgotten PIN, LOCKED or RESET_REQUIRED; not the first PIN at onboarding), the PIN-reset cooldown (docs/AUTH.md §2): for `config.pinResetCooldownHours` (default 24) wallet approvals are capped at `config.pinResetCooldownCents` in total (default 5000 = $50). order-booking asks `auth.getSpendAllowance(userId)` when it builds a draft's payment plan, so the summary already shows the split; `createSecureLink` for `pin_approve` enforces the same limit and fails with `PIN_RESET_HOLD` above it. Anything over the cap is paid by payment link (split payment); pay-by-link is never affected. `pin.reset` triggers a "Was this you?" alert by text (`security.was_this_you`, §18), and by email if one is on file, saying the PIN was changed and how to report it.
- A PIN reset after 90+ days without activity also needs a support identity check before the wallet unlocks (docs/AUTH.md §2): auth-security sets the `inactive_reset` block and opens a review item of the same kind (§18).
- The first wallet spend after 90 days without activity, after a PIN exposure (§15; a card exposure needs none, D-051), after a PIN reset or after a SIM-change block ends (D-059) needs an OTP before the PIN (docs/AUTH.md §2): `resolveLink` tells the page an OTP is required, and `verifyPin` refuses with `OTP_REQUIRED` until it is verified.
- Before a reset, look up the number for a recent SIM change or port (Telnyx Number Lookup, through messaging-gateway, which owns the Telnyx integration [CONFIRM availability in Canada]). If the lookup reports one: wallet approvals are blocked completely for `config.simChangeHoldHours` (default 72, D-059), a risk signal is raised and staff review the account; the block ends by itself after that time if there are no other risk signals (D-059) [CONFIRM which signals count, §18]. When it ends, the PIN-reset cooldown follows ($50 in total for 24 hours, D-060), and the first spend needs OTP + PIN (D-059). If the lookup is unavailable, the standard PIN-reset cooldown applies. How blocks end and who may lift them: §18.
- The pepper can be rotated: `pins.pepper_version` records which pepper a hash used, and a successful verify with an old version re-hashes with the current one.
- PIN never travels through chat, logs, analytics, AI or email. Only the secure page posts it, over TLS, directly to auth-security.

## 8. Secure links (auth-security-service)
- Token: 32 random bytes, base64url. Store only `sha256(token)`.
- Bound to: purpose (setup, pin_approve, pin_reset, topup, pay_link, track, privacy, not_me, unfreeze, muse_link, clients, and the D-074 purposes below), userId, and for approvals refType + refId + amountCents + summaryHash.
- TTL: pin_approve 10 min; setup, pin_reset, topup, muse_link, clients 30 min; not_me 72 hours; track 7 days (read-only); unfreeze 30 min (setting `linkTtl.unfreezeMin`) [CONFIRM]. Single use (except track).
- **The pay-link summary (D-074 item 1).** A `pay_link` link (the purpose keeps its name) opens our page first, showing the summary from order-booking for the bound `summaryHash`; that page is the explicit YES for a payment-link order, and Stripe Checkout follows it.
- **Purposes added by D-074** (to add in packages/contracts at step 1, with the owner's OK; built at steps 6 and 14; no existing purpose is renamed). Opening one only shows our page; the action happens when the person taps on that page (every POST behind Turnstile, below; D-074, and for the vendor link D-075):
  - **Vendor action**, the one-tap link that replaces the reply codes (§14, §17): a page with one button. Texted only to the staff phone it is for, and bound to that staff member and phone, the order (refType + refId) and the one action (ready on a delivery order). For a pause, which has no order, it is bound to that store's location and the pause. One use; valid until the order moves on (voided with the step's action records, §17); a pause link is short-lived (10 min, as the pause code was). api-gateway resolves it and calls order-booking or vendor-service with the staff member it is bound to as the actor.
  - **Over-cap choice** (§19): bound to the customer, the order and the extra (amount and its summary hash). The page shows the extra and the three choices; paying the extra continues to the PIN (wallet) or Stripe Checkout (payment link) with `part: delivery_extra` (§6). Valid until the choice closes (`config.overCapReplyMinutes`, §19).
  - **Paid cancellation** (§14): a cancellation that would cost the customer money. Bound to the customer, the order and the refund amount; the page shows what comes back and what does not. TTL [CONFIRM].
- These links, like every text we send, pass through the shared Telnyx account, whose users can read them (D-073 item 4). Several act on one tap, with no PIN: the vendor action link (docs/design/telnyx-assistant.md section 3.4), the paid-cancellation link, the over-cap link's pickup and cancel choices, and the `not_me` link (it freezes the account). A shared-account user who reads one could use it once. Order links (`pin_approve`, `pay_link`) and paying the over-cap extra still need the PIN or a payment.
- Open [CONFIRM]: some links are texted on words nobody has verified (a typed "that wasn't me" through `report_not_me`, a typed or spoken PIN through `secret_typed` (§15, §23; both tools to add in packages/contracts at step 1, with the owner's OK), a cancellation that costs money), and none of these has a cap; only vendor re-prompts are capped (§17). For the owner: a cap on the links texted to one number per hour; whether callers without full STIR/SHAKEN attestation get `secret_typed` (§23); whether a resent `not_me` link voids the earlier one.
- URL: `https://heydovo.com/l/{token}` (secure-pages). No personal data in the URL.
- `resolveLink` returns only what the page must show (first name, order summary, amount).
- Turnstile check on every POST from these pages.
- On successful PIN for pin_approve → auth-security records a one-time approval (`approvalId`: 128 random bits; bound to userId, refType, refId, amountCents and summaryHash; valid 10 min) and emits `pin.verified` with the bound fields and the `approvalId`. order-booking re-checks summaryHash and amount, then calls `wallet.hold` with the `approvalId`. Before moving anything, wallet calls `auth.redeemApproval(approvalId, {userId, refType, refId, amountCents}, idempotencyKey)`; auth-security says yes only once, only before expiry and only if every bound field matches (a retry with the same idempotencyKey gets the same answer). No valid approval, no hold: a `pin.verified` event on its own can never move wallet money.
- Only auth-security may publish `pin.*` and `auth.*` events, and only wallet-payments-service may publish `payment.*`, `hold.*`, `refund.*` and `payout.*`. Queue producer bindings are on the same CI-checked allow-list as service bindings (infra).

## 9. OTP (auth-security-service)
6 digits, hashed at rest, TTL 5 min, 5 attempts, max 3 sends per 15 min per number, sent via `message.send` to the same number. Never reuse codes.
- One-time codes stay texted (D-075). They are typed only on our secure page or in the dashboard, never to Dovo in chat (D-074); a code typed in chat is hidden and cancelled (§15).
- A texted code passes through the shared Telnyx account, where its users can read it (D-073 item 4), so a PIN reset also needs a factor that never goes through Telnyx (§7, D-076). That closes the race only once adding or changing the email or passkey is decided (D-076, open): today enrolling one takes a secure link plus a texted one-time code, both readable there (§7).

## 10. Onboarding state machine (user-service + agent-orchestrator)
NEW → LANGUAGE → NAME → ADDRESS (geocode + served-area check; not served → waitlist) → SETUP_LINK_SENT → VERIFIED (phone OTP + terms/privacy accepted + PIN set) → WALLET_OFFERED → ACTIVE.
- The wallet is optional (D-076, §7): paying by link always works. Whether a PIN is still set to become VERIFIED, or only by people who choose a wallet, is open [CONFIRM D-076]; if only with a wallet, a customer without a PIN needs another way to unfreeze after "That wasn't me" (§18) and to link Muse (§24).
- At wallet setup, the passkey is offered right after the PIN is chosen, and the optional email is asked for (alerts, receipts, and a reset code once confirmed); both are optional (§7, D-076).
- A user who opens with a request ("I need a plumber") runs only the missing steps, then continues the request.
- Progress saved; one reminder after 24 h, never more.
- Re-verification required after 90 days inactive, after `security.secret_exposed` of kind pin (a typed OTP only cancels that code; a card is hidden and warned about, with no re-verification, D-051), or on suspicious signals.

## 11. Delivery provider selection (delivery-service)
Launch uses one courier provider, Uber Direct. The steps are written for any number of enabled providers so a second courier or in-house drivers can be added later without changing the rule; with one provider, steps 1–3 come down to getting the Uber Direct quote (timeout 3 s).
1. Get quotes from all enabled providers for the area in parallel (timeout 3 s each).
2. Drop providers with no coverage or errors.
3. Choose the lowest fee, unless its ETA is more than 15 min later than the fastest; then choose the fastest.
4. Admin flags can force or disable a provider by city.
5. No provider → vendor self-delivery if enabled → otherwise offer pickup.
6. Book at `order.ready`, where the one-tap ready link protects the booking (§14; D-060, with the link in place of the reply code by D-074). Booking at vendor acceptance, with the pickup time set to the vendor's ready time (D-059), is a post-launch change: it needs first the same protection on an accept (D-060 asked for a reply code; codes are now links, D-074), since an accept would then book the courier (§14), and a way for the over-cap choices to work at acceptance (§19, D-060); whether Uber Direct supports a scheduled pickup matters only then [CONFIRM]. Re-quote if the quote expired (see fee rule in section 3).

## 12. Refund rules (order-booking-service decides amounts; wallet executes)
**Products**: before vendor accepts → full refund incl. service fee. After accept, before pickup → refund minus costs already incurred (prepared items, courier booked), shown before the user confirms. After pickup → no cancellation. Missing/wrong/damaged/spoiled items reported within 24 h with photo → refund or replace those items. Never arrived → full refund incl. delivery and service fees. Courier over the cap after ready (§19): switch to pickup → the delivery fee is refunded; cancel → full refund, and the platform pays the vendor for the prepared items (§6).
**Photo refunds**: a refund for items reported with a photo is automatic, up to `config.photoRefunds` per customer: 2 refunds and $75 in total in a rolling 30 days. Beyond either limit it goes to staff review (`photo_refund_review`, §18), never an automatic no. Repeat patterns across vendors are flagged for staff.
**Trades**: free cancel ≥ 24 h before (or before vendor sets off for same-day/emergency). Late cancel / customer no-show → call-out fee kept by vendor. Vendor cancel/no-show → full refund + rebook help. Work quality issues within 7 days → dispute process.
**Destination**: wallet payments → wallet, instantly. Card/link payments → original card (5–10 business days).
**Liability**: vendor fault → deducted from vendor payable; courier fault → claim with provider; platform goodwill → refund_expense.
**Approval**: a refund under these rules is a system refund by policy and needs no staff approval. Goodwill, and anything outside these rules, is decided by staff with approvals (§20).

## 13. Vendor payouts (wallet-payments-service, Workflow)
Weekly [CONFIRM day]. For each vendor: payable = vendor_payable balance for orders completed > 7 days ago (dispute buffer) − open dispute reserves. Transfer via Stripe Connect; emit `payout.sent` with a statement. Failed transfers retry and alert.

## 14. Vendors by text (agent-orchestrator: a vendor-mode agent, every check in code)
Verified vendor staff numbers (§17) get a vendor-mode agent with vendor tools only (docs/CONVERSATION.md §5); the tool list and its guards live in packages/contracts (to be added). Vendors write naturally, and Dovo works out what they mean:
- "got it, ready in 20" accepts the pending order with a 20-minute ready time;
- "out of palm oil" starts a substitution offer to the customer;
- "close early today" pauses orders, after Dovo confirms it with them.

Dovo always confirms the action back with the ref ("D4821 accepted, ready by 6:40 pm"), to the registered phone, so the real vendor sees at once if someone else sent it. Text and the dashboard are two views of the same orders: an action by text shows in the dashboard at once, and the other way round.

Keep it low-friction (docs/CONVERSATION.md). On WhatsApp and RCS every alert carries buttons (Accept / Decline, Mark ready, Pause store), and a tap is all it takes, where the tap reaches our code with its token (§17) [Q6].
- **The model reads, the tools act.** Whatever the model understands, the action itself goes through the vendor tools, with the same checks as the dashboard and buttons: role, location, order state, first action wins (§17). The pickup code is checked in code, never by the model. Handing an order over still needs the customer's pickup code.
- **Ask, don't guess.** A natural reply applies to the one pending order when that is unambiguous. If a message could refer to more than one open order, Dovo asks a one-line question instead of guessing. A number that is both staff and customer: §17 (D-024). A person who is staff at two vendors: an action needs an order ref when it is unclear which store it is for, and for an action with no order Dovo asks which store (§17, D-059) [CONFIRM].
- **Short forms still work.** `YES D4821`, `NO D4821 <reason>`, `READY D4821`, `PICKED K7P2QX`, `PAUSE`, `RESUME` and `HELP` (and the French words, §17) are parsed in code, without the model. Dovo never asks vendors to use them, and no template tells a vendor to type a keyword: messages ask in plain words, with buttons where the channel has them. `READY` for a delivery order and `PAUSE` are answered with the one-tap link below, never acted on as words.

**One-tap links for the actions that cost money or stop the store (D-074 item 2).** A typed or spoken word never decides these two actions, on any channel: an SMS sender can be faked, and the owner's rule is that no code is typed in chat (D-074). Instead our code texts a one-tap link (the vendor action purpose, §8) to the staff phone, and the action happens when the person taps the one button on our page:
- Ready, for a delivery order, because it books a courier that the platform pays for. The acceptance confirmation carries the link: "D4821 accepted, ready by 6:40 pm. When it's ready, tap here: <link>." At launch the courier is booked at ready, so this link guards the courier booking (§11 step 6, D-060). Booking at acceptance is a post-launch change that needs the same protection on an accept first, since the accept would then book the courier (D-060).
- Pausing ("close early today", PAUSE), because it stops the store. Dovo confirms in plain words and texts the link, bound to that store's pause and short-lived (§8); the store pauses only when the link's button is tapped.
- On WhatsApp and RCS, the Mark ready and Pause store buttons still work in the link's place where their tap reaches our code with its token (§17) [Q6]; where it does not, the link. The plain-text form of the message always carries the link, since an RCS message can fall back to SMS.
- The link is one use, only for that order and action (or that store's pause), and is voided when the step ends by any door (§17). It passes through the shared Telnyx account, whose users could read it and use it once (§8, D-073 item 4).
- Handing over still needs the customer's pickup code, typed as before (`PICKED K7P2QX`, D-074 item 3).
- The reply codes, their 5-wrong-codes lock and the coded-command lock were replaced by these links (D-074); no vendor code is typed in chat any more. Plain-text commands that neither cost money nor stop the store (accept, decline, ready on a pickup order, substitutions, resume, help) are unchanged (D-006).
- RCS: the sender of an inbound RCS message is still treated like an SMS sender (spoofable) unless Telnyx confirms RCS senders are verified (D-059). No action in §17's table now depends on the sender alone, so this changes nothing there.

**Step-up hour (vendor safety, docs/CONVERSATION.md §5; D-074 item 4).** Unusual plain-text activity from a vendor number (for example three declines in a row within 30 minutes, or repeated actions for refs that are not pending) → for the next hour, vendor actions from that number work only in the vendor portal (signed in with 2-step verification), and the owner and staff are alerted.
- Texts from that number get one reply saying so, with the time the hour ends and where to sign in; it never carries a code or an action link (the template, today `vendor.stepup_code_required`, loses its code wording in packages/contracts at step 1, D-074).
- Read as: every vendor action tied to that number, whatever the channel (texts, button taps and the one-tap links sent to it), is refused for that hour; the portal keeps working [CONFIRM].
- There is no step-up code any more (D-074 supersedes D-034's code, D-047 item 2 and its 3-wrong-tries lock). Staff may end the hour early (§18).

Customer cancellations follow the same idea (docs/CONTRACTS.md, `cancel` tool). After the refund amount is shown, the confirm button or a plain yes is enough when the refund is the full amount: a free cancellation needs no page (D-075). When cancelling would cost the customer money (the refund is less than they paid), our code texts a link (the paid cancellation purpose, §8) and the customer confirms on that page, on every channel (D-074).

Matching rules for short forms and the pickup code, the table of what each action needs, buttons, late replies, staff phones and who gets which message: §17.

## 15. Secret masking (messaging-gateway, with a check by auth-security)
The same rules apply to captions, voice transcripts and Meta Muse tool arguments: §23.

Runs in memory in messaging-gateway, before any inbound text is stored, logged, queued or forwarded, and so before any model sees it (D-050, D-051). Two goals: a real PIN, OTP or card number never reaches storage, logs or the model; and an ordinary number (house number, buzzer code, quantity) does not force a PIN reset.

**Where it runs (D-077).** Every text (SMS, RCS, WhatsApp) reaches messaging-gateway first, on the messaging profile's webhook, so this section applies to every text. The model (a Telnyx-hosted model, reached only through messaging-gateway's relay) sees only what the gateway stored, masked. Two exceptions:
- **The greeting-only assistant on the staging number** (D-075, D-077) reads staging texts first, unmasked, until step 8 points the profile's webhook at messaging-gateway and detaches it. §15 does not run on what it reads; it has no tools and is instructed never to ask for a secret and not to repeat one.
- **Calls:** Telnyx's voice assistant hears the caller before our code does; §15 runs on what it passes to us (§23).

**Nobody types a PIN or a code in chat (D-074).** Dovo never asks for one. When someone types one anyway, the gateway hides it as below, and our code texts the change-PIN link (a `pin_reset` link) or the new-code link: the typed-secret link (D-075). On calls a no-argument tool, `secret_typed` (to add in packages/contracts at step 1, with the owner's OK), makes our code text it (§23). How often it may be texted to one number is open (§8) [CONFIRM]. The templates below gain these links in packages/contracts at step 1 (asked first).

**Order in the gateway**: verify signature (Ed25519, D-077) → per-number rate limit → dedupe → mask in memory → store the redacted text → ack → publish. The raw webhook body is never written to a Queue, KV, Durable Object storage, logs or error reports. The path up to the ack must fit inside Telnyx's webhook time limit [CONFIRM limit]. The approved design (docs/design/telnyx-assistant.md section 1) says instead that the gateway "acknowledges at once and works after"; which order holds (store, then acknowledge, as here; or acknowledge first) is to settle at step 8 [CONFIRM].

**Cards**: 13–19 digit sequences passing the Luhn check → `[REDACTED_CARD]`, emit `security.secret_exposed(kind: card)`.

**PIN and OTP candidates** (digit runs standing on their own, not part of a longer number or of a ref like `D4821`; never a phone number's shape (10-11 digits, +1, 3-3-4) or a date; a house number (a number followed by a street word such as St, Ave, Rd, Blvd, Dr, Main, rue, boul) is never checked, and is hidden only when a secret word comes right before it with no other number between (D-050))
- (a) a message that is only 4–6 digits;
- (b) a 4–8 digit run in a message that contains a secret word anywhere: "pin", "nip", "password", "passcode", "mot de passe", "otp", "verification code", "security code", "code de vérification", "code secret". A map pin is not one: "drop a pin", "pin location", "map pin", "pin at" followed by a number ("pin at 1250 Main"), or "pin" in a shared location's label; only words right next to "pin" count, so "my pin at the bank is 4821" is a PIN (D-050);
- (c) a 4–6 digit run in a message that contains the bare word "code" (often a buzzer or door code);
- (d) while the sender has an open `pin_approve`, `setup` or `pin_reset` link: the first 4–6 digit run in any message (catches "yes 4821").
- Split groups next to a secret word or "code" that join to 4–6 digits ("pin 482 913") are one candidate (D-050).

**While a PIN is being chosen** (an open `setup` or `pin_reset` link): no check is made, since no PIN exists to match. Every number of 4–8 digits is hidden (refs, money and a price with a decimal point aside), nothing is reset, and the agent replies with `secret.reminder` and the link (`setupUrl`): "I've hidden that for your safety. PINs are only set on the secure page: <link>" (D-050).

**Check** (otherwise): one call per message, `auth.checkSecretExposure({ sender, candidates })`, carrying at most 3 candidates, 1 s in total, never retried. auth-security compares each candidate with the sender's own PIN hash and with any unexpired OTP for that sender, and answers per candidate `pin`, `otp`, `none` or `unavailable`.
- `none` means a comparison was made and did not match, or the sender has no PIN and no live OTP at all. Anything that prevents a comparison (limit reached, lookup failure, internal error) is `unavailable`, never `none`.
- The digits exist only in memory for that call. They are never logged, stored or queued in readable form, nor attached to errors or traces (a re-check after a failed call carries them only sealed for auth-security, D-051).
- The call is not a PIN attempt and can only make things stricter: it never approves or unlocks anything.
- Checked first, before anything else: no comparison is made, and the answer is `unavailable`, when: the PIN is LOCKED or RESET_REQUIRED; the sender has an open `setup` or `pin_reset` link (the gateway does not call then, see above; this guards other callers; a re-check is the exception, see "Re-check after a failed call"); the sender is a WhatsApp BSUID not yet linked to a user. A 4th or later candidate in one message is not sent at all and is treated as `unavailable`.
- A 7–8 digit candidate cannot be a PIN or OTP: it is not sent, and is treated as `none`.
- Limit: 5 non-matching comparisons per user per rolling 24 h, counted across all of that user's sender ids (config). Each is written to `security_events` (a count, never the digits). At the limit the answer is `unavailable` and a risk signal is raised. Calls for a sender with no PIN and no live OTP do not count.

| Result | Stored and forwarded text | What happens next |
|--------|---------------------------|-------------------|
| `pin` | digits → `[REDACTED]` | auth-security sets RESET_REQUIRED (§7); emit `security.secret_exposed(kind: pin)`; agent sends `secret.exposed_warning` with the change-PIN link (`resetUrl`, the typed-secret link, D-075) |
| `otp` | digits → `[REDACTED]` | auth-security cancels that code; emit `security.secret_exposed(kind: otp)`; agent sends `secret.otp_in_chat` (codes go only on the secure page) with the new-code link (D-075). No re-verification |
| `none`, candidate (a), (c) or (d) | unchanged | nothing: it is an ordinary number |
| `none`, candidate (b) | digits → `[REDACTED]` | no reset; agent sends `secret.reminder` (never send PINs or passwords in chat) |
| `unavailable`, candidate (a), (c) or (d) | digits → `[REDACTED]` | no reset; agent sends `secret.number_hidden` and asks for the number again with a word, for example "unit 1250" |
| `unavailable`, candidate (b) | digits → `[REDACTED]` | no reset; agent sends `secret.reminder` |
| the call itself failed or timed out, candidate (a), (c) or (d) | digits → `[REDACTED]` | no reset; `secret.number_hidden` with a change-PIN link (`changePinUrl`); a re-check is queued |
| the call itself failed or timed out, candidate (b) | digits → `[REDACTED]` | no reset; `secret.reminder` with a change-PIN link (`changePinUrl`); a re-check is queued (D-050, D-051) |
| no check: a `setup` or `pin_reset` link is open | digits → `[REDACTED]` | no reset; `secret.reminder` with the link (`setupUrl`) |

**Re-check after a failed call (D-050).** A reset needs proof. When the call fails or times out, what it covered is hidden with a warning and a re-check is queued: retried with backoff for up to 12 h until auth-security answers, then kept up to 12 h more in the dead-letter queue and dropped: never more than 24 h in all (D-058). auth-security acts only on a match: `pin` sets RESET_REQUIRED, emits `security.secret_exposed(kind: pin)` and the agent sends `secret.exposed_warning`; `otp` cancels the code if it is still live and the agent sends `secret.otp_in_chat`. No match, or the limit reached, ends it with nothing more. Each re-check counts toward the 5 daily checks (once per candidate). A re-check compares with the PIN in place when the message arrived: an open `pin_reset` link, the change-PIN link below included, does not stop it, and if the PIN has been changed since, the re-check ends with nothing more (the exposed PIN is no longer in use). A spoofed SMS cannot cause a reset, since it would have to carry the real PIN. Reaching the limit never causes a reset either. The warning offers a one-tap change-PIN link right away (a `pin_reset` link as `changePinUrl`; like any reset it brings the cooldown and the alert of docs/AUTH.md §2), so the customer does not depend on the re-check; if the link cannot be made because auth-security is down, the warning offers to send one (`changePinLater`).

**How a re-check carries the digits (D-051).** The gateway seals each candidate with auth-security's public key (HPKE, X25519): only auth-security holds the private key (Secrets Store, versioned, rotated with the pepper schedule), and the gateway cannot read a sealed candidate back. The sealed payload holds only `{ userId, candidate, messageId, createdAt }`, with `userId` and `messageId` bound as associated data. It goes on a dedicated queue and is retried for up to 12 h, then kept up to 12 h more in its dead-letter queue, never more than 24 h in all (D-058); it is never logged and never in analytics. At most 3 re-checks are pending per user (a further failed check still hides and warns, without a re-check). auth-security decrypts in memory only, compares, discards and emits the result.

- The gateway lists what it hid in `message.received.redactions` and stores the same list (kinds only: `pin`, `otp`, `card`, `other_secret`, `unchecked_number`), so the agent can pick the template without ever seeing the digits. Templates: `pin` and `card` → `secret.exposed_warning` (a card heard on a call: with `onCall`, the mild wording); `otp` → `secret.otp_in_chat`; `other_secret` → `secret.reminder` (with `setupUrl` while a PIN is being chosen); `unchecked_number` → `secret.number_hidden`.
- Normal use rarely needs an all-digit message anyway: customer-facing order refs carry a letter prefix (for example `D4821` delivery, `P4821` pickup, `B4821` booking) and pickup codes are 6-character letter+digit mixes without lookalikes (no 0/O, 1/I), for example `K7P2QX`.

## 16. Identifiers shown to people
- Order refs: prefix + 4–6 digits, unique per active period, mapped to the UUID internally.
- Pickup codes: 6 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, with at least one letter and one digit, hashed at rest, single use, expire with the order. The code is sent only in the chat message when the order is ready (order-booking passes it once, in `order.ready`), is never shown on the tracking page, is never said or taken on a call (D-078 rule 3), and is masked in the stored copy of that message. It is the one code still typed in chat: staff text it at the counter ("picked K7P2QX", D-074 item 3).
- Reply codes (§14, §17), the step-up code and alert codes (§18) are no longer typed: links replaced them (D-074). The 3-character code format of D-048 goes with them (a contract change at step 6, asked first); pickup codes keep their format (above).

## 17. Vendor orders by text and in the dashboard (order-booking-service, agent-orchestrator, auth-security-service, notification-service)
§14 says how vendors talk to Dovo. This section says how text, buttons and the dashboard work as one.

**One order state, several doors.** order-booking owns every order's state. The dashboard, a message by text (natural or a short form, through the vendor tools) and a button tap all end in the same RPC (`accept`, `decline`, `markReady`, `verifyPickupCode`; `pauseLocation` / `resumeLocation` on vendor-service) with `actor {kind: vendor, staffId, via: portal | sms | rcs | whatsapp}` and an idempotency key. A tap on a one-tap link (§8, §14) reaches the same RPC through api-gateway, with the staff member the link is bound to; its `via` value is set in packages/contracts at step 1 [CONFIRM].
- Text covers the frequent actions: accept (with a ready time), decline, ready, picked, pause, resume, help, and starting a substitution offer ("out of palm oil", docs/CONVERSATION.md §5; substitutions work by text through vendor mode, D-059). Booking status updates and final quotes are dashboard-only at launch [CONFIRM whether any should also work by text].
- First action wins. The transition module decides. A second action on a step that is already finished gets `INVALID_TRANSITION` with the current state, and the person is told what happened: "D4821 was already accepted by Ama at 3:42 pm" (`vendor.already_done`).
- A late reply is always answered, never ignored: "D4821 was cancelled at 3:50 pm because it was not accepted in time" (`vendor.late_reply`).
- `status_events` records `via` and the staff member for every vendor action. The dashboard's order timeline shows it ("Accepted by Ama · by text · 3:42 pm"), and each staff member's activity log lists their text commands.

**Actions (auth-security).** Every message that invites a vendor action creates one action record per recipient phone: `{id, phoneE164, actions, refType, refId, buttonTokenHash, expiresAt, usedAt, voidedAt}`, where `actions` are the replies the message invites (for example accept and decline). auth-security returns the button token once, and checks that the action a tap asks for is one of `actions`: one token answers any of them (D-025). The record's code (`codeHash`) and the code path of `issueActionCode` / `verifyActionCode` go with the reply codes (D-074); the changed methods are a contract change at step 6, asked first.
- One-tap link: for ready on a delivery order and for pause, the message carries the vendor action link (§8) instead of a code (D-074). It is in the plain-text form even when the rich form has buttons, because an RCS message can fall back to SMS. For every other step the plain-text form just asks in plain words; no form tells a vendor to type a keyword.
- `buttonToken`: 128 random bits, carried as the button id (`va:<token>`) on WhatsApp and RCS. A tap counts only with a live token for that phone, so a button on an old alert cannot act on anything. Buttons count only where the tap reaches our code with its id (D-074) [Q6]; where it does not, the link.
- When a step ends by any door (dashboard, text, a one-tap link, timeout, customer cancellation), every open action for that order and step is voided, its one-tap links included. auth-security does this from the `order.*` and `booking.*` events. In the gap before the event arrives, order-booking's transition check still refuses the second action.

**Forgiving matching (packages/sdk `guards`, used by agent-orchestrator).** People type on phones. This is the code path for short forms and the pickup code; a natural message goes to the vendor-mode agent (§14). Either way the action runs through the vendor tools.
- Ignore case, accents, extra spaces and punctuation: `picked k7p2qx`, `PICKED-K7P2QX` and `Picked: K7P 2QX.` all match.
- The pickup code may come before or after the word.
- English and French words: YES/OUI, NO/NON, READY/PRÊT, PICKED/REMIS, PAUSE, RESUME/REPRENDRE, HELP/AIDE. They are silent short forms, never shown; REPRENDRE needs no native-speaker check (D-059) [CONFIRM the other French vendor words with a native speaker]. READY for a delivery order and PAUSE get the one-tap link (§14).
- STOP / ARRÊT always unsubscribe, on every number, and Dovo, not Telnyx, sends the one reply (D-078 rule 8). On a verified vendor staff number, HELP / AIDE gets the vendor help message (which includes the support line carriers require), and REPRENDRE opts the number back in if it had unsubscribed, otherwise it resumes the store.
- The pickup-code alphabet has no 0/O and no 1/I/L, so there is nothing to mix up. Only a well-formed pickup code (§16) that fails verification counts as a wrong code (5 per order, below). A token that is not a well-formed code (a character outside the alphabet, the wrong length, or a word or time such as YES or 5PM) is never sent for verification and never counts: Dovo re-prompts instead (below).
- Anything that is not a short form or a pickup code is not guessed at by the parser: it goes to the vendor-mode agent, which asks one line when it is unsure (§14).

**Re-prompt instead of rejecting.** Ready for a delivery order or pausing, asked for by text on any channel, is not an error: Dovo answers in plain words with the one-tap link, "To mark D4821 ready, tap here: <link>." (D-074). This issues a fresh link and voids the old one, as a fresh code did. A handover sent without a well-formed pickup code is re-prompted the same way and does not count as a wrong code. During a step-up hour the answer carries no link and says vendor actions from this number are in the vendor portal until the hour ends (§14). At most 3 re-prompts per order per hour; after that, point to the dashboard.

**What each action needs**

| Action | WhatsApp and RCS | SMS | Any channel from that number during a step-up hour |
|--------|------------------|-----|----------------------------------------------------|
| Accept / decline | button or plain message | plain message | vendor portal only |
| Substitution offer | button or plain message | plain message | vendor portal only |
| Ready, pickup order | button or plain message | plain message | vendor portal only |
| Ready, delivery order | button (where its tap reaches our code [Q6]) or the one-tap link | the one-tap link | vendor portal only |
| Pause | button, then a confirm tap (where taps reach our code [Q6]), or the one-tap link | the one-tap link | vendor portal only |
| Resume | button or plain message | plain message | vendor portal only |
| Hand over | the customer's pickup code | the customer's pickup code | vendor portal only |
| Help | always | always | always |

- The one-tap link comes in our own message to that phone (§8, §14). There is no reply code or step-up code any more, and so no coded-command lock (D-074).
- During a step-up hour, texts from that number are answered once, saying vendor actions are in the vendor portal until the hour ends (§14; the wording of `vendor.stepup_code_required` and `vendor.sms_locked` changes in packages/contracts, D-074).
- 5 wrong pickup codes for one order → `PICKED` by text is off for that order, and staff are alerted.
- PAUSE and RESUME (and the pause link): owner and manager only (D-059). Accept, decline, ready and picked: any staff member assigned to that location.
- Where the state lives: auth-security keeps the per-number command state (`command_guards`: step-up until; the coded-command lock and the wrong-code counts for reply and step-up codes go with the codes, D-074). agent-orchestrator asks `auth.getCommandPolicy(phoneE164)` before acting on a vendor text, and reports each plain decline and each command for a ref that is not pending with `auth.recordCommandSignal`. The thresholds are auth-security config (three declines in a row within 30 minutes; five commands for refs that are not pending within an hour). The ConversationDO keeps no security state of its own.

**A number that is both staff and customer (D-024).** A vendor staff member can also order groceries from the same phone. No new reply words. A button tap carries its id, and a one-tap link names its order and action, so neither is ever ambiguous. A short form from such a number must name the order (`YES D4821`, `READY D4821`). A bare yes (YES, OUI) only ever answers that person's own customer summary, except as the answer to the question below. A message clearly about the store goes to the vendor-mode agent (§14); one clearly about their own shopping is an ordinary customer conversation. When the meaning is not clear from context (for example a bare yes with no customer summary waiting while a store order is pending), Dovo asks a one-line question with one button ("Is that for store order D4821?", `vendor.which_do_you_mean`) instead of guessing. A yes / oui (or its button) as the very next message from that number, within 10 minutes and with no customer summary sent since the question, answers it: the original message is applied to that store order, through the vendor tools as usual. A no / non, anything else, or a customer summary sent in between falls back to the customer conversation.

**Staff phones (vendor-service).** A staff member adds their mobile in the dashboard while signed in with 2FA; auth-security texts an OTP to that phone (`startOtp`, purpose `vendor_staff_phone`); entering it in the dashboard sets `phone_verified`. A verified number belongs to one person. One person may be staff at two vendors (D-059); then a vendor-mode action from their number needs an order ref when it is unclear which store it is for (§14, "Ask, don't guess"). An action with no order (PAUSE, RESUME, an item out of stock) cannot carry an order ref, so then Dovo asks which store (§14, "Ask, don't guess"; D-059) [CONFIRM]. Verify again when the number changes, after 90 days without a command, and after a staff-phone freeze (§18). Removing a staff member or their number voids their open actions and one-tap links at once.

**Who gets which message.**
- New order or booking: the on-duty list of the order's location (dashboard, Notification settings). Default: the owner and that location's managers (D-059); other staff opt in. Each recipient gets their own action record. A reminder goes to the same list at half the accept time. New-order alerts ignore quiet hours while the location is open.
- Security messages (wrong pickup codes, a step-up hour, store paused or resumed, payout account changed): the owner and the staff member whose number is involved, plus a review item for Hey Dovo staff when a step-up hour starts.
- One-tap links: only to the staff phone the action is for (§8, §14). No step-up code is sent any more (D-074).
- Payouts and statements: owner. Document expiry: owner and managers.

**WhatsApp.** Outside the 24-hour window a vendor alert must be an approved template (services/messaging-gateway/CLAUDE.md lists them); inside it, an interactive message. A Decline tap is followed by a short reason list (Out of stock / Too busy / Closing soon / Other).

## 18. Blocks, "this wasn't me" and staff review (auth-security-service, admin-service)
auth-security owns every block on spending or commands, so there is one place to see them and one way to lift them.

| Block | Set when | What it stops | How it ends |
|-------|----------|---------------|-------------|
| LOCKED | 5 wrong PINs | wallet approvals (paying by link still works, D-076) | the owner: a PIN reset (§7: the passkey or an emailed code; with neither, support first, D-076) |
| RESET_REQUIRED | the PIN was exposed in chat (§15) | wallet approvals (paying by link still works, D-076) | the owner: a PIN reset (§7, D-076) |
| PIN-reset cooldown | any PIN reset (§7) | wallet approvals above `pinResetCooldownCents` ($50) in total | after `pinResetCooldownHours` (24 hours). Staff cannot shorten it |
| Inactive reset (`inactive_reset`) | a PIN reset after 90+ days without activity (§7, docs/AUTH.md §2) | all wallet approvals | support lifts it from its review item after the identity check |
| SIM-change block | the number lookup reports a recent SIM change or port (§7) | all wallet approvals | after 72 hours it ends by itself if there are no other risk signals (D-059) [CONFIRM which signals count; read so far: any open risk signal or review item other than the SIM change's own]; with other risk signals it stays until staff lift it. When it ends, the PIN-reset cooldown follows (the $50 cap for 24 hours, D-060), and the first spend needs OTP + PIN (§7, D-059). Staff may lift it earlier after the identity check [CONFIRM] |
| Frozen | the owner says "That wasn't me" (the alert's link, or a button whose tap reaches our code, D-074); staff, for fraud; a chargeback (§21: a disputed top-up larger than the balance, or a lost one, as before D-059) [CONFIRM] | wallet spending (open PIN and payment links are voided at once), PIN reset, address and profile changes, new Muse links. New orders by payment link still work | a "That wasn't me" freeze: the owner, by secure link + OTP + PIN, with no staff (D-059) (not while a PIN-reset cooldown or a SIM-change block is active: then staff only; whether it also needs the passkey or emailed code, and how a customer without a PIN unfreezes, are open [CONFIRM D-076]), or staff after the identity check, two staff members (the rule before D-059) [CONFIRM]. A fraud freeze set by staff: one staff member, with a reason, after the identity check; two if the account has open fraud or chargeback flags (D-059). A freeze after a chargeback (§21): staff only, after the identity check, two staff members [CONFIRM] |
| Chargeback pause | the account's first chargeback (§21) | top-ups and ordering | pending a support review (D-059) [CONFIRM which review ends it and how: the `chargeback` review item is finance's evidence item]; a chargeback confirmed as fraudulent closes the account instead (§21, D-059) |
| Step-up hour | unusual plain-text activity from a vendor number (§14) | every vendor action from that number outside the vendor portal (D-074 item 4): texts and button taps, and, as read so far, the one-tap links sent to it (§14) [CONFIRM] | after 1 hour; staff may lift it earlier |
| Staff phone frozen | a vendor says "this wasn't me" (the alert's link or button, below) | every text command from that number | the staff member verifies the phone again in the dashboard, or staff lift it |

The coded-command lock (5 wrong reply codes, or 3 wrong step-up codes) is gone: no reply or step-up code is typed any more (D-074).

**"This wasn't me."** Messages about a security-relevant change give the person a way to say it was not them: PIN changed, a new device or number change, an unusual payment attempt, a Muse client linked, store paused or resumed by text, payout account changed (the coded-command lock, also on this list before, is gone, D-074). For customers the message is a plain "Was this you?" (`security.was_this_you`, docs/CONVERSATION.md §6).
- Every alert carries a link to a secure page with one button (link purpose `not_me`, valid 72 hours, single use), and so does its email copy (D-074). The link proves they hold the phone or the mailbox, and it can only freeze, never unlock. On WhatsApp and RCS the alert also has buttons "Yes, it was me" / "That wasn't me", whose ids carry the alert id; a button counts where its tap reaches our code with its id [Q6].
- No alert code is typed any more (D-074 replaces D-025's and D-035's "not me 4F9"; `config.codeMaxTries.notMe` goes with it, a contract change at step 6). A typed "that wasn't me", or a request for the link, makes our code text the alert's link again (`report_not_me`, D-078 rule 7; to add in packages/contracts at step 1, with the owner's OK; its cap, and whether the resent link voids the earlier one, are open, §8 [CONFIRM]); the tap on the page is what freezes. A faked SMS cannot freeze somebody else: the link goes only to the real phone.
- "Yes, it was me" never unlocks anything on its own: at most it continues to the secure link + OTP or PIN step (D-025). "That wasn't me" (the page's button, or a chat button that reaches our code) always acts at once.
- Customer: the account is Frozen at once, open PIN and payment links and approvals are voided, the conversation is handed to staff, a `not_me` review item is opened, and the customer is told (`security.frozen`). The owner can unfreeze it themselves on a secure link (purpose `unfreeze`) with an OTP and then their PIN (`security.unfrozen`), with no staff (D-059), except while a PIN-reset cooldown or a SIM-change block is active on the account: after a SIM swap the link, the OTP and the new PIN can all be the attacker's, so then only staff can lift it. Staff can always lift it (two staff members, below). Whether the unfreeze link also needs the passkey or emailed code (proposed: yes, since it has the same exposure as a reset), and how a customer without a PIN unfreezes if a PIN is set only with a wallet, are open [CONFIRM D-076] (§7, §10).
- Vendor: that staff phone is frozen, the owner is alerted, and a review item is opened.
- A freeze only makes things stricter, so it needs no PIN. Unfreezing makes things less strict, so it does.

**Review queue (admin-service).** `review_items (id, kind, subject_type, subject_id, opened_by, reason, status open|in_review|resolved, assignee, sla_due_at, resolution, created_at, resolved_at)`. Kinds: `sim_change`, `not_me`, `vendor_command_lock` (since D-074 opened only when a step-up hour starts, §17, as the coded-command lock it was named for is gone; renaming it is a contract change), `exposure_limit`, `chargeback`, `inactive_reset`, `photo_refund_review`, `wallet_close_remainder`, `erasure_overdue`. Default SLA: `not_me` and `sim_change` 4 business hours [CONFIRM]; `chargeback` 3 days before Stripe's evidence deadline. A PIN reset with neither a passkey nor a confirmed email also waits for support (§7, D-076); its review item kind is added in packages/contracts at step 6 (a contract change, asked first).

**Lifting a block.** Staff lift a block from its review item. The request carries the staff member's own session straight to auth-security (`liftBlock`), which verifies the session and role itself, requires a reason and the result of the identity check, writes `security_events` and emits `security.block_lifted`. Lifting a fraud freeze set by staff needs one staff member and a reason, and a second staff member when the account has open fraud or chargeback flags (D-059). Lifting a SIM-change block before its 72 hours, a "That wasn't me" freeze by staff, or a freeze after a chargeback needs a second staff member (§20); for the two freezes this is the rule from before D-059, which D-059 does not change or confirm [CONFIRM]. The PIN-reset cooldown cannot be lifted. The owner's own unfreeze (link + OTP + PIN; only for their own "That wasn't me" freeze, and refused while a PIN-reset cooldown or a SIM-change block is active) also writes `security_events` and emits `security.block_lifted`. Every lift is in the admin audit log, and the owner is told by text and email.

**Identity check** [CONFIRM the list with operations and the lawyer]: things the phone alone cannot prove, for example the amount and card last four digits of the latest top-up, a recent order, and a link sent to the email on file. It is also what a PIN reset with neither a passkey nor a confirmed email waits for (§7, D-076). It needs something a user of the shared Telnyx account cannot read: the name, the saved address and a recent order are all in the message records Telnyx keeps (D-076) [CONFIRM].

## 19. Delivery quotes: validity, re-quote and the absorb cap (delivery-service, order-booking-service)
An Uber Direct quote lives for a short time (about 15 minutes [CONFIRM]); a summary can be confirmed for 30 minutes (§4); and the courier is booked later, when the order is ready (§11, D-060). So the fee is checked three times.
1. **Draft.** Get a quote. Fee shown = quote fee adjusted by `config.deliveryFeeAdjustmentBps` (default 0), rounded half up. Store the quote id and when it expires.
2. **Confirmation** (`requestConfirmation`). If the quote has expired, get a new one. If the new fee shown would be higher than the old one by more than `config.deliveryAbsorbCapCents` (default 500 = $5.00 [CONFIRM]) → `SUMMARY_CHANGED`, and the user gets a new summary with the new fee. Otherwise the fee shown stays.
3. **Booking** (at `order.ready`, D-060). Create the delivery with a fresh quote. The user's fee never changes at this point without a new summary and their consent.
   - Booked fee no more than the fee shown plus the cap → book. The difference goes through `delivery_subsidy_expense` (§3, §6).
   - Over the cap → re-quote every provider once, waiting up to `config.overCapRequoteWaitMinutes` (default 3), since prices move. Now within the cap → book as above.
   - Still over the cap: the platform absorbs up to the cap as usual, and the customer is asked to pay only the part above it. If that part is under `config.deliveryAskMinCents` (default 100 = $1), the platform absorbs it too and books without asking. Otherwise `delivery.over_cap` goes to agent-orchestrator, and our code texts the customer the over-cap link (§8, D-074). Our page shows the extra and three choices, and the choice is made there, never by the model or a chat word (the lone CANCEL below aside):
     - **Pay the extra**: the page shows the summary for the extra; the customer confirms it with the PIN if the wallet pays, or pays by Stripe Checkout (a hold or payment link with `part: delivery_extra`, §6). Then book.
     - **Switch to pickup**: READY → READY_FOR_PICKUP (§5) with a pickup code; the delivery fee is refunded.
     - **Cancel**: full refund; the platform pays the vendor the items subtotal minus the normal commission (§6). Tax on that payment [CONFIRM with accountant]; no tax is charged to the customer. A message that is only CANCEL, END or QUIT, where Telnyx or the carriers treat it as an opt-out, is the opt-out and also chooses this, and Dovo's one confirmation says both (§4, D-060 item 3). Where a lone CANCEL is not an opt-out (§4), it was read as the obvious word choosing this (D-059); with the choice now on the page, whether it still does or only makes our code text the over-cap link again is open [CONFIRM] (§4, D-074).
   - No choice within `config.overCapReplyMinutes` (default 10; D-022 as changed by D-037, confirmed by D-059): book and absorb the whole rise, and alert ops every time (`delivery.absorbed_over_cap`). Except when the rise (the booked fee minus the fee shown) is above `config.deliveryAbsorbMaxCents` (default 1500 = $15): then do not book; cancel with a full refund, pay the vendor for the prepared items as for a cancel, and alert ops, who may book a courier manually.
   - No staff decision, no review item and no staff approval: staff are not in the loop. The customer is never charged more without consent.
- A lower booked fee is kept (§3).
- Booking time (D-060, settling D-041's open point): at launch the courier is booked at `order.ready`, where the one-tap ready link protects it (§14; a reply code before D-074), and the over-cap choices above come after ready (§5). Booking at vendor acceptance, with the pickup time set to the vendor's ready time (D-059), is a post-launch change: it needs first the same protection on an accept (D-060 asked for a reply code; codes are now links, D-074) and a way for the over-cap choices to work at acceptance (§11 step 6); Uber Direct's scheduled pickup matters only then [CONFIRM]. Booking at acceptance would fix the fee earlier, at the risk of courier waiting fees when the vendor is late.

## 20. Who may refund, and the proof it carries (wallet-payments-service, auth-security-service)
A refund always goes back to where the money came from (the user's wallet, or the card that paid) and never exceeds what was held or captured for that order.

| Refund | Decided by | Proof the wallet requires |
|--------|-----------|---------------------------|
| Rule-based (a system refund by policy, no staff approval): a cancellation under §12, vendor decline, auto-cancel, a delivery the courier reports as failed or that never arrived, a refused substitution, missing or wrong items reported with a photo (within the §12 limits), the courier over-cap pickup or cancel (§19) | order-booking | the order ref and a reason kind (an item refund also names the item and the photo). Bounded by the held or captured amount, idempotent per (ref, reason, item) |
| Decided by a person: a dispute outcome, goodwill, a photo refund beyond the §12 limits (after `photo_refund_review`), anything outside the §12 rules | staff | staff approval ids: one up to `config.refundTwoPersonThresholdCents` (default 10000 = $100), two from different staff members above it. A staff member who has already approved `config.refundStaffDailyCapCents` (default 50000 = $500) alone in the last 24 hours needs a second approver for the next refund |

**Staff approvals.** A staff member approves in the admin portal. That request goes through api-gateway straight to auth-security (`approveStaffAction`), which verifies the session itself (a 2FA within the last 10 minutes, role owner, finance or support; docs/AUTH.md §4 and §7, D-032) and records an approval bound to the staff member, the action (`refund`, `lift_block`, `chargeback_evidence`, `close_wallet` for a wallet closed by staff, D-021), the ref and the amount. It is valid for 24 hours and single use. admin-service (or order-booking, for a dispute outcome) passes only the approval ids on. The wallet calls `auth.redeemStaffApprovals(ids, {action, refType, refId, amountCents}, idempotencyKey)`; auth-security says yes only if every id is live, bound to exactly this refund, from different staff members, and enough of them for the amount and for the per-staff daily cap (it counts what each approver has approved alone in the last 24 hours). admin-service never handles a staff session token for an approval, so a fault in admin-service cannot mint one.

## 21. Chargebacks (wallet-payments-service, admin-service)
1. Stripe `charge.dispute.created` → the wallet records the case, emits `chargeback.opened`, and reserves the disputed amount: for a disputed top-up, that much of the user's balance cannot be spent, and if the balance is lower the account is Frozen (§18) [CONFIRM policy: D-059 does not say]. The account's first chargeback also pauses top-ups and ordering pending a support review (the chargeback pause, §18; step 6) [CONFIRM which review ends the pause].
2. admin-service opens a `chargeback` review item, due 3 days before Stripe's evidence deadline.
3. Evidence pack, gathered by admin-service through each owning service's API and stored in R2 (private): the order summary and the user's confirmation; the PIN approval record (approval id and time) or the paid Checkout session; the consent versions (terms, privacy, refunds); when the phone was verified; delivery proof from the courier or the verified pickup code; the redacted conversation excerpt; refunds already given. Only what the case needs.
4. A finance staff member reviews it and submits through `wallet.submitChargebackEvidence({caseId, evidenceKeys, approvalIds})` with one staff approval (§20). The wallet sends it to Stripe.
5. Outcome (`charge.dispute.closed`): won → release the reserve. Lost → post `chargeback_loss`, recover from the reserve where there is a balance, and apply the account policy (step 6); for a lost chargeback that is not confirmed as fraudulent D-059 sets no policy [CONFIRM, for example no more top-ups by card, payment links only].
6. Account policy (D-059): the first chargeback pauses top-ups and ordering pending a support review (step 1) [CONFIRM what ends the pause when the chargeback is not confirmed as fraudulent, and whether later chargebacks pause too]. A chargeback confirmed as fraudulent closes the account, and any remaining balance goes back to the original payment method minus amounts owed (closing a wallet, §6). [CONFIRM: the disputed charge and its reserve are not paid back, so nothing is paid twice, and the closing needs `closeWallet`'s staff approval (§20, D-021; D-059).]

## 22. Deleting a user's data, and keeping nothing too long (every service; user-service coordinates)
**Erasure.** A deletion request or a closed account ends with `user.closed {userId, mode}`. Every service that holds personal data consumes it, erases or anonymises its part, and answers `privacy.erasure_completed {userId, service}`. user-service tracks the answers against the table below and the 30-day deadline. An answer still missing after 7 days opens an `erasure_overdue` review item.

| Service | Erase | Keep, and why |
|---------|-------|---------------|
| user-service | name, addresses, preferences, BSUID links | a tombstone with the user id and closing date; consent records (proof of consent) |
| messaging-gateway | message text, media keys, contact_channels; any of the user's voice conversations still held at Telnyx (`DELETE /ai/conversations/{id}`, D-078 rule 5) | opt-outs as a hash of the number (STOP must keep working); message metadata without text until it ages out |
| agent-orchestrator | Durable Object state, summaries and agent logs for that user | nothing |
| auth-security | PIN hash, passkey public keys and emailed reset codes (D-076), links, OTPs, approvals, actions | security events without personal detail (fraud prevention) |
| order-booking | names and address snapshots, once the dispute and chargeback windows have passed | order, amounts and status history under the user id only (financial records) |
| wallet-payments | nothing personal is stored beyond ids | ledger and payment records (financial records) |
| delivery | drop-off snapshots and courier notes | delivery id, fee, status |
| reviews-disputes | the link between a review and its author (the text stays, shown as from a former customer, unless it holds personal data); dispute messages | dispute outcome |
| notification | log entries, push subscriptions, email address | nothing |
| mcp-connector | linked clients and tokens, revoked at once | nothing |
| analytics | nothing by name: the pseudonym can no longer be linked once user-service erases the user | pseudonymised facts |
| R2 | photos and evidence tied to the user, once the dispute and chargeback windows have passed; evidence from the backup bucket too (D-059) | nothing |

- A legal hold (an open dispute, chargeback or fraud review) overrides retention and pauses erasure of the affected records only (D-059); the user is told [CONFIRM with the lawyer].
- Before closing: a zero wallet balance or `closeWallet` started (§6), and no open orders.
- Outside our systems: ask processors to delete where their terms allow (the Stripe customer; OpenAI, which gets only text for search embeddings, §2, and no conversation, D-077; AI Gateway logs) [CONFIRM each provider's controls]. Telnyx (D-077, D-078; docs/design/telnyx-assistant.md section 6):
  - Voice conversations: each call's conversation is deleted at Telnyx once the call has ended and our masked copy is stored (D-078 rule 5); `user.closed` deletes any left (the table above).
  - Message records (every text both ways, links and one-time codes included) have no delete call: Telnyx's retention is the only control [Q7]. Users of the shared Telnyx account can read them (D-073 item 4).
  - Model requests: what Telnyx keeps of each request and reply, for how long and who can read it is unknown [Q1].
  - The greeting assistant's stored conversations are deleted with it at step 8 (D-077).

**Where it is processed (D-077).** We keep conversations in our own systems in Canada, masked. Each model request carries masked recent turns to Telnyx's inference, whose listed regions are the USA, the EU, Australia and the UAE, none in Canada [Q2]; calls are processed by Telnyx's voice assistant. Before real customers: a privacy assessment naming Telnyx as carrier and AI processor, the model and its region, processing terms, and no training, in writing (Quebec's Law 25) [CONFIRM with the lawyer].

**Retention.** Each service runs a daily job for its own data, and tests it.
- Conversations (message text, media, agent logs, AI Gateway logs if AI Gateway fronts Telnyx inference [CONFIRM, D-077], Durable Object history): 12 months from the message, then deleted.
- At Telnyx: voice conversations deleted after each call (D-078 rule 5); call recording off and transcript retention at the minimum Telnyx allows (D-059) [Q10]; message records and model requests as Telnyx keeps them [Q1, Q7].
- OTPs, used or expired links, and actions: 30 days. Security events: 24 months (D-059).
- Logs and traces (Workers Logs, Logpush, Sentry): 90 days at most. They already hold no secrets and no message bodies.
- Financial records: 7 years. Vendor documents: until 12 months after the vendor closes. Dispute evidence: 24 months [CONFIRM with the lawyer] (D-060). Legal holds override these periods (D-059).
- Backups age out on the provider's schedule; erased data can remain in a backup until then, and the Privacy Policy says so. R2 has no object versioning, so vendor documents and dispute evidence (the `docs` and `evidence` buckets) are copied nightly to a backup bucket whose lifecycle expires each copy at the retention period, and erasure deletes from both (D-059). Vendor documents are kept until 12 months after the vendor closes, and dispute evidence 24 months, so the backup copies of the `evidence` bucket expire then (D-060).

## 23. Masking beyond chat text, and the reply filter
The detection rules and decision table of §15 live in one shared module (packages/sdk `masking`), used at every door a person's words come through. The exposure check (`auth.checkSecretExposure`) may be called by messaging-gateway and mcp-connector-service only.
- **Captions and other text fields.** An image or document caption, a location label, a contact card and any free text on a button reply are masked exactly like a message body.
- **Voice notes** (audio sent in a text conversation, docs/CONVERSATION.md §1): the transcript is masked like a message body before it is stored or reaches the model. Which model transcribes them is undecided, now that OpenAI is used only for search embeddings (D-077) [CONFIRM].
- **Photos.** A photo can show a card or a written PIN. Photos stay in R2 (private) and go to the model only for repairs and order problems; the vision model is told never to read numbers out of a photo, and never to repeat long numbers from images (D-059), and its replies still go through the reply filter (below). No OCR at launch (D-059). Photos need a Telnyx-hosted model with vision; without one, they go to a person (D-078 rule 8).
- **Voice** (step 21; D-077, D-078 rule 3). Calls are answered by a Telnyx voice assistant, with our services as its webhook tools. It hears the caller before our code does, so on calls masking covers only what reaches us. Everything it passes to us, transcript text and tool arguments, is masked in messaging-gateway's voice adapter before it is stored or forwarded. Spoken digits are normalised first, in English and French ("four eight two one", "quatre huit deux un"). A match is handled as in §15.
  - The assistant is instructed never to ask for a PIN, an OTP or a card number. A spoken PIN is not repeated: a no-argument tool (`secret_typed`) makes our code text the change-PIN link (D-075). Whether callers without full attestation get it, and how often, is open (§8) [CONFIRM].
  - A spoken yes only makes our code text the secure link; the page, which shows the summary again, is the explicit YES (D-073 item 2, §4).
  - No pickup code by voice: Dovo never says one on a call, and none is taken by voice (D-078 rule 3).
  - Tool calls count only as docs/design/telnyx-assistant.md section 3.1 says: each signed and deduped, identity only from the signed start webhook, a per-call token, only during that signed call in progress; callers without full STIR/SHAKEN attestation get general answers and "I'll text you" only; customers only at launch (D-078 rule 3).
  - Calls are not recorded; Telnyx-side transcript retention is set to the minimum Telnyx allows (D-059; docs/LAUNCH.md) [Q10], and each call's conversation is deleted at Telnyx once our masked copy is stored (D-078 rule 5, §22).
  - **Cards on a call (D-050, to revisit at step 21 with real call transcripts).** A card is a whole number as said: 13–19 digits bounded by pauses or separators (spoken digits written whole, typed groups as in text), passing Luhn; never a window inside a longer run, so phone numbers said back to back are not a card and a single phone number never is. With card words in the call, in this turn or an earlier one (card, visa, mastercard, amex, credit, debit, expiry, CVV / carte, crédit), a card is also looked for inside longer runs. The warning is mild (`secret.exposed_warning` with `onCall`: "If that was a card number, please don't share it on calls. I've hidden it."); a card never causes a PIN reset.
  - The reply filter below does not see the voice assistant's spoken replies (D-073; D-059 item 9's note).
- **Meta Muse** (step 22). Every string argument of every tool call is masked in mcp-connector before it is logged or passed on. The sender is the linked user. mcp-connector uses the same shared module (packages/sdk masking and the sealed re-check, no second implementation), the same hide-and-warn rules, the same encrypted re-check queue and the same daily check limit per customer. The warning goes back in the MCP tool response; when a hidden number may be the PIN, it also says the message may be kept by Meta, so the customer should change their PIN with the link Dovo sends (to their own phone: links never go to Muse, §24) (D-052; which outcomes send a link is [CONFIRM] there).

**Reply filter (agent-orchestrator).** It applies to model-written text only; templates are code and are not filtered. It has to stop a leaked secret without breaking ordinary numbers. Every model reply to a text passes it before sending (D-059 item 9, restored for texts by D-077); until step 8, the greeting assistant's replies on the staging number do not, and on calls the voice assistant's do not (above).
- Build an allow-set for the turn: digits found in the user's own messages that passed §15 as ordinary numbers, in tool results (addresses, refs, totals, times, distances) and in the user's saved profile.
- Always allowed by shape: money (`$34.47`, `34,47 $`), times and dates, order refs (a letter, then digits), quantities with a unit (`500 g`, `2 x`), and Hey Dovo's own number.
- A standalone run of 4 to 8 digits passes only if it is in the allow-set or has an allowed shape. Digits right after a secret word (pin, nip, otp, code, password) are blocked whatever they are.
- Other phone numbers, third-party emails and URLs off the allow-list stay blocked.
- On a block: regenerate once, telling the model what was removed. Blocked again → send `error.generic` and offer a human. Never send a reply with a hole in it.
- Blocks from several different numbers flip the kill switch (D-075; docs/design/telnyx-assistant.md section 3.3), so one number cannot switch Dovo off. The threshold, and whether only verified numbers count (cheap numbers could otherwise trip it), are open [CONFIRM].

So "Deliver to 1250 Main St, unit 4821?" passes, and "your PIN is 4821" never does.

## 24. Linking Meta Muse (mcp-connector-service, auth-security-service, secure-pages)
- Linking happens on our secure page, never inside Muse: phone OTP, then the wallet PIN. Both are needed, so a stolen code alone cannot link an account. A user with no PIN yet finishes onboarding first (if a PIN becomes optional without a wallet, how such a user links is open, §10 [CONFIRM D-076]).
- No linking while the account is LOCKED, RESET_REQUIRED, Frozen, under a SIM-change or inactive-reset block, or inside the 24 hours after a PIN reset.
- When a client is linked, the owner is told by text and email, with "Was this you?" (`security.was_this_you`, §18). For the first 24 hours, wallet approvals started from that client count against the same $50 cap as after a PIN reset.
- Tokens: short-lived access tokens, rotating refresh tokens, scopes `read` (search, track, balance) and `order` (drafts, confirm, cancel, top-up). Unused for 90 days → revoked. The owner can list and unlink clients on a secure page, or by texting UNLINK.
- Links never go to Muse. `confirm_order`, `confirm_booking` and `create_topup_link` make Dovo text the PIN, payment or top-up link to the owner's own phone, and return only a status ("I sent a confirmation link to the phone ending in 21. It expires in 10 minutes."). The secure page shows the summary again; approving there with the PIN, or paying (our summary page, then Stripe Checkout, §8, D-074), is the explicit YES of golden rule 8, as on every channel (§4). A "yes" given inside Muse is never consent on its own.
- `cancel` from Muse: a cancellation with a full refund can be confirmed in Muse. One that would cost the customer money is confirmed through a texted link.

