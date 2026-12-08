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

## Approach
One sensible way: extend what exists (order-booking's booking table and state machine, the wallet's holds and off-session charge, the secure pages, the agent's updates), one folder per PR, contracts first, each migration in its own PR before its code, new behaviour behind flags (`BOOKINGS_LIFECYCLE_ENABLED`, `BOOKING_FINAL_QUOTE_ENABLED`; off at the top level, on for staging). Alternatives rejected: a separate bookings service (a new boundary and duplicated payment plumbing for no gain); waiting for the vendor portal (leaves the double-sold slot live and nothing testable; the staging auto-advance covers the pro's side).

## Order of work (one PR each)
1. **contracts:** D-166 item 14 changes and the D-125 item 2 page fields; fixtures, REVIEW.md, lock.
2. **migration:** `orders.bookings` gains slot id, ETA, final-quote columns, agreement marker (db-staging run before any code).
3. **vendor-service:** consumes booking.confirmed / cancelled / no_show; a booked slot is never re-held. Deploys before order-booking publishes to it.
4. **order-booking A, lifecycle safety:** store the slot id, release it on expiry/failure/cancel; cancel for bookings with the §12 amounts; refund a payment that arrives for an ended booking; D-165's hold deadline for bookings; erasure.
5. **order-booking B, the pro's steps:** on the way / started / no-show through the vendor door; the staging auto-advance for the seed plumber.
6. **wallet:** the final part and the difference link; declined off-session charge → pay link + ops alert, vendor paid on collection.
7. **order-booking C, money at the end:** PIN-paid bookings; final quote → approval → capture with splits → COMPLETED; reminder and 24 h staff review.
8. **api-gateway:** routes for the booking pages.
9. **secure-pages:** call-out approval, on-the-way and final-price pages (Refero first, screenshots to the owner before merge).
10. **agent-orchestrator:** the new updates (started, final price, done) and cancel for bookings.

## How each PR is built
The four discipline skills (test-driven-development, systematic-debugging, verification-before-completion, receiving-code-review): failing real tests first (D-126: real Postgres, Workers, Stripe test mode), root cause before any fix, `pnpm check` and the folder's suites run and read before any claim, one Fable review per PR (D-163; Opus for docs-only), each finding checked against the code. Merge only on all-green CI; confirm the staging deploy.

## Left to the builder
Exact column and method names, the auto-advance timings, page layout (after Refero research and the owner's look at screenshots).
