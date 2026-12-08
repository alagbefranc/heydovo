# Wallet: a booking's final extra (Task 3, wallet PR) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (Native execution, chosen by the caller) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `hold` and `createPaymentLink` take `part: "final_extra"` for bookings, its capture keeps the booking's commission at 8% of the final pre-tax total, and no booking capture earns Dovo Points.

**Architecture:** Only `services/wallet-payments-service`. The contract (packages/contracts) and migration 0041 already carry `final_extra`; the wallet removes its UNAVAILABLE placeholder, widens its own `Part` type and row parsers, treats the three parts alike where it checks "one open link per ref", checks a booking capture's commission against the booking's captured parts, and skips `earnPoints` for `refType: booking`.

**Tech Stack:** TypeScript strict, Cloudflare Workers, Vitest (workers pool), real Postgres in Docker, Stripe test mode, auth-security's real Worker (D-126).

**Spec:** docs/superpowers/specs/2026-12-08-trades-bookings-design.md (order of work, the wallet item: "the final part and the difference link; no points earned on booking captures"); D-166 items 2, 3, 4, 8, 12; D-169 item 5 and L3.

## Global Constraints

- Money is integer cents (CAD); commission is §3's half-up rounding (`commissionFor`).
- Every money action keyed (golden rule 9): the existing `keyedWrite` keys (`hold:<part>`, `createPaymentLink:<part>`), Stripe keys derived from the hold id, ledger entry keys with the part.
- A card hold only after a redeemed PIN approval bound to user, ref, amount and card (ALGORITHMS §8).
- No contract change, no migration. If one seems needed: stop and report.
- Points: none earned on bookings (D-166 item 12).

## Review Focus

1. A capture of the booking's two parts in the order order-booking sends them (call-out first, then the extra): the commissions sum to `commissionFor(final pre-tax total, 800)`, never a cent off. Test in Task 2.
2. The extra captured before the call-out: same sum. Test in Task 2.
3. A second live `final_extra` hold or link on one booking: LIMIT_EXCEEDED. Test in Task 1.
4. An embedded difference link while the call-out's own link is still open: LIMIT_EXCEEDED (one open link per ref). Test in Task 1 (link-level check, real run in Task 3).
5. Points sent with a `final_extra` hold: refused before the approval is spent. Test in Task 1.

---

### Task 1: `final_extra` on `hold` and `createPaymentLink`

**Files:**
- Modify: `services/wallet-payments-service/src/handlers.ts` (remove `notFinalExtra`)
- Modify: `services/wallet-payments-service/src/store.ts` (`Part` gains `"final_extra"`)
- Modify: `services/wallet-payments-service/src/db.ts` (`PartCol` gains `"final_extra"`)
- Modify: `services/wallet-payments-service/src/links.ts` (the open-link check covers every other part; `latestLink` reads all three parts)
- Modify: `services/wallet-payments-service/src/payments.ts` (`hold` refuses `pointsUsed > 0` on `final_extra` with VALIDATION_FAILED, before anything is read)
- Test: `services/wallet-payments-service/test/holds.test.ts` (replace the placeholder test), `test/helpers.ts` (`placeHold` accepts the part)

**Interfaces:**
- Produces: `type Part = "order" | "delivery_extra" | "final_extra"` (src/store.ts); `PARTS: readonly Part[]` exported from src/store.ts for the link checks.

- [ ] **Step 1: failing tests** in a `describe("the final extra (D-166 items 2, 4; D-169 item 5)")`:
  - `a booking's final extra is a second PIN hold beside the call-out, redeemed for user, ref, amount and card`: call-out `placeHold(t,{refType:"booking"})`, then `placeHold(t,{refId, refType:"booking", amountCents: 4520, part:"final_extra"})`; holds' parts `["order","final_extra"]`; the PaymentIntent metadata `part: "final_extra"`, `capture: manual`; a second `final_extra` hold → LIMIT_EXCEEDED; an approval for another amount → APPROVAL_INVALID.
  - `points on a final extra are refused before the approval is spent`: `pointsUsed: 1` → VALIDATION_FAILED; the same approval then holds without points.
  - `a link payer's difference: a pay link for the final extra only (checkout mode), its own part beside the call-out's link`: `createPaymentLink({... part:"final_extra"})` → a session with metadata part `final_extra`; a second call with another key while open → reused or LIMIT_EXCEEDED as for any part.
