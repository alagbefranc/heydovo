# Bookings PR 3c: vendor-service keeps a paid slot — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. **Execution: Native** (one session, the owner's brief of 2026-12-08).

**Goal:** vendor-service consumes `booking.confirmed`, `booking.cancelled` and `booking.no_show` so a paid slot is never sold again, `releaseSlot` frees only the named booking's slot, and a hold outlasts the pay link (and the PIN-approve link) by 5 minutes.

**Architecture:** One contract line (vendor-service added as a consumer of the three events), a queue consumer on vendor-service's own inbox (`heydovo-<env>-vendor-service`, DLQ `-dlq`, batch 10, 4 retries, as user-service) whose handler validates against the contract, dedupes by envelope id (`tx.recordEvent`, existing `vendors.processed_events`) and changes slots in `src/system.ts` as actor `system`. No migration: `vendors.calendar_slots` already has `status free|held|booked` and `booking_id`.

**Tech Stack:** TypeScript, Cloudflare Workers + Queues, Postgres (RLS, `svc_vendor_app`), Vitest (workers pool), pgTAP.

**Spec:** docs/superpowers/specs/2026-12-08-trades-bookings-design.md (order of work item 3); docs/DECISIONS.md D-166 items 11, 14, 20, 22; D-169 item 10; readings logged as D-171.

## Global Constraints
- Only `services/vendor-service`, its pgTAP file `infra/db/tests/25_vendors.sql` (test/db.test.ts requires every `*_SQL` verbatim there), and the one consumer line in `packages/contracts` (+ its test, REVIEW.md, lock, docs/CONTRACTS.md bullet).
- No migration. If one is needed: stop and report.
- Must not merge before order-booking's `TO_VENDOR_SERVICE` (PR #131) is deployed.
- Times UTC; event handling idempotent by envelope id; no PII in logs.

## Review Focus
1. Events arrive out of order (`booking.cancelled` before `booking.confirmed`): the late confirm must not book a freed (or re-held) slot. Test in Task 3.
2. A late `releaseSlot` from booking A after booking B now holds the slot: NOT_FOUND, slot untouched. Test in Task 2.
3. A redelivered event: processed once (`duplicate`). Test in Task 3.
4. A malformed body of a consumed type is retried (DLQ after 4); an unknown type is acked. Test in Task 4.
5. A booked slot is never re-held, by anyone (same booking included). Test in Task 2.

---

### Task 1: Contract line
**Files:** Modify `packages/contracts/src/events/order-booking-service.ts` (restore `slotConsumers = [...bookingConsumers, "vendor-service"]` on the three events), `packages/contracts/test/bookings.test.ts` (assert vendor-service consumes exactly those three booking events), regenerate `REVIEW.md` + `contract.lock.json` (`pnpm --filter @heydovo/contracts review`), docs/CONTRACTS.md bullet says done.
- [ ] Flip the test assertion to `toBe(wanted)`; run `pnpm --filter @heydovo/contracts test` → FAIL on the three events.
- [ ] Add `slotConsumers`; review; test → PASS.

### Task 2: Slots (hold length, releaseSlot by booking, booked never re-held)
**Files:** `src/system.ts` (`holdSlot`, `releaseSlot`), `src/store.ts` (`releaseSlot(id, bookingId?)` → `"released" | "other" `), `src/db.ts` (`SLOT_RELEASE_BOOKING_SQL`), `test/memory-store.ts`, `test/service.test.ts`, `infra/db/tests/25_vendors.sql`.
**Interfaces produces:** `HOLD_MINUTES_AFTER_LINK = 5`, `PAY_LINK_MINUTES = 30` (D-087 item 4; auth-security's constant, not a setting); hold until `now + (max(PAY_LINK_MINUTES, settings.linkTtl.pinApproveMin) + 5) min` = 35 min by default.
- [ ] Tests: hold expiry is `now + 35 min`; `releaseSlot` with `bookingId` frees that booking's held or booked slot; another booking's → NOT_FOUND and unchanged; a free slot → `released: true`; without `bookingId` a booked slot stays booked (old behaviour); a booked slot → SLOT_TAKEN on `holdSlot` even for its own booking. Watch fail.
- [ ] Implement: `SLOT_RELEASE_BOOKING_SQL = update ... set status='free', booking_id=null, hold_expires_at=null where id=$1 and booking_id=$2 and status in ('held','booked')`.

### Task 3: Event handlers
**Files:** `src/system.ts` (`CONSUMED` gains the three events; handlers), `src/store.ts`/`src/db.ts` (`bookSlot(vendorId, startsAt, endsAt, bookingId): boolean`, `freeBookingSlots(bookingId): number`), memory store, pgTAP, `test/service.test.ts`.
- `booking.confirmed`: `SLOT_BOOK_SQL = update ... set status='booked', hold_expires_at=null where vendor_id=$1 and starts_at=$2 and ends_at=$3 and booking_id=$4 and status in ('held','booked')`; no row → log error `booking_slot_not_held` (ops; order-booking refunds an ended booking's payment, PR 4), processed.
- `booking.cancelled`: `SLOT_FREE_BOOKING_SQL = update ... set status='free', booking_id=null, hold_expires_at=null where booking_id=$1 and status in ('held','booked')`.
- `booking.no_show`: no slot change (stays booked; the time is used); recorded once.
- [ ] Tests: confirmed books a held slot (gone from `getAvailability`, `holdSlot` SLOT_TAKEN after hold time); expired-but-still-ours hold is booked; another booking's slot untouched; cancelled frees (held or booked); cancel-then-confirm leaves it free; no_show leaves booked; duplicate id → `duplicate`. Watch fail, implement.

### Task 4: Queue consumer + wrangler
**Files:** `src/index.ts` (`queue` handler), `src/system.ts` (`notActedOn`), `wrangler.jsonc` (consumers local + staging), `test/wiring.test.ts`.
- Each message: a type this service does not handle (unknown or not consumed) → ack + `log.info("event_not_acted_on")`; handled → ack; throws (malformed, DB down) → `retry({delaySeconds: 30})`. Config failure → `retryAll`.
- [ ] Tests (through the Worker's real `queue` export with a fake batch): unknown type acked; malformed `booking.confirmed` retried. Watch fail, implement, `node scripts/check-bindings.mjs`.

### Task 5: Real integration (D-126)
**Files:** `test/integration/global-setup.ts` (more trade slots), `test/integration/bookings.test.ts`.
- [ ] Real Worker, Postgres in Docker: hold via `OrderBookingApi.holdSlot` (35-min expiry), `booking.confirmed` through `worker.queue` books it (absent from `getAvailability`, other booking SLOT_TAKEN), `releaseSlot` by another booking NOT_FOUND, `booking.cancelled` frees it, `releaseSlot` with the right booking frees it, a redelivery is a duplicate. `pnpm test:integration`.

### Task 6: Docs, verify, PR
- [ ] services/vendor-service/CLAUDE.md, docs/PENDING.md (items 305, 335 done; index on `booking_id` for a migration PR), D-171.
- [ ] `pnpm check`, pgTAP (`sh scripts/db-test.sh` with the dockerised psql), contracts tests, integration. Commit, push, `git ls-remote`, PR (must not merge before #131 deploys).
