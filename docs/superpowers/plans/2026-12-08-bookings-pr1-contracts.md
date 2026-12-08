# Trades bookings PR 1: the contracts — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. (The owner chose Native execution for this PR.)

**Goal:** Every contract piece Task 3 (trades bookings) needs, additive and backward compatible, in `packages/contracts`, so the later PRs (migrations, vendor-service, auth-security, order-booking, wallet, gateway, pages, agent) build against a fixed shape.

**Architecture:** One draft (v1) change in `packages/contracts`: events, RPC methods, link purposes, templates; fixtures for every schema; REVIEW.md and contract.lock.json regenerated; docs/CONTRACTS.md and test/docs-coverage.test.ts in the same commit. Services that stop compiling get only D-156-style placeholders (refuse UNAVAILABLE / "not ready yet"), never logic.

**Tech Stack:** TypeScript strict, zod 4, Vitest.

**Spec:** docs/superpowers/specs/2026-12-08-trades-bookings-design.md (order of work, item 1); docs/DECISIONS.md D-166 items 1–22, D-125 item 2.

## Global Constraints
- Money integer cents (CAD); times UTC; every contract stays `status: "draft"`.
- Input objects `z.strictObject`; event data `z.object`; every write carries `idempotencyKey` unless a token makes it safe.
- A field that carries a link URL with a token is `sensitiveOutput`; no event carries a token.
- Templates: EN + FR, no command words, no typed codes; a step that costs money points to our page.
- No new dependency. No edit to another service's logic; placeholders only (D-156 pattern).

## Review Focus
1. A late or repeated `releaseSlot` freeing a slot another booking now holds: `bookingId` on the input, NOT_FOUND when it is not that booking's (note + test of the field).
2. The vendor door setting DONE: the enum keeps `DONE` so old inputs still parse; the note says it is refused (INVALID_TRANSITION). Test the note and the enum.
3. A final-price approval above the approved amount without a PIN: `answerFinalQuote` refuses `approve` with FORBIDDEN when the PIN is needed; the PIN goes through `verifyPin` on the `final_price` link. Test route purposes and the error.
4. A final-price or late-cancel link without its binding (amount, summary): `createSecureLink` refuses `final_price` / `late_cancel` without refType, refId, amountCents, summaryHash. Invalid fixture.
5. `getFinalQuote` numbers that do not add up (extra vs total vs approved, needsPin vs card): refines, with invalid fixtures.

---

### Task 1: Events: vendor-service consumes booking.confirmed / cancelled / no_show; no-show details
**Files:** `src/events/order-booking-service.ts`, `test/fixtures/events/order-booking-service.ts`, `test/bookings.test.ts` (new)
- [ ] Test: the three events list `vendor-service` among consumers; no other booking event does; `booking.no_show` data accepts optional `arrivedAt` and `graceEndsAt` (IsoUtc).
- [ ] Run, see it fail (consumer missing).
- [ ] Add the consumer and the optional fields; export `NO_SHOW_GRACE_MINUTES = 15` (D-166 item 7).
- [ ] Run, pass.
- Amended after the PR #127 review (D-169 item 10): the consumer line was taken back out; it lands in vendor-service's PR with order-booking's `TO_VENDOR_SERVICE` binding. The test now pins that no booking event names vendor-service yet. The review's other fixes (D-169 items 11 to 14) are listed in docs/CONTRACTS.md "Changes for D-166".

### Task 2: vendor-service `releaseSlot({ slotId, bookingId?, idempotencyKey })`
**Files:** `src/rpc/vendor-service.ts`, its fixture
- [ ] Test: input keys include optional `bookingId`; an input without it still parses; the note names D-166 item 22 and NOT_FOUND.
- [ ] Fail, implement, pass.

### Task 3: Wallet part `final_extra`
**Files:** `src/rpc/wallet-payments-service.ts`, its fixture
- [ ] Test: `PaymentPart.options` = `["order","delivery_extra","final_extra"]`; `hold` and `createPaymentLink` refuse `final_extra` on `refType: "order"` and accept it on a booking.
- [ ] Fail, implement (enum + refine on both inputs), pass.

### Task 4: Link purposes `final_price` and `late_cancel`
**Files:** `src/common/domain.ts`, `src/rpc/auth-security-service.ts`, `src/events/auth-security-service.ts`, fixtures
- [ ] Test: both in `LinkPurpose`; only order-booking may create them (`SECURE_LINK_PURPOSES_BY_CALLER`); not on `AUTH_AGENT_ENTRYPOINT`; `createSecureLink` refuses them unbound; `resolveLink` and `verifyPin` serve both; `startOtp`/`verifyOtp` serve `final_price`; `pin.verified` takes optional `purpose` (`pin_approve | final_price | late_cancel`); exported `BOOKING_LINK_MINUTES = { final_price: 1440, late_cancel: 30 }`.
- [ ] Fail, implement, pass.

### Task 5: order-booking methods
**Files:** `src/rpc/order-booking-service.ts`, its fixture
- `updateBookingStatus`: enum unchanged (DONE kept, refused by behaviour); optional `noShow: { missedBy: "customer", arrivedAt }`, only with NO_SHOW (refine); note.
- `submitFinalQuote`: note: once more after a decline (item 21); a third is INVALID_TRANSITION.
- `getStatus`: purposes add `final_price`, `late_cancel`; output gains optional `booking: { serviceName, slotStart, slotEnd, emergency, calloutFeeCents, setOffAt?, arrivedAt?, finalQuote? }`.
- `cancel`: output gains optional `cancelUrl` (sensitiveOutput): a booking's paid (late) cancel answers the `late_cancel` link instead of cancelling.
- New `getFinalQuote` (read, web `final_price`, supplied `refId`,`userId`, strict rate limit as every secure-page route but tracking, api-gateway test/ratelimit.test.ts) and `answerFinalQuote` (write, web `final_price`, supplied `refId`,`userId`; `{ summaryHash, answer: approve|decline, idempotencyKey }` → `{ ref, status, next: none|pay_link_texted }`; errors SUMMARY_CHANGED, FORBIDDEN, INVALID_TRANSITION, NOT_FOUND).
- [ ] Tests for each of the above (keys, routes, refines, errors), fail, implement, pass.

### Task 6: Templates
**Files:** `src/templates/customer.ts`, `src/templates/todo.ts`, `test/fixtures/templates.ts`
- `booking.started {ref, vendorName}`; `booking.done {ref, vendorName, chargedCents, payment, calloutOnly}`; `booking.final_quote {ref, vendorName, work, priceCents, taxCents, serviceFeeCents, totalCents, approvedCents, payment, revised, url}` (sum refine), text points to the page; rich has one `open_link` button; no Approve/Decline chat buttons.
- [ ] Tests: EN and FR renders contain the URL; PIN named only when higher and paid by card; the to-do list no longer names started/done. Fail, implement, pass.

### Task 7: Docs, review files, placeholders, verification
- [ ] docs/CONTRACTS.md "Changes for D-166" (with the deploy-order note); docs-coverage counts (methods +2, templates +2).
- [ ] `pnpm --filter @heydovo/contracts review`; contracts tests.
- [ ] Typecheck every service and app; add D-156 placeholders only where a check breaks; report order-booking's binding test.
- [ ] `pnpm check`; commit; push; PR.