- [ ] **Step 2:** run `pnpm vitest run test/holds.test.ts` in the folder; expect UNAVAILABLE failures.
- [ ] **Step 3:** implement the files above.
- [ ] **Step 4:** the tests pass; `pnpm vitest run` (whole unit suite) passes.

### Task 2: capture: commission on the final pre-tax total; no points on bookings

**Files:**
- Modify: `services/wallet-payments-service/src/ledger.ts` (`splitsProblem` option `prior?: {subtotalCents: number; commissionCents: number}`: the commission must equal `commissionFor(prior.subtotalCents + s.itemsSubtotalCents, bps) - prior.commissionCents`)
- Modify: `services/wallet-payments-service/src/payments.ts` (`capture`: for `refType: "booking"` pass `prior` = sums over the booking's other holds already `captured`; `earnPoints` only when `h.refType !== "booking" && h.part === "order"`)
- Test: `services/wallet-payments-service/test/holds.test.ts`

- [ ] **Step 1: failing tests:**
  - `the booking's final part is charged with it: commission is 8% of the final pre-tax total, whichever part is captured first`: call-out subtotal 7001 (8% = 560.08 → 560), extra subtotal 6 (alone 0.48 → 0); final total 7007 → 561. Capture call-out with 560, then the extra with `commissionCents: 0` → VALIDATION_FAILED, with 1 → captured. Mirror case: extra first with its own rounding, call-out second with the remainder. Ledger `platform_commission_revenue` over the ref = −561. (The real run uses an extra of 56 cents, 7001 + 56 → 565 against 560 + 4: Stripe refuses a charge under CAD $0.50, found when the first run used 6.)
  - `no Dovo Points for a booking (D-166 item 12): neither part earns, nor counts toward the welcome points`: capture call-out and extra of a booking with subtotal 20000; `pointsOf` = `{available:0, arriving:0}`; holds' `pointsEarned` 0; a later order's capture is the customer's first completed order (no welcome at the second order counted from the booking).
  - Orders unchanged: the existing `earns points…` test still passes.
- [ ] **Step 2:** run; expect the commission and points assertions to fail.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** unit suite passes; `pnpm vitest run test/db.test.ts` unchanged.

### Task 3: real run (D-126) and docs

**Files:**
- Test: `services/wallet-payments-service/test/integration/stripe.test.ts` — one `it("a booking's final extra (D-166 items 2-4, 12): …")`: a saved card; call-out PIN hold and `final_extra` PIN hold on one booking through auth-security's real redemption; Stripe holds both (manual capture, metadata part); capture both with the cumulative commission; ledger commission over the ref = `commissionFor(total, 800)`; no `wallet.points_ledger` rows for the user; and in embedded mode the difference link (`he.createPaymentLink` part `final_extra`, slot past → `link_auth`) refused while the call-out's link is open, made once it is paid, paid with `pm_card_visa`, its real `amount_capturable_updated` held as `final_extra`, captured.
- Modify: `services/wallet-payments-service/CLAUDE.md` ("The final extra" paragraph rewritten; capture's points line), `docs/PENDING.md` (tick the wallet item; add what is left), `docs/DECISIONS.md` (D-174).

- [ ] **Step 1:** write the real test; run `TEST_STRIPE_KEY_FILE=… pnpm test:integration` in the folder; read the output.
- [ ] **Step 2:** `pnpm check` at the root; read the output.
- [ ] **Step 3:** docs, commit, push, `git ls-remote`, PR.

## Not in this PR (stated so nothing is silently dropped)
- The design's "declined off-session charge → pay link + ops alert, vendor paid on collection" (D-166 item 8): order-booking's PR C texts the link; the wallet's side (a pay link for a part whose card hold is still `held` after a failed off-session charge) needs its own change; tracked in docs/PENDING.md.
- order-booking's use of all this (PR C).
