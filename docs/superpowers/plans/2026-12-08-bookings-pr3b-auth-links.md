# Bookings PR 3b: auth-security's booking links — Implementation Plan

> **For agentic workers:** Execution is **Native** (one session implements every task, TDD). Steps use checkbox (`- [ ]`) syntax.

**Goal:** make the `final_price` and `late_cancel` secure-link purposes work in auth-security-service (mint, resolve, PIN, freeze) and build `consumeSecureLinks`.

**Architecture:** extend the existing link code paths (src/secure-links.ts, src/links.ts, src/pins.ts, src/otp.ts, src/freeze.ts) and add one store method that ends a booking's open links of one purpose. `consumeSecureLinks` goes on OrderBookingApi only. No contract change: packages/contracts (PR #127) already holds every shape.

**Tech Stack:** TypeScript, Cloudflare Workers (vitest-pool-workers), Postgres (pg via Hyperdrive), pgTAP.

**Spec:** packages/contracts/src/rpc/auth-security-service.ts (`createSecureLink`, `consumeSecureLinks`, `resolveLink`/`LinkView`, `verifyPin` notes; `BOOKING_LINK_MINUTES`), events `pin.verified.purpose`; docs/DECISIONS.md D-166 items 6, 16–18, 20, D-169 items 1–14; infra/db/migrations/0040.

**Base:** `origin/claude/bookings-pr2-migrations` (0040 is not yet on `claude/stoic-turing-tdfe7q`).

## Global Constraints
- Lifetimes: `final_price` 24 h (1440 min), `late_cancel` 30 min: `BOOKING_LINK_MINUTES` from contracts.
- Only order-booking mints these purposes (`SECURE_LINK_PURPOSES_BY_CALLER`) and calls `consumeSecureLinks` (OrderBookingApi only, not web-facing).
- argon2id hashing, the 5-try lock and "every refusal that needs no PIN before the hash" stay unchanged.
- Money integer cents; no secrets in code, logs or tests (made-up peppers only).

## Review Focus
1. A revised `final_price` mint voids only that booking's earlier `final_price` links, never another booking's nor a `late_cancel`. → Task 1 test.
2. A retried mint (same key) after a revision voided it answers IDEMPOTENCY_KEY_REUSED, never revives it. → Task 1 test.
3. A `late_cancel` PIN never leaves a redeemable approval (the wallet could place a hold on it). → Task 3 test (no approval row).
4. `consumeSecureLinks` never touches an expired link or another user's or booking's, and a second call answers `{consumed: 0}`. → Task 4 tests.
5. `voidOnEvent`'s `booking.*` voiding touches `vendor_action_links` and action records only, so `booking.started` never ends a live `final_price` link (PENDING item). → checked by reading src/db.ts `REF_LINKS_VOID_SQL`; noted in the report.

---

### Task 1: Minting (`createSecureLink`)
**Files:** Modify `src/secure-links.ts`, `src/pin-store.ts`, `src/db.ts`, `test/pin-helpers.ts`; Test `test/secure-links.test.ts`.
**Interfaces — Produces:** `PinTx.endRefLinks(userId: string, purpose: LinkPurpose, refType: RefType, refId: string, voided: boolean): Promise<number>` (SQL `LINKS_REF_END_SQL`: the user's live, unused links of that purpose and ref get `used_at = now()`, and `voided_at = now()` when `voided`).
- [ ] Tests (red): lifetimes 1440 and 30 min; `final_price` minted with and without an amount; `late_cancel` without an amount, with `refType: order`, or without a hash → VALIDATION_FAILED; wallet or agent caller → FORBIDDEN; Frozen → ACCOUNT_FROZEN for both; a LOCKED or RESET_REQUIRED PIN still mints `final_price`; a second `final_price` mint voids the first (another booking's and a `late_cancel` untouched); same key with another amount → IDEMPOTENCY_KEY_REUSED.
- [ ] Code: `lifetimeMinutes` from `BOOKING_LINK_MINUTES`; both purposes in `FROZEN_REFUSES`; on `final_price`, `tx.endRefLinks(..., true)` before the insert.
- [ ] Green: `vitest run test/secure-links.test.ts` in the service.

### Task 2: `resolveLink`'s summary hash and the code rules
**Files:** `src/store.ts` (`LinkRow.summaryHash?`), `src/db.ts` (`LINK_SQL` reads `summary_hash`), `src/links.ts`, `src/otp.ts`, `infra/db/tests/06_authsec_queries.sql` (verbatim LINK_SQL), `test/helpers.ts`; Test `test/links.test.ts`.
- [ ] Tests (red): a `final_price` link's view carries `summaryHash`, a `pin_approve` link's does not; a `final_price` link with an amount needs the code under the first-spend rules, without one never; `late_cancel` never.
- [ ] Code: `final_price` with an amount is a spend purpose; `LINK_OTP_PURPOSE.final_price = "reverify"`; `final_price` in otp's `FROZEN_REFUSES`.

### Task 3: `verifyPin` for both purposes
**Files:** `src/pins.ts`, `src/freeze.ts` (`FREEZE_VOIDS` gains both); Test `test/pins.test.ts`, `test/freeze.test.ts`.
- [ ] Tests (red): `final_price` without an amount → INVALID_TRANSITION before the hash; `final_price` with one: card required, points refused, approval for the extra, `pin.verified` with `purpose: "final_price"`; `late_cancel`: card or points refused, no code even when the first-spend rules would ask, no approval row, `pin.verified` with `purpose: "late_cancel"`, `last_spend_at` untouched; used or voided → LINK_USED, expired → LINK_EXPIRED; a wrong PIN counts toward the lock; `pin_approve`'s event names `purpose: "pin_approve"`; a freeze voids both purposes.
- [ ] Code: as the contract note; `late_cancel` skips the post-reset cap's amount check (nothing is spent; D-170).

### Task 4: `consumeSecureLinks`
**Files:** `src/secure-links.ts` (`consumeSecureLinks(deps, input)`), `src/handlers.ts`, `src/index.ts` (OrderBookingApi); Test `test/secure-links.test.ts`, `test/entrypoints.test.ts`.
- [ ] Tests (red): consumes the booking's open `final_price` links (`used_at`, no `voided_at`); 0 the second time; another user's, another booking's and an expired link untouched; `purpose: late_cancel` → VALIDATION_FAILED; only OrderBookingApi has the method; after it `verifyPin` and `resolveLink` answer LINK_USED.

### Task 5: Real Postgres integration and pgTAP
**Files:** `vitest.integration.config.ts` (ORDER_BOOKING binding), `test/integration/booking-links.test.ts`, `infra/db/tests/40_authsec_booking_link_queries.sql` (runs `LINKS_REF_END_SQL` verbatim), `test/db.test.ts`.
- [ ] Mint through OrderBookingApi, revise, consume, PIN through SecurePagesApi; Frozen refused; replay after consume LINK_USED. Run `pnpm test:integration` (Docker) and `scripts/db-test.sh`.

### Task 6: Docs, decision, finish
- [ ] ALGORITHMS §8, AUTH.md, SECURITY.md, THREAT_MODEL.md (D-052, citing D-169 and D-170); D-170 in DECISIONS.md; the service's CLAUDE.md; PENDING.md item ticked.
- [ ] `pnpm check` at the root; commit, push, PR.
