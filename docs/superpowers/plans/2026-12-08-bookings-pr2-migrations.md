# Trades bookings PR 2: database migrations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Execution chosen: **Native** (the brief).

**Goal:** The three additive migrations Task 3 needs before its code: new `orders.bookings` columns, the `final_price` and `late_cancel` link purposes, and the wallet's `final_extra` part.

**Architecture:** One numbered file per schema, as the repo does (0036 authsec, 0037 orders): `0039_orders_bookings_task3.sql`, `0040_authsec_booking_links.sql`, `0041_wallet_final_extra.sql`, each run as its schema's owner role. Every column is nullable or has a default; checks only widen, and the new constraints bind only rows that use the new values, so existing rows keep their meaning. Grants and RLS are not touched (column additions inherit the table's grants and row policies).

**Tech Stack:** Postgres 17 (Supabase image pinned in scripts/db-test.sh), pgTAP, `scripts/db-test.sh` with a dockerised `psql` wrapper.

**Spec:** docs/superpowers/specs/2026-12-08-trades-bookings-design.md (order of work, item 2); D-166; D-169 and the contract on `claude/bookings-pr1-contracts` (PR #127).

## Global Constraints
- Money is integer cents; times are `timestamptz` (UTC).
- Never weaken grants or RLS (docs/RLS_POLICIES.md). No DELETE on bookings stays.
- Migrations: plain SQL, no BEGIN/COMMIT, no psql meta-commands, `set local role <owner>` ... `reset role`; a warning fails db-test.sh.
- Tests roll back and touch only rows they add (`--existing` safe).
- Names follow the contract: `final_price`, `late_cancel` (LinkPurpose); `final_extra` (PaymentPart); FinalQuoteState `pending|approved|declined`; `revision` 1 or 2; BookingView `setOffAt`, `arrivedAt`, getStatus `etaAt`.

## Review Focus
1. An existing booking row (no final quote, no slot) still satisfies every new constraint: tested by inserting the 0033 shape unchanged.
2. A `final_extra` hold or payment link naming an order (contract refuses it): refused by a check, tested.
3. A `final_price` / `late_cancel` link not bound to a booking and a summary hash, or living longer than 24 h / 30 min: refused, tested.
4. A half-written final quote (state without revision, expiry or extra; a final hold with no extra): refused, tested.
5. A decline count above the revisions sent, or a third revision: refused, tested.

---

### Task 1: `orders.bookings` columns (0039)

**Files:** Create `infra/db/migrations/0039_orders_bookings_task3.sql`; Test `infra/db/tests/39_orders_bookings_task3.sql`.

**Produces (columns, all nullable unless said):**
- `slot_id uuid`: the vendor-service slot the booking holds (releaseSlot names it, D-166 item 22).
- `set_off_at`, `eta_at`, `arrived_at timestamptz`: BookingView's `setOffAt`, getStatus's `etaAt`, `arrivedAt` (no-show, item 7).
- `final_quote_state text` in (`pending`,`approved`,`declined`); `final_revision smallint` 1..2; `final_extra_cents integer >= 0`; `final_quote_expires_at timestamptz`; `final_hold_id uuid`; `final_declines smallint not null default 0`. Added after the review: `final_tax_cents`, `final_total_cents` (in the all-set group), `final_notes` (1..500, the pro's description), `final_reminded_at`.
- `offsession_agreed_at timestamptz` and `offsession_terms text` (1..40 chars, the wording version agreed with the PIN; D-089 item 3, D-166 items 1, 13).
- Checks: `bookings_final_quote` (state, revision, extra, expiry all null or all set, and set only with `final_amount_cents`); `bookings_final_hold` (`final_hold_id` only with `final_extra_cents > 0`); `bookings_final_declines` (exactly `final_revision`, less 1 unless declined; 0 with no quote, after the review); `bookings_offsession` (both or neither).

- [ ] Step 1: write the test: columns exist with their types; the 0033 insert still passes; a full final quote update passes; each check above refuses (23514).
- [ ] Step 2: run db-test.sh: fails with `42703` (column does not exist).
- [ ] Step 3: write the migration.
- [ ] Step 4: run: passes.

### Task 2: link purposes (0040)

**Files:** Create `infra/db/migrations/0040_authsec_booking_links.sql`; Test `infra/db/tests/40_authsec_booking_links.sql`.

- Purpose check = 0036's list + `final_price`, `late_cancel`.
- `secure_links_booking_page_bound`: these two purposes need `ref_type = 'booking'` and `summary_hash`, and `late_cancel` an amount (D-169 item 4, after the review; a `final_price` link carries one only for a higher price, item 11).
- `secure_links_booking_page_lifetime`: `final_price` at most 24 hours, `late_cancel` at most 30 minutes.

- [ ] Step 1: test: both purposes insert when bound; refused (23514) unbound, on an order, without a hash, or too long-lived; an existing `pin_approve` insert still passes.
- [ ] Step 2: run: fails with 23514 on the purpose check.
- [ ] Step 3: migration. Step 4: run: passes.

### Task 3: wallet part (0041)

**Files:** Create `infra/db/migrations/0041_wallet_final_extra.sql`; Test `infra/db/tests/41_wallet_final_extra.sql`.

- `holds_part_check` and `payment_links_part_check` widened to `final_extra`.
- `holds_final_extra_booking` and `payment_links_final_extra_booking`: `part <> 'final_extra' or ref_type = 'booking'` (D-169 item 5).

- [ ] Step 1: test: a `final_extra` booking hold and payment link insert; on an order both refused (23514).
- [ ] Step 2: run: fails with 23514. Step 3: migration. Step 4: run: passes.

### Task 4: docs, checks, delivery
- [ ] infra/CLAUDE.md "Database baseline": a line naming 0039–0041. docs/PENDING.md: db-staging must apply 0039–0041 (gate pre-approved for staging) before PRs 3 to 7 deploy; Claude's readings for the owner to confirm.
- [ ] `sh scripts/db-test.sh` (Docker) whole suite; `pnpm check` at the root.
- [ ] Fable review of the staged diff; fix verified findings; commit; push; PR to `claude/stoic-turing-tdfe7q`.
