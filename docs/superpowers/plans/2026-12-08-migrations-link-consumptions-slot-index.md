# Link consumptions table and calendar-slot index: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (Native: chosen by the brief). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two additive migrations in `infra/db`: `authsec.link_consumptions` (the store that lets `consumeSecureLinks` replay its first answer, the PR 3b review's M3) and an index on `vendors.calendar_slots (booking_id)`.

**Architecture:** Plain SQL migrations `0042` and `0043`, each with its pgTAP file (`42_*`, `43_*`), applied by `scripts/db-migrate.sh` and run by `scripts/db-test.sh` (Docker, a dockerised psql wrapper on the Mac). No service code: auth-security's follow-up PR writes and reads the table.

**Tech Stack:** Postgres 17 (Supabase image pinned in db-test.sh), pgTAP, `infra/db/tests/helpers.psql`.

**Spec:** the brief (2026-12-08), docs/PENDING.md (PR 3b's M3 item; the vendor-service index item), D-170 item 4 (on `origin/claude/bookings-pr3b-auth-links`), the `consumeSecureLinks` contract in `packages/contracts/src/rpc/auth-security-service.ts`.

## Global Constraints

- `infra/db` only (plus docs). No contract change, no service code.
- Never weaken grants or RLS (docs/RLS_POLICIES.md): `authsec.*` is system only, RLS enabled and forced, policies for `svc_auth_app` as actor kind `system`.
- Created as `svc_auth_owner` / `svc_vendor_owner` (`set local role ...; ... reset role;`), no BEGIN/COMMIT.
- Idempotency key shape as every authsec key: `^[A-Za-z0-9._:-]{8,128}$`.

## Decisions taken (owner away; D-172, the owner's standing instruction of 2026-12-08 (recommended option))

1. Key scoped per user: `primary key (user_id, idempotency_key)`, as authsec scopes every key to its owner (`staff_id`, `phone_e164`, `issued_by`); no surrogate id.
2. `purpose` only `final_price`, `ref_type` only `booking`, `ref_id` not null: exactly the contract's input (`z.literal`s), the tightest reading of secure_links' booking-page bound. A new purpose widens the check additively.
3. `svc_auth_app`: select and insert only (update, delete revoked from the default privileges); two policies, select and insert, as system (as `command_signals`). A recorded answer never changes.
4. Retention: none now, like the other key tables ("retention is a later job, §22").
5. Index `calendar_slots_booking` on `vendors.calendar_slots (booking_id) where booking_id is not null`, not unique (the schema does not say a booking holds only one slot).

## Review Focus

- A replay under another user's id with the same key must not see the first user's answer: the key is per user (test: same key, two users, both insert).
- A second insert under the same (user, key) must fail with 23505 (the service relies on it to detect the race).
- A role other than `svc_auth_app` (another service's app role) has no access at all.
- `svc_auth_app` without the system context reads and writes nothing (RLS).
- `consumed` below 0 refused.

---

### Task 1: `authsec.link_consumptions` (0042)

**Files:** Create `infra/db/tests/42_authsec_link_consumptions.sql`, then `infra/db/migrations/0042_authsec_link_consumptions.sql`.

- [ ] Step 1: pgTAP: table exists, owned by `svc_auth_owner`, RLS enabled and forced; columns `(user_id uuid nn, idempotency_key text nn, purpose text nn, ref_type text nn, ref_id uuid nn, consumed integer nn, created_at timestamptz nn)`; primary key `(user_id, idempotency_key)`; policies exactly SELECT and INSERT for `svc_auth_app` as system; `svc_auth_app` privileges exactly insert and select; no other service app role has any privilege; inserts as system `ok:1`, same key same user `23505`, same key other user `ok:1`, bad key / `pin_approve` / `order` / null ref / `consumed = -1` `23514`; insert without system context `42501`; update and delete as system `42501`.
- [ ] Step 2: run db-test.sh; expect 42 to fail (no table).
- [ ] Step 3: write the migration per the decisions above.
- [ ] Step 4: run db-test.sh; expect all pass.

### Task 2: calendar-slot index (0043)

**Files:** Create `infra/db/tests/43_vendors_slot_booking_index.sql`, then `infra/db/migrations/0043_vendors_slot_booking_index.sql`.

- [ ] Step 1: pgTAP: `pg_indexes` has `calendar_slots_booking` on `vendors.calendar_slots` whose definition is `... (booking_id) WHERE (booking_id IS NOT NULL)`, not unique.
- [ ] Step 2: run; expect fail. Step 3: migration. Step 4: run; expect pass.

### Task 3: docs, checks, PR

- [ ] infra/CLAUDE.md database notes; docs/PENDING.md (follow-up auth-security PR uses the table; "Database (staging)" applies 0042 and 0043 first; the index item done); docs/DECISIONS.md D-172.
- [ ] `pnpm check` at the root; read the output.
- [ ] Commit, push, `git ls-remote`, PR to `claude/stoic-turing-tdfe7q`.
