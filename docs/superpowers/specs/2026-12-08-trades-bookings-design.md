# Trades bookings, start to finish (Task 3) — design

Decisions: D-166 (the owner's answers), D-125 item 2 (booking pages), D-165 (hold deadline), D-089, D-152.

## Why
A customer can book and pay a call-out today, but the booking stops at BOOKED: the pro cannot move it on, no final price can be sent or approved, nothing is charged at the end, a booking cannot be cancelled, and a paid slot becomes sellable again after its 30-minute hold. Bookings are half of the product (trades from vendors on our platform).

## Goal
Customer texts for a pro → picks a slot → YES → pays the call-out (saved card + PIN, or link) → pro on the way → started → final price → customer approves on a page (PIN if higher) → charged → done, receipt. Cancellations, no-shows and declines follow D-166.

## Non-goals (own tasks later)
Vendor mode by text; the vendor portal (step 18) and slot/staff editing; calendar sync; tips (D-124); points on bookings; production launch of the off-session charge before the lawyer confirms the wording.

## Anti-goals
A charge above what the customer approved without a new YES (and PIN when higher). A slot sold twice. A booking that outlives its card authorisation unnoticed. Staging-only shortcuts reaching production.

## Approaches
- **A. Extend what exists (chosen, D-166 item 15).** Bookings already live in order-booking beside orders and share the hold, PIN, link and tracking code; add the missing steps there, one folder per PR.
- **B. A separate bookings service.** Rejected: duplicates payment, PIN, link and tracking plumbing, adds a boundary, and loses D-152 to D-165's fixes.
- **C. Safety fixes first, then pause.** Same work as A split in two; the owner chose to build it all.

## Approach chosen
Extend what exists (order-booking's booking table and state machine, the wallet's holds and off-session charge, the secure pages, the agent's updates), one folder per PR, contracts first, each migration in its own PR before its code, new behaviour behind flags (`BOOKINGS_LIFECYCLE_ENABLED`, `BOOKING_FINAL_QUOTE_ENABLED`; off at the top level, on for staging). Waiting for the vendor portal was also rejected: it leaves the double-sold slot live; the staging auto-advance covers the pro's side.

## Order of work (one PR each)
1. **contracts:** D-166 items 14, 17, 18 and 22 (`releaseSlot` with the booking; no DONE from the vendor door): vendor-service as consumer, the final extra part and difference link, the templates, NO_SHOW details, the customer's approve/decline method and page read, link purposes for the final-price and late-cancel pages, and the D-125 item 2 page fields; fixtures, REVIEW.md, lock.
2. **migrations, each its own PR before its code:** `orders.bookings` (slot id, ETA, final-quote and revision columns, agreement marker); `authsec.secure_links` purpose check widened for the final-price and late-cancel purposes (before 3b); the wallet `part` check widened for the final extra (before 6).
3. **vendor-service:** consumes booking.confirmed / cancelled / no_show (its queue consumer and dead-letter queue, the binding allow-list); a booked slot is never re-held; `releaseSlot` frees only the named booking's slot; the hold outlasts the pay link, and the PIN-approve link, by 5 minutes (item 20). **Order-booking's `TO_VENDOR_SERVICE` producer binding must deploy before or with any order-booking build on the new contract**: its publisher holds every event whose named consumers are not all bound (publisher.ts `routes()`), which would stop the booking texts too.
3b. **auth-security:** mints the final-price and late-cancel page links (item 17, 18).
4. **order-booking A, lifecycle safety:** store the slot id, release it on expiry/failure/cancel; cancel for bookings with the §12 amounts (same-day free until the pro sets off, item 16; a paid cancel only through the late-cancel page); refund a payment that arrives for an ended booking; D-165's hold deadline for bookings; erasure.
5. **order-booking B, the pro's steps:** on the way / started / no-show through the vendor door; the staging auto-advance for the seed plumber.
6. **wallet:** the final part and the difference link; no points earned on booking captures (`earnPoints` skips `refType: booking`); declined off-session charge → pay link + ops alert, vendor paid on collection.
7. **order-booking C, money at the end:** PIN-paid bookings; final quote → approve, or decline → one revised price (item 21) → capture with splits → COMPLETED; a reminder, then at 24 hours (or D-165's hold deadline, whichever first) capture the approved call-out, complete, alert staff (item 19).
8. **api-gateway:** routes for the booking pages.
9. **secure-pages:** call-out approval, on-the-way, final-price (Approve/Decline) and late-cancel pages (Refero first, screenshots to the owner before merge).
10. **agent-orchestrator:** the new updates (started, final price, done) and cancel for bookings.

## How each PR is built
The four discipline skills (test-driven-development, systematic-debugging, verification-before-completion, receiving-code-review): failing real tests first (D-126: real Postgres, Workers, Stripe test mode), root cause before any fix, `pnpm check` and the folder's suites run and read before any claim, one Fable review per PR (D-163; Opus for docs-only), each finding checked against the code. Merge only on all-green CI; confirm the staging deploy.

## Settled by Claude (the owner can overrule)
- A saved-card customer with a higher final price: a second on-session PIN hold for the extra (the approved final-extra part).
- No points earned on booking captures (item 12): the wallet's `earnPoints` must skip `refType: booking`.
- DONE follows automatically once the final price is approved and charged.
- "Higher" compares the final price against the total already approved.

## Left to the builder
Exact column and method names, the auto-advance timings, page layout (after Refero research and the owner's look at screenshots).
