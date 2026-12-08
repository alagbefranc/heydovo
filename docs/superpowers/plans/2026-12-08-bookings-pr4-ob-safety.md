# Order-booking A: bookings' lifecycle safety (Task 3 PR 4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Execution chosen: **Native** (one session, then one review of the branch).

**Goal:** a paid trades booking can no longer share its slot with another, outlive its card authorisation, keep money for a booking that ended, or keep the customer's data after erasure; a free cancel works; nothing a PIN approved for another purpose moves money.

**Architecture:** everything stays in `services/order-booking-service` (src/bookings.ts gains the booking's money and slot steps; src/jobs.ts, src/orders.ts `cancel`, src/privacy.ts and src/events.ts call them). Money steps reuse the orders' `Settlement` pattern (decided under the row lock, taken by the wallet after commit, retried by the sweep). Vendor-service is reached only through the existing `holdSlot`/`releaseSlot` RPCs. No contract change, no migration (0033/0039 columns: `slot_id`, `settlements`, `erase_after`).

**Tech Stack:** TypeScript, Cloudflare Workers, Postgres (Hyperdrive), Vitest (unit, test/pg, test/bindings with real Workers).

**Spec:** docs/superpowers/specs/2026-12-08-trades-bookings-design.md (order of work item 4, "order-booking A, lifecycle safety"), D-165, D-166, D-169, D-170, D-171 (and its "Review of PR #133"), docs/PENDING.md Task 3 items F1, F2, F8, PR 3b L4.

## Global Constraints
- Golden rules 7, 8, 9, 11: only the wallet moves money; every booking step carries an idempotency key; integer cents; UTC.
- D-165's hold deadline for orders unchanged (`HOLD_CANCEL_AFTER_MS` = 6 days).
- No contract change, no migration. If one is needed: stop and report.
- `releaseSlot` always with `bookingId`, only under the booking's row lock; its NOT_FOUND is benign.
- A customer's late cancel is never done in chat (D-166 item 17, D-169 item 8).
- Points never on bookings (D-166 item 12): no booking capture in this PR.

## Review Focus
1. A payment that arrives after the slot went to another booking: the booking is not BOOKED, the money goes back, the customer's booking is cancelled (not left AWAITING_PAYMENT).
2. A second YES after a failed mint: the hold is taken again under a new key (extended), never a replay of the first hold's answer.
3. vendor-service down during the payment's slot check: nothing changes, the event is retried (no refund, no BOOKED).
4. A booking charged at once (slot more than 5 days out) is never ended by the hold deadline before its slot.
5. A `pin.verified` naming `final_price` or `late_cancel` (or another purpose) for an order, with the order's own amount and hash: no hold.

---

### Task 1: The booking row carries its slot, money steps and erasure date

**Files:** Modify `src/store.ts` (BookingRow), `src/db.ts` (BookingRecord, BOOKING_SAVE_SQL, OPEN_BOOKINGS_SQL, USER_BOOKINGS_SQL replaces USER_HAS_BOOKINGS_SQL, BOOKINGS_TO_ERASE_SQL), `test/memory-store.ts`, `infra/db/tests/33_bookings.sql` (statements verbatim), `test/db.test.ts` (count).

**Interfaces — Produces:** `BookingRow.slotId?: string`, `BookingRow.settlements: Settlement[]`, `BookingRow.eraseAfter?: Date`; `Tx.userBookings(userId): Promise<BookingRow[]>` (replaces `userHasBookings`); `Tx.bookingsToErase(at: Date, limit: number): Promise<BookingRow[]>`; `openBookings` returns every booking the sweep has work on (open states through DONE, or a money step not taken).

- [ ] test/pg/bookings.pg.test.ts: save and read back `slotId`, `settlements`, `eraseAfter`, an erased snapshot (address, notes, photo keys cleared); `openBookings` lists a BOOKED booking and a CANCELLED one with a pending step, not a CANCELLED one without. Fails: columns not written.
- [ ] Implement; pgTAP 33 runs each new statement as svc_orders_app.

### Task 2: The slot hold per YES (F1), stored, and released under the lock (F8)

**Files:** `src/bookings.ts` (`requestBookingConfirmation`, new `releaseBookingSlot(tx, deps, booking, correlationId)`), `src/jobs.ts` (`expireBookings`), `test/helpers.ts` (a stateful slot fake: `control.slot`), new `test/bookings.test.ts`.

- [ ] Tests: two YES on one draft (the first mint UNAVAILABLE) send two different `holdSlot` keys, both naming the booking; the AWAITING_PAYMENT booking keeps the slot id; the sweep's EXPIRED calls `releaseSlot({slotId, bookingId})` once and a NOT_FOUND answer still expires it; vendor-service UNAVAILABLE leaves the booking unexpired for the next sweep; the link-expired path (`SUMMARY_CHANGED`) releases too.
- [ ] Key: `${booking.id}:slot:${uuidv7(now)}` per YES. Release key: `${booking.id}:release`.

### Task 3: The slot checked before BOOKED; money for an ended booking given back

**Files:** `src/bookings.ts` (`bookingPaid`, new `settleBooking(deps, bookingId, correlationId)`), `src/jobs.ts` (settle pending steps), `src/settle.ts` (export `refusedForGood`).

- [ ] Tests: a payment whose slot vendor-service now gives another booking (`SLOT_TAKEN`): CANCELLED (reason `slot_unavailable`), one refund of the total (`auto_cancelled`), `booking.cancelled` (by system, refund = total, late false), no `booking.confirmed`; vendor-service UNAVAILABLE: still AWAITING_PAYMENT, the event fails (retried); the slot held: BOOKED as before. Removing the check makes the first test fail.
- [ ] A matching payment for an EXPIRED/CANCELLED/FAILED booking: one refund (`customer_cancelled`, "payment after the booking closed"), payment.succeeded and hold.created together refund once.
- [ ] The check is `holdSlot` with the booking's id and a fresh key, under the booking lock: the same booking's hold (lapsed or not) or a free slot answers held; another's is SLOT_TAKEN; a started slot VALIDATION_FAILED; NOT_FOUND / VENDOR_CLOSED: not held.

### Task 4: `cancel` for bookings (§12, D-166 items 6, 16, 17, 19)

**Files:** `src/orders.ts` (`cancel` falls through to `cancelBooking` for a booking id), `src/bookings.ts` (`cancelBooking`).

- [ ] Tests: before payment: CANCELLED, nothing back, slot released; BOOKED ≥ 24 h before the slot (user): CANCELLED, full refund, `booking.cancelled`, slot released; BOOKED under 24 h before a slot booked further ahead (user): preview `{refundCents: 0, keptCents: total}`, confirm INVALID_TRANSITION, nothing changed; a same-day booking (drafted under 24 h before its slot) in BOOKED: free; staff or system: full refund at any time; vendor: VENDOR_CANCELLED, full refund; other states INVALID_TRANSITION.

### Task 5: D-165's hold deadline for bookings

**Files:** `src/bookings.ts` (`bookingDeadline`), `src/jobs.ts`.

- [ ] Tests: a BOOKED booking whose slot ends within 5 days of its BOOKED time, 6 days after BOOKED: CANCELLED (reason `hold_deadline`), full refund (`auto_cancelled`), `booking.cancelled` (by system), slot released; a minute before: unchanged; a booking whose slot ends more than 5 days after BOOKED: never ended.

### Task 6: Erasure (§22)

**Files:** `src/privacy.ts`.

- [ ] Tests: `user.closed` sets every booking's `eraseAfter`; the retention erases a closed booking's address, notes and photo keys once 120 days have passed and answers `privacy.erasure_completed` when no order or booking snapshot is left; an open booking is deferred.

### Task 7: `pin.verified` only for its purpose (PR 3b L4, D-169 item 11)

**Files:** `src/events.ts`.

- [ ] Tests: an order's `pin.verified` with `purpose` `final_price` or `late_cancel` and the order's own amount and hash places no hold; absent or `pin_approve` still does. A booking's is dropped whatever its purpose (no booking PIN path until C).

### Task 8: Docs, decision, verification

- [ ] services/order-booking-service/CLAUDE.md, docs/PENDING.md (tick F1, F8, PR 4 `bookingId`; F2 updated), docs/DECISIONS.md D-173 (readings), `pnpm check`, `sh scripts/test-pg.sh`.
