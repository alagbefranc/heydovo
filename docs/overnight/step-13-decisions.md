# Step 13 (order-booking-service): choices taken in the overnight run (2026-12-03 to 2026-12-04)

The owner's standing instruction for the unattended run: at each owner-decision point take the option marked Recommended and record it here. Nothing below is in docs/DECISIONS.md yet; each needs the owner's OK in the morning. Branch `claude/step-13-order-booking`, migration 0029.

## 1. Scope of tonight's build: product orders first, trades bookings later
- **Question:** step 13 covers product orders and trades bookings. Both in one night?
- **Options:** (a) orders and bookings both partly; (b) orders end to end with every "Done when" item on orders, bookings as the next slice. **Recommended: (b).**
- **Chosen:** (b). `createBookingDraft`, `requestBookingConfirmation`, `updateBookingStatus`, `submitFinalQuote` and `listVendorBookings` are not built (src/handlers.ts excludes them; no entrypoint exposes them). The booking state machine is written and tested (src/machine.ts) so the next slice starts from it.
- **Why:** the over-cap, pickup-code, split-payment and refund rules are on orders and are where money goes wrong; the booking final-quote path needs its own contract reading (how the customer approves a higher final quote).

## 2. `OrderWorkflow` as a minute sweep instead of Cloudflare Workflows
- **Question:** CLAUDE.md names Cloudflare Workflows. The timeouts (summary expiry, unpaid link, acceptance deadline, pending courier booking, over-cap reply window) and wallet retries need a durable runner.
- **Options:** (a) a Cloudflare Workflow per order (a new binding and resource); (b) the minute cron sweeping open orders, each step re-checked under the order's row lock. **Recommended: (b)** for now.
- **Chosen:** (b), src/jobs.ts, as an interim only (the review: CLAUDE.md and ARCHITECTURE name Workflows; this needs the owner). After the review the sweep pages through every open order (finding 8), retries a courier booking after an over-cap decision (finding 2) and has the unclaimed timeout (finding 7). No cloud resource is created; the same transitions would move into a Workflow later without changing the state machine.
- **Why:** creating cloud resources is out of bounds tonight; the sweep is idempotent (each step re-checks the state under the lock, wallet steps carry keys).

## 3. State machine readings (docs/ALGORITHMS.md §5)
- **Chosen:** an accept moves CONFIRMED → ACCEPTED → PREPARING at once (an accept starts the preparing); a delivery order sent to pickup by the over-cap choice (READY → READY_FOR_PICKUP, §19) then follows the pickup machine; a booking can end `CANCELLED_LATE`, `VENDOR_CANCELLED` or `NO_SHOW` once the vendor is on the way, and `CANCELLED_LATE` while the final quote waits (removed by D-185: no cancel once the work started).
- **Why:** the narrowest reading consistent with §5, §12 and §19; every other move is INVALID_TRANSITION and tested.

## 4. Wallet, auth, catalogue, delivery, vendor and user calls: typed clients, stand-ins in the deployed Worker
- **Question:** those services are not merged on this branch.
- **Chosen:** every call goes through the packages/sdk typed client of the existing contract (no contract change). Tests use the sdk's typed fakes. The deployed Worker binds nothing yet and fails closed: every method answers UNAVAILABLE (src/index.ts), tax rates are a stand-in that refuses (no draft is priced without them), the Vault answers "no saved card" (every order by payment link). No allow-list row is added.
- **Why:** golden rule 7 (only wallet-payments moves money) and "Building against things that do not exist yet" (docs/BUILD_PLAN.md).

