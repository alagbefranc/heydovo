# consumeSecureLinks replays its first answer (auth-security, M3) Implementation Plan

> **For agentic workers:** executed Native (one session, the task's own author). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `consumeSecureLinks` keeps its idempotency key in `authsec.link_consumptions` (migration 0042) and answers a retry with the first `consumed`, so a retry after a revised price was minted never uses up the revised page (PR #132 review M3).

**Architecture:** one write transaction reads the row by (user, key); found, it is replayed and no link is touched. Otherwise the existing `LINKS_REF_END_SQL` UPDATE runs, then a plain INSERT of the key with `consumed` = the UPDATE's count. A racing same-key call gets 23505 on its INSERT, its whole transaction (its UPDATE too) rolls back, and the stored row is read in a new read-only transaction and replayed. A stored row whose `refId` differs is replayed and logged (ids only, never the key).

**Tech Stack:** TypeScript, Cloudflare Workers, `pg`, Supabase Postgres, Vitest, pgTAP.

**Spec:** docs/PENDING.md "auth-security follow-up PR" (D-172 items 6 to 8), docs/DECISIONS.md D-170 item 4 and D-172, docs/RLS_POLICIES.md "authsec link consumptions".

## Global Constraints

- `services/auth-security-service` only, plus the verbatim SQL copy in `infra/db/tests/06_authsec_queries.sql` and the docs.
- No contract change: the output stays `{consumed}`; no `IDEMPOTENCY_KEY_REUSED` on a different `refId`.
- Never `on conflict do nothing`; parameterised single statements (D-059); the table is read-and-add only.
- Log the `refId` mismatch with ids only (user, stored ref, asked ref), never the key.

## Review Focus

- Two same-key calls at once: exactly one UPDATE takes effect, both answer the same `consumed` (integration race test).
- Retry after a revision is minted: revision 2's link stays live (unit and integration).
- Same key, other booking: stored answer, no link touched, one log line without the key (unit).
- A retry whose upper-case user or ref id differs only by case: ids are lower-cased before the read, as today.
- A 23505 from some other statement: only a `link_consumptions_key` conflict is replayed; anything else still fails.

---

### Task 1: Store methods and SQL

**Files:** `src/pin-store.ts`, `src/db.ts`, `test/pin-helpers.ts`, `test/db.test.ts`, `infra/db/tests/06_authsec_queries.sql`

**Interfaces (Produces):**
- `PinTx.findConsumption(userId: string, idempotencyKey: string): Promise<{ refId: string; consumed: number } | undefined>`
- `PinTx.insertConsumption(row: { userId; idempotencyKey; purpose; refType; refId; consumed }): Promise<void>`: throws the driver's error (SQLSTATE 23505, constraint `link_consumptions_key`) when the key is taken.
- `CONSUMPTION_SQL`, `CONSUMPTION_INSERT_SQL` exported from `src/db.ts`; `isConsumptionKeyTaken(error): boolean` (23505 on `link_consumptions_key`).

- [ ] db.test.ts: both texts appear verbatim in 06; the recorder sees them with the right values.
- [ ] Fake: an insert on a taken (user, key) throws `{ code: "23505", constraint: "link_consumptions_key" }`; rows roll back with the transaction.
- [ ] 06: run both statements as `svc_auth_app` (system): insert then read back; a second insert is `23505`; no actor finds nothing.

### Task 2: consumeSecureLinks

**Files:** `src/secure-links.ts`, `src/handlers.ts`, `test/booking-links.test.ts`

- [ ] Unit tests first (red): first call stores and answers; same key replays without touching a link (M3: consume key A, mint revision 2, retry key A, revision 2 live); same key other `refId` replays, touches nothing, logs ids without the key; a racing loser (fake insert conflict) replays the stored row.
- [ ] Implement; green.

### Task 3: Real integration

**Files:** `test/integration/booking-links.test.ts`

- [ ] The existing "replay is `{consumed: 0}`" becomes `{consumed: 1}`; the M3 scenario; the race: two consumes with one key at once, `Promise.all`, both answer the same `consumed`, one row, one link used.

### Task 4: Docs and verification

- [ ] PENDING (tick M3 and the follow-up), the service CLAUDE.md, D-170 item 4 and a D-entry.
- [ ] Run unit tests, `test:integration`, `db-test.sh`, `pnpm check`; read each output.