## 5. "Has a saved card" has no contract method
- **Question:** the payment plan (D-089 item 4) needs to know if the customer has a card in the Vault; wallet's contract has no such read.
- **Options:** (a) add a wallet method now (a contract change in another service's area); (b) a `Vault` dependency here, stand-in "no", the method added with wallet's step. **Recommended: (b).**
- **Chosen:** (b). Fails toward a payment link, never toward charging a card.

## 6. Tax on items: the vendor remits until the accountant answers
- **Chosen:** item tax goes to the vendor in the capture splits (src/settle.ts), as §3 reads today; the marketplace-facilitator question stays [CONFIRM with the accountant]. Tax rates are config per province, never hard-coded.

## 7. Erasure on `user.closed` and the retention sweep (§22)
- **Question:** §22 erases order-booking's names and address snapshots "once the dispute and chargeback windows have passed", which can be after user-service's 30-day deadline. When is `privacy.erasure_completed` answered, and how long are the windows?
- **Options:** (a) answer only once every snapshot is gone (months later; user-service's overdue item would fire); (b) answer at once, after marking every order of the user with `erase_after`, and let the sweep erase each drop-off snapshot when its order is closed and its windows have passed. **Recommended: (b).**
- **Revised after the review (2026-12-04): (a).** Answering at once made user-service record an erasure that had not happened (the drop-off snapshots stay 120+ days). `privacy.erasure_completed` is now answered only once no drop-off snapshot of the user is left: at once when there is none, otherwise by the sweep that erases the last one. user-service's `erasure_overdue` item will open after 7 days for a user with a recent delivery order; that is true and visible, where (b) was silent. The conflict between §22's table ("once the windows have passed") and the 30-day deadline is for the owner (golden rule 12).
- **Originally chosen:** (b), src/privacy.ts. Windows: 120 days after the order's last change and after the closing (`ERASE_AFTER_DAYS`; the longest card-network chargeback window) [CONFIRM with the lawyer]. What stays (order, amounts, status history under the user id) is the financial record §22 keeps.
- **Also chosen:** keyed answers (`orders.idempotency`) are deleted after 30 days (§22's period for used or expired links: a `requestConfirmation` answer holds the PIN or pay link). The sweep runs every minute, bounded (200 orders, 1000 keys), so no separate daily job.
- **Why:** an answer at once is true for what §22 asks to erase now; the rest is kept under §22's own exception and erased with no further step.

## 8. Over-cap page routes, `messaging.opted_out` and `quote.accepted`
- **Chosen:** not built. The over-cap page's routes are a contract change marked [CONFIRM] in CLAUDE.md (D-074); `messaging.opted_out` lists this service as a consumer, but carries only the phone number while orders hold user ids, so cancelling the open over-cap order needs a user-service lookup by number that has no contract method (D-112); `quote.accepted` belongs to bookings (choice 1). The customer's choice is reachable through `chooseOverCapOption` and `requestExtraConfirmation`, which exist in the contract.
- **Why:** contract changes beyond additive need for this step are out of bounds tonight.

## 9. No new dependency
- The service's package.json takes the same exact versions the other services already pin (zod, wrangler, vitest, the Workers Vitest pool, workers-types) and the workspace packages; nothing new enters the lockfile beyond those links.

## Review of 2026-12-04 (independent review, every finding checked against the code)
Verified and fixed, test-first (test/review.test.ts unless noted):
- **H1 link-paid orders never captured:** correct. `hold.created` is now consumed (it lists this service as consumer): its hold id is recorded as the order's `holdId` (or the extra's `extraHoldId`) and captured at completion; a capture whose link hold is not reported yet waits for it. A cancellation after accept on a link order refunds the rest and captures the kept part. Migration 0029's `orders_paid_once` check is removed (a link-paid order now has its hold).
- **H2 failed booking after an over-cap decision strands the order:** correct. Paying the extra or absorbing it sets `courierPending`, and the sweep books the agreed quote until it succeeds.
- **H3 paid extra not returned on delivery failure:** correct. The extra's card hold is released or its link payment refunded (`giveBackExtra`), also on any other cancellation.
- **H4 extra paid after the choice closed is kept:** correct. The closed choice is kept on the order (not cleared on the pickup switch), and an extra paid after it closed is refunded or released. A link payment that matches nothing is logged as an error for ops (never kept silently, never guessed at).
- **M5 RLS refuses the code's own writes:** correct (the in-memory store now enforces 0029's `status_events_insert`, which reproduced it). The late reply's auto-cancel runs in its own system transaction; a hand-over completes as the vendor's change. pgTAP: a vendor cannot record a change as the system.
- **M6 `cancel` trusts `by`:** correct. `by` is pinned per door (agent and Muse: `user`; admin: `staff`), else VALIDATION_FAILED. The missing owner check (`userId` on `cancel`) is a contract change: **for the owner**.
- **M7 no UNCLAIMED timeout:** correct; built (decision 11).
- **M8 sweep starvation:** correct. The sweep pages through open orders by id, 200 at a time, up to 25 pages a minute, and logs an error past that.
- **M9 booking key and cap:** correct. The quote being booked is stored (`booking_quote_id`) and every retry books it under `{orderId}:book:{quoteId}`; an expired quote leads to the full decision again (decision 13).
- **M10 "Done when" not met:** correct; not fixable tonight. Step 13 stays open: bookings, BookingWorkflow, the final-quote path and the Postgres store.
- Lows fixed: the dispute's approval ids go straight to the wallet and are never stored; `dispute.resolved` without approvals is logged as an error; the pickup-code try counter stops at 100 (0029's check); a cancelled pickup order drops its code hash (it broke `orders_pickup_code`); `saveOrder` documented as never setting `updatedAt`.
- Lows left open: the substitution answer path and the last refunded item; the pickup-code hash is not keyed with a secret (needs a pepper secret: out of bounds tonight); the re-quote does not wait `overCapRequoteWaitMinutes`; free-text `reason` in status_events and `order.cancelled` is not erased; `ERASE_AFTER_DAYS` is hard-coded; refs are unique forever, not per active period (§16).

## 10. Which hold a `hold.created` is (the event carries no `part`)
- **Options:** (a) a contract change adding `part` to the event; (b) match by order, user and amount: the order's link amount while its hold is unknown, else the open extra's link amount. **Recommended: (b).**
- **Chosen:** (b). The order's payment always comes hours before an extra can exist; a card hold's id is known from `wallet.hold` (its plan has no link amount, so it never matches).

## 11. What an unclaimed pickup order costs (§5 "refund per policy")
- **Options:** (a) §12's rule after accept: the prepared items charged, the rest given back; (b) a full refund and the vendor paid by the platform; (c) a full refund, the vendor not paid. **Recommended: (a)**, the only written policy for a prepared order the customer did not take.
- **Chosen:** (a), after `pickupHoldMinutes` (settings, 120) from ready (or from the over-cap pickup switch). [CONFIRM with the owner and the lawyer.] The one reminder (`order.unclaimed_reminder`) has no event yet: open item; `order.ready` already tells the customer when the hold ends.

## 12. Who may cancel through which door
- **Chosen:** AgentApi and McpApi cancel only with `by: "user"`, AdminApi only with `by: "staff"`. A vendor cancels by declining (before accept). The owner check (`userId`) needs a contract change: for the owner.

## 13. A courier quote that expired at booking
- **Chosen:** before an over-cap decision, the whole decision is taken again (quote, the one re-quote, book, absorb or ask). After one (the extra paid or absorbed), a fresh quote is booked only at or under the agreed quote; above it nothing is booked, ops are told (log error) and the sweep tries a fresh quote each minute. Never an unbounded absorb.

## 14. The sweep's size
- **Chosen:** 200 orders a page, at most 25 pages a minute (5,000 open orders); past that an error log for ops. Replaced by Workflows when the owner decides decision 2.

## 15. The final review's findings (2026-12-04)
- **Two bookings at once:** the quote is claimed under the order's lock (with any below-ask absorb); a caller never overwrites another's `bookingQuoteId` and never asks about the cap while a booking is in flight or done.
- **A step refused for good:** a 4xx answer other than 429 marks the step done and `refused`, logs an error for ops and goes on; an outage, a timeout or a 429 still stops and waits for the sweep. A cancellation's refunds come before the courier's cancel. Chosen over going past every failure, since some steps depend on the one before (a hold made smaller before the kept part is captured).
- **`payment.failed`:** applies only to the order's own link payment (its user, `link`, its amount); its meaning is for wallet-payments' step to pin (docs/PENDING.md).
- **The extra's link wait:** at most `summaryTtlMin` (30) from the YES, whatever the link's expiry.
- **The cron on the stand-in store:** skipped with one warning per isolate until the Postgres store exists.
