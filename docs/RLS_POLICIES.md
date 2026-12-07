# Hey Dovo — Postgres Row Level Security (RLS) policies

## Why our policies look different from most Supabase guides
Most guides use `using (auth.uid() = user_id)` because the browser talks to Postgres directly with the user's Supabase JWT. Hey Dovo works differently:
- **Customers have no Supabase accounts** (phone OTP + PIN through auth-security-service).
- **Almost all database access comes from our Workers** through Hyperdrive, each service with its own database role.

So there are two paths:

| Path | Who | Identity in Postgres | Used for |
|------|-----|----------------------|----------|
| **A. Service path** (almost everything) | Our Workers via Hyperdrive | Per-transaction context set by the service: `app.actor_kind`, `app.user_id`, `app.vendor_id`, `app.vendor_role`, `app.vendor_status`, `app.staff_role` | All service tables |
| **B. Browser path** (one table) | Vendor portal, Supabase Realtime only | Supabase JWT: `auth.uid()`, `auth.jwt()` | `notify.vendor_inbox` live order alerts |

RLS is **defence in depth**: services already check ownership in code; RLS makes sure a forgotten `WHERE` clause or a bug can't leak another customer's or vendor's rows.

## Global rules (every table with customer, vendor or staff data)
1. `enable row level security` **and** `force row level security`.
2. Runtime roles (`svc_<service>_app`) are `NOSUPERUSER NOBYPASSRLS`, do not own tables, and have grants only on their own schema. Tables are owned by a migration role (`svc_<service>_owner`) used only by CI.
3. **Default deny**: no policy = no access. Missing context = no rows (helpers return NULL, so comparisons fail closed).
4. One policy per command (SELECT, INSERT, UPDATE, DELETE). SELECT/DELETE use `USING`; INSERT uses `WITH CHECK`; UPDATE uses both, so a row can't be moved to another owner.
5. Wrap helpers in a sub-select (`(select ctx.user_id())`) so Postgres evaluates them once per query, and index every column used in a policy.
6. **Append-only tables** (`wallet.ledger_transactions`, `wallet.ledger_entries`, `admin.audit_log`, `orders.status_events`, `users.consents`): INSERT and SELECT policies only, and `revoke update, delete` from the runtime role.
7. Security-definer functions only when unavoidable, always with `set search_path = ''`, schema-qualified names and explicit grants.
8. Do **not** expose service schemas through Supabase's Data API (PostgREST). Keep `public` empty. Only `notify.vendor_inbox` is reachable from the browser, through Realtime.

## Context helpers (shared `ctx` schema; functions only, no data)
```sql
create schema if not exists ctx;

create function ctx.actor_kind() returns text language sql stable
  as $$ select nullif(current_setting('app.actor_kind', true), '') $$;
create function ctx.user_id() returns uuid language sql stable
  as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;
create function ctx.vendor_id() returns uuid language sql stable
  as $$ select nullif(current_setting('app.vendor_id', true), '')::uuid $$;
create function ctx.vendor_role() returns text language sql stable
  as $$ select nullif(current_setting('app.vendor_role', true), '') $$;
create function ctx.vendor_status() returns text language sql stable
  as $$ select nullif(current_setting('app.vendor_status', true), '') $$;
create function ctx.staff_role() returns text language sql stable
  as $$ select nullif(current_setting('app.staff_role', true), '') $$;

grant usage on schema ctx to svc_user_app, svc_vendor_app, svc_catalogue_app, svc_orders_app,
  svc_wallet_app, svc_delivery_app, svc_notify_app, svc_reviews_app, svc_admin_app, svc_auth_app,
  svc_messaging_app, svc_agent_app, svc_analytics_app;
```

### Setting the context (service code)
Every query runs inside a transaction that first sets the context **locally** (transaction-scoped, `true` as the third argument), because Hyperdrive pools connections and session-level settings would leak between requests:
```ts
await sql.begin(async (tx) => {
  await tx`select set_config('app.actor_kind', ${actor.kind}, true),
                  set_config('app.user_id',   ${actor.userId ?? ''}, true),
                  set_config('app.vendor_id', ${actor.vendorId ?? ''}, true),
                  set_config('app.vendor_role', ${actor.vendorRole ?? ''}, true),
                  set_config('app.vendor_status', ${actor.vendorStatus ?? ''}, true),
                  set_config('app.staff_role', ${actor.staffRole ?? ''}, true)`;
  // ...queries...
});
```
Provide this as one helper (`withActor`) in each service; a lint rule forbids database access outside it. [CONFIRM Hyperdrive pooling behaviour with transaction-local settings in a test.]

**Vendor status travels in the actor.** api-gateway gets the vendor's status from vendor-service (cached briefly; never from the token) and passes it with the vendor id and role, so `app.vendor_status` is set alongside `app.vendor_id` and `app.vendor_role`. Membership in `app_metadata` is written when the owner applies, before review (docs/AUTH.md §3), so membership alone must never open an operational table:
- **Operational tables** need `approved`: catalogue writes that customers see, orders, quote requests and payouts. Every vendor clause on them adds `(select ctx.vendor_status()) = 'approved'` (except the reads in the next point), so an applicant or a vendor whose status is `rejected` gets no rows, and a `paused` or `closed` vendor gets none beyond the read-only exception below. (A store paused with PAUSE is a location setting, not this status.)
- **Paused or closed vendors** (`paused`, `closed`) keep read-only access to what is still running or owed to them: their own in-flight orders and bookings, payouts, earnings and statements. The vendor clause of the SELECT policy on orders (with their items, bookings and status events) and on payouts accepts `in ('approved', 'paused', 'closed')`; every INSERT, UPDATE and DELETE stays approved-only, and so does everything else. Reading covers all of the vendor's own rows, history included: it is their own data, and nothing can be changed (D-047).
- **Onboarding rows** keep the vendor clause without the status check, so an applicant (`applied`, `under_review`) can finish its own application: the vendor profile, its locations and its documents. Applicants and `rejected` vendors see only these rows.
- **Catalogue search** must hide vendors that are not approved, whoever is asking (below).

**Actor kinds**: `user` (customer), `vendor`, `staff`, `system` (the service's own background work: event consumers, Workflows, scheduled jobs). Use `system` only in background code paths, never for requests that came from a person. One exception (owner 2026-12-04, D-127): order-booking-service's own key table `orders.idempotency`, written in the same transaction as a person's request so its answer commits with the change; the one key statement runs as `system` inside a savepoint that sets the real actor back before it is released and, on any error, is rolled back (which restores the actor too), so nothing else in that transaction ever runs as `system`; and the read-only look-up of an earlier answer under the key, a short `system` transaction of its own before the work ("orders tables" below).

## Policy templates
### Customer-owned table (example: `users.addresses`)
```sql
alter table users.addresses enable row level security;
alter table users.addresses force row level security;

create policy addresses_select on users.addresses for select to svc_user_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('support', 'owner')
);
create policy addresses_insert on users.addresses for insert to svc_user_app with check (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system'
);
create policy addresses_update on users.addresses for update to svc_user_app
  using      ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  with check ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()));
create policy addresses_delete on users.addresses for delete to svc_user_app
  using      ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()));
```

### Vendor-owned table (example: `catalogue.products`)
```sql
alter table catalogue.products enable row level security;
alter table catalogue.products force row level security;

-- Anyone may read active listings of approved vendors; an approved vendor also sees its inactive ones.
-- catalogue keeps each vendor's status from vendor-service's events in vendor_signals_cache.
create policy products_select on catalogue.products for select to svc_catalogue_app using (
  (active and exists (
    select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = products.vendor_id and v.status = 'approved'))
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_status()) = 'approved')
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('ops', 'owner')
);
create policy products_insert on catalogue.products for insert to svc_catalogue_app with check (
  (select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
  and (select ctx.vendor_status()) = 'approved'
  and (select ctx.vendor_role()) in ('owner', 'manager')
);
-- Staff role may only toggle stock (enforced in code); RLS limits rows to the approved vendor
create policy products_update on catalogue.products for update to svc_catalogue_app
  using      ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
              and (select ctx.vendor_status()) = 'approved')
  with check ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
              and (select ctx.vendor_status()) = 'approved');
create policy products_delete on catalogue.products for delete to svc_catalogue_app using (
  (select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
  and (select ctx.vendor_status()) = 'approved'
  and (select ctx.vendor_role()) = 'owner'
);
```
Search runs with the asking customer's actor, never as `system` (which sees every row), so the first clause decides what it returns; the search query also filters on approved vendors itself.

Onboarding rows (`vendors.vendors`, locations, `vendors.vendor_documents`) use the same vendor clause without the status line, so an applicant reaches its own rows and nothing else.

### Two-party table (example: `orders.orders`)
```sql
-- A paused or closed vendor still reads its own orders; every write below needs approved.
create policy orders_select on orders.orders for select to svc_orders_app using (
  ((select ctx.actor_kind()) = 'user'   and user_id   = (select ctx.user_id()))
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed'))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('support', 'ops', 'finance', 'owner')
);
create policy orders_insert on orders.orders for insert to svc_orders_app with check (
  (select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id())
);
create policy orders_update on orders.orders for update to svc_orders_app
  using (
    ((select ctx.actor_kind()) = 'user'   and user_id   = (select ctx.user_id()))
    or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
        and (select ctx.vendor_status()) = 'approved')
    or (select ctx.actor_kind()) = 'system'
    or (select ctx.staff_role()) in ('support', 'ops', 'owner'))
  with check (
    ((select ctx.actor_kind()) = 'user'   and user_id   = (select ctx.user_id()))
    or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
        and (select ctx.vendor_status()) = 'approved')
    or (select ctx.actor_kind()) = 'system'
    or (select ctx.staff_role()) in ('support', 'ops', 'owner'));
-- No DELETE policy: orders are never deleted (cancelled instead)
```
Which status changes are allowed is decided by the state machine in code; RLS only controls whose rows can be touched.

### Append-only table (example: `wallet.ledger_entries`)
```sql
alter table wallet.ledger_entries enable row level security;
alter table wallet.ledger_entries force row level security;
revoke update, delete on wallet.ledger_entries from svc_wallet_app;

create policy ledger_insert on wallet.ledger_entries for insert to svc_wallet_app
  with check ((select ctx.actor_kind()) = 'system');
create policy ledger_select on wallet.ledger_entries for select to svc_wallet_app using (
  (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('finance', 'owner')
);
```
A customer's Dovo Points balance and the Vault's saved cards (there is no money balance since D-089) are read through wallet-payments-service's own code as `system` and return only that customer's figures.

### Outbox and consumer dedupe (every service schema)
Every service schema has two more tables, built in step 2 (docs/SYSTEM_DESIGN.md, point 18):
- `outbox`: the events a state change publishes, written in the same transaction as that change, so a crash can never lose one. The insert runs under the request's own actor context (the same `withActor` transaction). The publisher and the sweeper (which picks up rows left unsent) run as actor kind `system` (docs/SECURITY.md, Platform; D-054). A sent row is deleted, not kept, because some events carry a pickup code.
- `processed_events`: the event ids a consumer has already handled, so a redelivered event is applied once.
- Their policies come with the first service's RLS baseline (step 3): `outbox` accepts an INSERT from any actor of the owning service; SELECT, UPDATE and DELETE only for actor kind `system`; never an open `with check (true)` plus a readable SELECT, because some outbox rows carry a pickup code until they are sent.

### Browser path: vendor live inbox (`notify.vendor_inbox`)
Minimal rows with no personal data: `(id, vendor_id, location_id, kind, ref, created_at)`. The portal subscribes through Supabase Realtime, then fetches details through api-gateway.
```sql
alter table notify.vendor_inbox enable row level security;
alter table notify.vendor_inbox force row level security;

create policy inbox_select on notify.vendor_inbox for select to authenticated using (
  (select auth.jwt() ->> 'aal') = 'aal2'
  and vendor_id in (
    select (jsonb_array_elements_text((select auth.jwt()) -> 'app_metadata' -> 'vendor_ids'))::uuid
  )
);
-- No INSERT/UPDATE/DELETE policies for `authenticated` (or `anon`).
-- notification-service writes rows with its own role, and only for approved vendors.
-- It keeps each vendor's status from vendor-service's status events in vendor_status_cache.
create policy inbox_insert on notify.vendor_inbox for insert to svc_notify_app
  with check (
    (select ctx.actor_kind()) = 'system'
    and exists (select 1 from notify.vendor_status_cache v
                where v.vendor_id = vendor_inbox.vendor_id and v.status = 'approved')
  );
-- When a vendor stops being approved, notification-service deletes its rows at once (and for retention):
create policy inbox_delete on notify.vendor_inbox for delete to svc_notify_app
  using ((select ctx.actor_kind()) = 'system');

alter publication supabase_realtime add table notify.vendor_inbox;
```
`app_metadata.vendor_ids` is written only by vendor-service with the server-side key. Never trust `user_metadata`. It is written when the owner applies, before review, and the JWT carries no vendor status, so an applicant's JWT already lists its vendor id. That is why rows exist only for approved vendors, and why every detail is fetched through api-gateway, which refuses a vendor that is not approved (a paused or closed one may only read, above).

## Table-by-table summary
| Table | SELECT | INSERT | UPDATE | DELETE |
|-------|--------|--------|--------|--------|
| users.users, addresses (preferences and onboarding progress are columns of users.users, step 7) | own user, system, support/owner | own user, system | own user, system | own user (addresses), system (anonymise) |
| users.consents | own user, system, support/owner | own user, system | — | — |
| users.whatsapp_identities | system | system | — | system |
| users.privacy_requests | own user, system | own user, system | system | — |
| users.waitlist, users.idempotency | system (idempotency: own user too) | own user, system (waitlist: written as system, its ON CONFLICT needs the select policy) | — | system |
| users.erasure_answers, legal_holds, security_emails | system | system | legal_holds, security_emails: system | security_emails: system |
| authsec.* (OTP, PINs, links; schema `authsec`, since Supabase owns `auth`, D-056; from step 6 also the factor tables below, D-076, D-079, D-081) | system only | system only | system only | system only |
| vendors.vendors, locations | own vendor (any status: onboarding rows), system, ops/owner; public fields to system for matching | own vendor owner (any status), system | own vendor owner/manager (any status), system, ops/owner | — (closed status instead) |
| vendors.hours, closures | own approved vendor, system, ops/owner; public fields to system for matching | own approved vendor owner, system | own approved vendor owner/manager, system, ops/owner | — (closed status instead) |
| vendors.vendor_documents | own vendor (any status: onboarding rows), system, ops/owner | own vendor owner/manager (any status) | ops/owner (review), system (expiry) | system (retention, 12 months after the vendor closes, D-059) |
| vendors.vendor_staff | own vendor (approved; before approval, only the owner's own row, to verify the phone [CONFIRM]), system, owner | own vendor owner (approved) | own vendor owner (approved; before approval, the owner's own row [CONFIRM]) | own vendor owner (approved) |
| catalogue.products, services_offered | active rows of approved vendors to all, own approved vendor all rows, system, ops/owner | own approved vendor owner/manager | own approved vendor | own approved vendor owner |
| catalogue.embeddings, embedding_jobs (step 11) | embeddings: as their listing; jobs: system | system (jobs: also the approved vendor, with its listing) | system | system |
| catalogue.synonyms, ranking_weights, vendor_signals_cache (step 11) | every actor | system | vendor_signals_cache: system | — |
| catalogue.idempotency (step 11) | own user, own vendor, system | own user, own vendor, system | — | system |
| catalogue.quote_requests | own user, own approved vendor, system | own user | own approved vendor (quote), own user (accept), system | — |
| orders.orders, order_items, bookings | own user, own vendor (approved; paused or closed: read only), system, staff | own user (drafts), system | own user, own approved vendor, system, support/ops/owner | — |
| orders.status_events | as orders | system, actor of the change | — | — |
| wallet.payouts, chargebacks, holds (charged), refunds (on its sales), ledger_entries (its own payable) and ledger_transactions (with a line on it) | own vendor owner/manager (approved; paused or closed: read only, D-047), system | system | payouts, chargebacks, holds: system | — |
| wallet.* (other tables) | system (staff read through admin-service's RPC, never here; step 12) | system | holds, payment_links, saved_cards, points_progress: system | customers, saved_cards: system (the Vault, erasure) |
| delivery.* (step 10, below) | system, ops/owner | system | system (not provider_events, idempotency) | — |
| notify.vendor_inbox | own vendor (browser, AAL2); rows exist only while the vendor is approved | system, approved vendors only | — | system (retention, and when the vendor stops being approved) |
| notify.vendor_status_cache | system | system | system | system |
| reviews.reviews | published to all; own user; own vendor | own user (eligible) | own vendor (reply once), support (hide) | — |
| reviews.disputes, dispute_messages | own user, own vendor, support/ops/owner | own user, own vendor, support | support/ops/owner, system | — |
| admin.* | staff by role | staff by role | staff by role (settings: owner) | — |
| admin.audit_log | finance/ops/owner | system | — | — |

### authsec factor tables (step 6; D-076, D-079, D-081)
A proposed shape (a reading of D-076, D-079 and D-081, not an owner decision), settled with the step 6 migrations and their pgTAP tests [CONFIRM at step 6]. The rule that is decided: all `system only`, like the rest of `authsec`: only auth-security's runtime role reads or writes them, the browser never does, and every row is reached through a link the service has already resolved. They hold no secret in clear.
| Table | Holds | Notes |
|-------|-------|-------|
| authsec.passkeys | user_id, credential id, public key, sign count, relying-party id, created_at, revoked_at | never a private key; a separate relying-party id per environment (D-081 B2) |
| authsec.email_factors | user_id, a keyed hash (HMAC, a secret key; D-081 readings) of the normalised confirmed address, confirmed_at, removed_at | the address is kept by user-service (D-094 item 1); notification-service must match this hash before it sends (D-081 C8); built in 0014 (below) |
| authsec.factor_state | user_id, factor kind and id, counts_from (at once, or after 72 hours that stop while blocked or frozen), cancelled_at, cancelled_by | one row per factor |
| authsec.factor_attempts | user_id, at | first-factor attempts, per person, so a cancel cannot reset the count: 3 per 7 days (D-081 C16) |
| authsec.email_code_challenges | id, user_id, link_id, address hash, code_hash, expires_at, attempts, consumed_at | the code only as a hash; valid only with its link (D-081 C8) |
| authsec.webauthn_challenges | id, user_id, link_id, ceremony register or assert, challenge, expires_at, used_at | single use, bound to the link (D-081 B2) |
| authsec.pending_pins | id, user_id, identity_check_id, review item id, pin_hash, pepper_version, created_at, voided_at, approved_at, approved_by | stored only after a passed check; at most one live per person; voided by a successful use of the old PIN or by a staff action (a review closed without approval is one), never by a customer freeze (D-082 3.12 and readings); switched on only when support approves (D-081 C2 and readings), never while the account is Frozen, one review deciding both (D-082 3.12 and readings) |
| authsec.identity_checks | id, user_id, review item id, result pass/fail, tries, at | never the digits typed; staff see only the result (D-081 C1); 3 tries per person per 24 hours across links, then the self-service check locks for 24 hours and one staff review opens per person, the account itself never locked (D-082 3.5) |

### authsec passkey tables (step 6 slice 6; D-076, D-081 B2, D-092, D-093; migration 0013)
Built: the first three rows of the proposed shape above, settled, and the registration ticket (D-093 item 1). All `system only` (`svc_auth_app` as actor kind `system`, RLS forced, one policy per table); no delete for `svc_auth_app`. pgTAP: infra/db/tests/13_authsec_passkeys.sql (23 assertions), which also runs every passkey statement of the service's src/db.ts verbatim.

| Table | Columns | Rules |
|---|---|---|
| authsec.passkeys | id, user_id, credential_id (base64url, unique), public_key (the COSE key, bytea), sign_count, rp_id (an exact host), transports (at most 7, the contract's list), created_at, revoked_at, flagged_at | never a private key; update only of `sign_count`, `revoked_at` and `flagged_at`; a trigger keeps a revocation and a flag final and a sign count from going back; a flagged passkey (its count went back) never counts |
| authsec.factor_state | id, user_id, kind (`passkey` now; the email factor joins with its table), passkey_id (unique; with user_id a reference to the passkey's own id and person), counts_from, cancelled_at, cancelled_by (`customer`, `staff`, `freeze`), created_at | one row per factor, its person always the passkey's; a passkey counts only from `counts_from`, while not cancelled; update only of those three columns; a trigger keeps a cancel final and enforces the `counts_from` rule: null or not before the row's creation at insert, never cleared or moved earlier once set, set from null only to now or later (D-093 review) |
| authsec.passkey_tickets | id, user_id, setup_link_id (references `secure_links`), token_hash (SHA-256, never the ticket), created_at, expires_at (at most 10 minutes), used_at, email_used_at (0016), email_only (0034, default false) | the registration ticket `setPin` answers on a setup page (D-093 item 1), also giving one email (D-096 item 2); `email_only`: a resumed setup's ticket while a factor counts, no passkey and its email waits (D-147), set only at insert; update only of `used_at` and `email_used_at`; a trigger keeps each use final |
| authsec.webauthn_challenges | id, user_id, link_id (a check) or ticket_id (a registration), ceremony (`register`, `assert`), challenge_hash (SHA-256, never the challenge), created_at, expires_at (at most 10 minutes), used_at, passed_at, passkey_id, pass_hash (SHA-256 of the browser's one-time pass), pass_expires_at (at most 10 minutes after the pass), pass_used_at | several unused per link (the service keeps 3); a check's challenge is used only by the statement that records its pass; a trigger keeps a used challenge final (never back to unused; only its pass may then be used, once), refuses a pass on an expired challenge or with another person's passkey |

`security_events` gains the kind `passkey_counter_regressed` (no secret in `detail`: the passkey's id only).

### authsec emailed-code tables (step 6 slice 6 part 2; D-076, D-081 C8, D-082 3.6, D-094; migration 0014)
Built: the email factor and the emailed code's challenges of the proposed shape above, settled (the proposed `email_code_challenges` is `email_challenges`, and keeps no address hash: the factor that passed is named instead). All `system only` (`svc_auth_app` as actor kind `system`, RLS forced, one policy per table); no delete or truncate for `svc_auth_app`; no other role reads them (notification-service included: it compares hashes on its side). pgTAP: infra/db/tests/14_authsec_email_codes.sql (14 assertions), which also runs every emailed-code statement of the service's src/db.ts verbatim.

| Table | Columns | Rules |
|---|---|---|
| authsec.email_factors | id, user_id, address_hash (HMAC-SHA256 with `EMAIL_HASH_KEY_V<n>`, 64 hex; never the address, which user-service keeps, D-094 item 1), key_version (that n, 1 to 9, required, D-095 item 2; migration 0015), created_at, confirmed_at, removed_at | at most one not removed per person; update only of `confirmed_at` and `removed_at`; a trigger keeps a confirmation and a removal final, and (0015) the hash and its key version final, with no update grant on either. 0016: `confirm_link_id`, the `email_confirm` link sent to it (its own person's, one email per link, never updated); confirmed only once that link is used and not voided (trigger). Rows are added by `addEmail` (part 3b-1) |
| authsec.factor_state | gains kind `email` and email_factor_id (unique; with user_id a reference to the email's own id and person) | 0013's rules unchanged (a cancel final, `counts_from` never backdated); a freeze's cancel covers both kinds |
| authsec.factor_state (0017) | gains waits_from (a first factor added later from the `factor` page) | set only at insert (no update grant), never with `counts_from` and not before the row; it counts once 72 hours have passed outside a SIM-change block or PIN lock, and never while `pins.reset_required_at` is set (the service's `FACTOR_COUNTS`); `secure_links` gains the purposes `factor` (15 minutes at most) and `factor_cancel` (72 hours at most); `cancelled_by` gains `replaced` (an unconfirmed email replaced by a later one, not a cancel for D-081 C16); `blocks.cause` gains `factor_cancel`, the factor-cancel page's freeze, which only staff lift (D-097 item 5) |
| authsec (0018) | changing and removing a factor | `secure_links` gains the purpose `factor_undo` (72 hours at most); `blocks.cause` gains `factor_undo`, the undo page's freeze, which only staff lift (D-094 item 6); `email_factors`: at most one confirmed and one unconfirmed email not removed per person, in place of one not removed (D-096 item 7: the old address works until the new one is confirmed, then it is removed in the confirm's transaction); policies and grants unchanged |
| authsec.email_challenges | id, user_id, link_id (references `secure_links`), code_hash (HMAC with OTP_PEPPER over id and code, never the code), created_at, expires_at (at most 15 minutes; the service uses 10), attempts (0 to 5), ended_at, passed_at, email_factor_id (with user_id, the person's own email), pass_hash (SHA-256 of the browser's one-time pass), pass_expires_at (at most 10 minutes after the pass), pass_used_at, voided_at | a pass only on an ended challenge; update only of the tries, end, pass and voiding columns; a trigger keeps tries from going back, refuses a pass after expiry, keeps an ended row final but for its pass's one use (before the pass expires) or its voiding, and a voided row final |
| authsec.email_code_failures | id, user_id, challenge_id (with user_id, the code's own person: a composite reference), at | one row per wrong code, for the lock across challenges (10 within 24 hours lock it for 24 hours, D-094 item 2); append-only for every role (a statement trigger refuses update, delete and truncate) |

### authsec slice 1b tables (step 6; D-083, D-084; migration 0007)
Built, all `system only` (auth-security's runtime role `svc_auth_app` as actor kind `system`, RLS forced), with one exception for the staff-records workflow below. pgTAP: infra/db/tests/07_authsec_slice1b.sql.
| Table | Holds | Notes |
|-------|-------|-------|
| authsec.staff_session_seen | session_id (Supabase `session_id`, primary key), auth_user_id, last_seen_at | the staff 30-minute idle limit (D-084 item 3): written atomically on each successful `verifyStaffSession`; a session whose last activity (the later of last_seen_at and its newest 2FA, a re-authentication) is past the limit is refused and nothing is written; rows idle past the limit are removed by the service's retention function, which never changes an answer |
| authsec.vendor_status_cache | vendor_id (primary key), status (the contract's `VendorStatus`), status_at (the event's `occurredAt`), event_id | fed by `vendor.applied` and `vendor.status_changed` (D-083 item 1, D-084 item 5; consumers at step 9); no row means unknown, and `verifyVendorSession` answers UNAVAILABLE, never a default |
| authsec.staff_roles_audit | id, at, change (`add`, `role_change`, `remove`), role, previous_role, user_id_hash (lowercase hex SHA-256 of the user id), run_id | one row per change the staff-records workflow makes to `staff_roles` (D-084 item 4b and readings); never an email or a user id; written only by the workflow's role (`svc_auth_owner`), read by both; append-only: no update or delete policy, update, delete and truncate revoked from both roles, and a statement-level trigger that refuses them for every role, the owner included |

The staff-records workflow (D-083 item 4, D-084 item 4; infra/CLAUDE.md, "Staff records on staging") works as `svc_auth_owner` (reached only by the migration runner's `SET LOCAL ROLE`; it cannot log in) with actor kind `system`. Since RLS is forced and the owner role is `NOBYPASSRLS`, 0007 gives it its own policies, gated on the same context: `staff_roles` select, insert, update and delete; `staff_roles_audit` select and insert; `vendor_staff_index` select. It has no policy on any other `authsec` table, and EXECUTE on `ctx.actor_kind()` only (its policies name it). Its writes are bounded by the workflow's own stops (plan then apply, no last owner removed, at most half the records removed). The service itself only reads `staff_roles` and `staff_roles_audit`: 0007 narrows `svc_auth_app` to select on both (the 0006 `staff_roles` policy is replaced by a select-only one).

The previous PIN hash kept after a support-approved reset or a voluntary PIN change, only so staff can revert after the identity check, is never accepted for verification and is deleted at 72 hours (D-082 3.3); where it is kept is set with the migrations [CONFIRM at step 6]. A consumed challenge, and a pending PIN once approved or voided, are final: enforced by a policy or trigger (grants alone cannot), and each consumption is one atomic `UPDATE … WHERE consumed_at IS NULL`. DELETE only by the retention job (docs/ALGORITHMS.md §22).

### authsec PIN tables (step 6 slice 2; D-004, D-005, D-082; migration 0008)
Built, all `system only` (auth-security's runtime role `svc_auth_app` as actor kind `system`, RLS forced, one policy per table). pgTAP: infra/db/tests/08_authsec_pins.sql, which also runs every PIN statement of the service's src/db.ts verbatim.

| Table | Columns | Notes |
|-------|---------|-------|
| authsec.pins | user_id (primary key), pin_hash (an argon2id PHC string), pepper_version (1 to 9), set_at, failed_attempts (0 to 5), locked_at, reset_required_at, reset_at, last_verified_at, last_spend_at | never the PIN or the pepper; LOCKED exactly at 5 wrong tries in a row (a check ties `locked_at` to the count); the post-reset cap and the SIM-change block are rows of `authsec.blocks`, not columns here (§18: one place for every block) |
| authsec.pin_approvals | id, approval_hash (SHA-256 of the approval id, unique), link_id (unique: one approval per link), user_id, ref_type, ref_id, amount_cents, summary_hash, created_at, expires_at (at most 10 minutes after created_at), redeemed_at, redeem_key; points_used and saved_card_id (0036, D-156: below) | never the approval id itself (it travels in `pin.verified`); redeemed once by the wallet, a retry with the same key answered the same (docs/ALGORITHMS.md §8) |

### authsec slice 3 tables (step 6 slice 3; D-021, D-081 C12, C13, D-082 3.11; migration 0009)
Built, all `system only` (auth-security's runtime role `svc_auth_app` as actor kind `system`, RLS forced, one policy per table). pgTAP: infra/db/tests/09_authsec_slice3.sql, which also runs every slice 3 statement of the service's src/db.ts verbatim.

| Table | Columns | Notes |
|-------|---------|-------|
| authsec.otp_challenges | id, phone_e164, user_id, link_id (references `secure_links`), purpose (the contract's `OtpPurpose`), code_hash (HMAC-SHA256 with `OTP_PEPPER` over the challenge id and the code), idempotency_key (unique per number), created_at, expires_at (at most 15 minutes after created_at), attempts (0 to 10), consumed_at; holder_pin_failures (wrong PINs of another account that holds the number, typed with this code; summed per number over 24 hours, 5 end that path for the day, never the holder's PIN lock; migration 0020, D-106) | never the code; a secure page's code has its link and user, only vendor-service's `vendor_staff_phone` has neither; a trigger keeps a consumed code final for every role; `svc_auth_app` cannot delete (retention is a later job, §22) |
| authsec.security_events | id, subject_type, subject_id, kind (`frozen`, `unfrozen`, `block_lifted`), detail (a JSON object, at most 4 KiB), at | each freeze and lift (§18); never a code, PIN, token, hash or approval id; append-only for every role (a statement trigger refuses update, delete and truncate; `svc_auth_app` holds only select and insert) |

Columns added to 0006's tables: `secure_links.issued_by` (the service that asked for the link, one of the contract's callers), `idempotency_key` (unique per issuer; with `issued_by`, both or neither) and `voided_at` (a freeze or a resend voided it; it is also used, so every single-use check refuses it); `blocks.cause` (only on a freeze: `not_me`, the owner's own, so far) and `lift_key` (a staff lift's idempotency key, only with `lifted_by`). 0006's `lifted_by` and `reason` now hold the staff member and the lift's reason.

### authsec staff approvals (step 6 slice 4; D-026, D-087 item 1, D-088; migration 0010)
Built, `system only` (auth-security's runtime role `svc_auth_app` as actor kind `system`, RLS forced, one policy). pgTAP: infra/db/tests/10_authsec_staff_approvals.sql, which also runs every slice 4 statement of the service's src/db.ts verbatim.

| Table | Columns | Notes |
|-------|---------|-------|
| authsec.staff_approvals | id, approval_hash (SHA-256 of the approval id, unique), staff_id (the approver), action (the contract's `StaffApprovalAction`), ref_type, ref_id, amount_cents (0 to the contract's Cents maximum), idempotency_key (unique per staff member), created_at, expires_at (at most 24 hours after created_at, docs/ALGORITHMS.md §20), redeemed_at, redeem_key, redeemed_with (1 or 2: how many approvals the redemption used; 1 is "approved alone", which the per-staff daily cap counts, D-026), voided_at (a lift approval made stale by a new freeze on its account) | never the approval id itself (returned once to the approver's page); each action is bound to its own kind of ref (a refund to an order or booking with an amount, a lift to a block with none, a wallet closing to a user, chargeback evidence to a chargeback); a redemption carries its key and count, all or none; the approver's role is read from `staff_roles` at redemption, never stored; a redemption is never also voided; a trigger keeps a redeemed or voided approval final; `svc_auth_app` holds select and insert, and update only on the three redemption columns and `voided_at` (never the id hash: a same-key repeat is refused, D-088 item 3); it cannot delete (retention is a later job, §22) |

### authsec vendor actions (step 6 slice 5; D-074, D-081 A1, A2, C7, C10, C11, D-082 3.9; migration 0011)
Built, `system only` (auth-security's runtime role `svc_auth_app` as actor kind `system`, RLS forced; one policy on the links and on the records, and on `command_signals` one each to read, add and delete, the delete only for rows older than 60 minutes). pgTAP: infra/db/tests/11_authsec_vendor_actions.sql, which also runs every slice 5 statement of the service's src/db.ts verbatim.

| Table | Columns | Notes |
|-------|---------|-------|
| authsec.vendor_action_links | id, token_hash (SHA-256 of the link token, unique), action (`ready` or `pause`), staff_id, vendor_id, location_id, phone_e164, order_id (a ready link's order; none for a pause), issued_by (order-booking-service for ready, vendor-service for pause), idempotency_key (unique per issuer), created_at, expires_at (a pause at most 10 minutes, a ready link at most 12 hours), used_at, voided_at (only with used_at) | The vendor's one-tap action link (docs/ALGORITHMS.md §8). One use. `svc_auth_app`: select and insert, update only of `token_hash` (a retry's re-key), `used_at` and `voided_at`, no delete; a trigger keeps a used or voided link final. |
| authsec.action_records | id, button_token_hash (unique), phone_e164, staff_id (the staff member it was sent to; any staff change for them voids it), actions (1 or 2 of the contract's `VendorActionKind`), ref_type (`order`, `booking`, `location`; no `alert`, D-081 A2), ref_id, issued_by (agent-orchestrator or notification-service), idempotency_key (unique per issuer), created_at, expires_at (at most 12 hours), used_at, voided_at | One per recipient phone (§17); no code (D-074). Same rights and trigger as the links. |
| authsec.command_signals | id, phone_e164, kind (`plain_decline`, `unknown_ref`), idempotency_key (unique per number), at | What starts a step-up hour (§14, §17). `svc_auth_app`: select, insert, and delete only of rows older than the longest window that counts them (60 minutes; the retention function `removeOldCommandSignals`), so a live signal can never be erased; no update. The hour itself is a `step_up` row in `authsec.blocks` (§18), so `command_guards` is not created and `coded_lock_until` / `wrong_codes` are gone (D-081 C7). |

0011 also drops `coded_lock` from `authsec.blocks`' kinds (D-081 C7; nothing wrote it).

### authsec Vault (D-156 items 1, 3, 6, 9 to 13; D-089 item 5; migration 0036)
Built, `system only` (auth-security's runtime role `svc_auth_app` as actor kind `system`, RLS forced, one policy). pgTAP: infra/db/tests/36_authsec_vault.sql, which also runs every Vault statement of the service's src/db.ts verbatim (and the changed `PIN_VERIFIED_SQL` and approval statements). Added under D-052, aligning with D-156.

| Table | Columns | Notes |
|-------|---------|-------|
| authsec.vault_passes | id, pass_hash (SHA-256 of the pass, unique), link_id (the `vault` link the PIN was typed on; a link gives any number of passes), user_id, action (`open`, `add_card`, `set_default`, `remove_card`), card_id (exactly for `set_default` and `remove_card`: the Vault's card id, never Stripe's), created_at, expires_at (at most 5 minutes after created_at), redeemed_at and redeem_key (both or neither), voided_at (a PIN reset or change voids a pass within its 5 minutes, redeemed or not, item 11) | one per right Vault PIN, never the pass itself (returned once to the page); the service's statements redeem it once for the wallet, answer the same key again only while the pass is live and not voided, and refuse it while the PIN is locked or needs a reset (item 6) or a SIM-change block or a long-inactive reset awaiting support closes the Vault (any action, opening included, item 15), and for a change while the Vault is read-only (a freeze, those two, the 24 hours after a reset, item 14; src/db.ts `VAULT_REDEEMABLE`): properties of those statements, not of the table; `svc_auth_app` holds select and insert, and update only of `redeemed_at`, `redeem_key` and `voided_at`, so what a pass is bound to never changes; a trigger (`vault_passes_final`) keeps a voided pass and a redemption final for every role, so neither is undone to replay a pass; it cannot delete (retention is a later job, §22) |

Columns added to earlier tables: `secure_links.wrong_pins` (0 to 5, only on a `vault` link: the wrong PINs typed on it, which a right PIN keeps in §7's count until the link expires, item 10, and a PIN reset sets back to 0, item 13); the purpose `vault` (15 minutes at most); `pin_approvals.points_used` (0 to 3, D-089 item 5) and `saved_card_id` (the Vault's card id; null only on an approval given before D-156's owner amendment of 2026-12-07, item 5, since `verifyPin` gives none without a card), bound with the approval both ways (item 1; `amount_cents` is then the card amount, the link's less the points). Since 0036 `svc_auth_app` updates only an approval's `redeemed_at`, `redeem_key` and `voided_at` (0008 gave it table-wide update), so what the PIN approved, the points and the card included, never changes after it.

### users tables (step 7; docs/ALGORITHMS.md §10, §22; D-079, D-094 to D-100, D-103; migration 0019)
RLS forced on all ten, one policy per command, each for `svc_user_app` alone; 31 policies in all (users 4, addresses 4, consents 2, privacy_requests 3, waitlist 3, idempotency 3, whatsapp_identities 3, erasure_answers 2, legal_holds 3, security_emails 4). Customer tables (users, addresses, consents) as the summary: the user's own rows, system, and support or owner staff reading. `privacy_requests`: the user opens their own (exportData, closeAccount), only system tracks them. `security_emails` (the person's security addresses, never in a profile or a log), `whatsapp_identities`, `erasure_answers` and `legal_holds` are system only: user-service reaches them only from its private entrypoints, its event consumers and its daily job. Rights beyond the defaults: `consents` append-only (no update or delete, even for system); `erasure_answers`, `privacy_requests` and `legal_holds` are kept records (no delete); no update on `whatsapp_identities`, `erasure_answers`, `waitlist` or `idempotency`. Constraints the service relies on: one user per phone (E.164), never a phone and a pending BSUID together, never verified without the phone's code and a PIN (D-079); a BSUID linked with another account's PIN is marked `pin_linked` and removed by a `not_me` freeze (D-106), one default address, an A1A 1A1 postal code, one open request per kind due within 30 days, one live security address per role. pgTAP infra/db/tests/19_users.sql (124 assertions) checks the shape, the policies and their totals, every right, other roles and actors refused, and runs every statement of services/user-service/src/db.ts verbatim as `svc_user_app` (test/db.test.ts keeps the texts equal).

### messaging tables (step 8 slice 1, receiving; docs/ALGORITHMS.md §15, §22; D-111; migration 0021)
RLS forced on both, one policy per command, each for `svc_messaging_app` with actor `system` alone; 5 policies in all (inbound_messages 2: select, insert; opt_outs 3: select, insert, delete). Only the signed Telnyx webhook writes them, as system; no person reads them through the service. `inbound_messages` (masked text only, §15) is append-only (no update or delete; retention comes with the daily job). `opt_outs` holds an HMAC-SHA256 of the number under `OPT_OUT_HASH_KEY`, never the number (§22): insert on an opt-out word, delete on START / UNSTOP / REPRENDRE from an opted-out number; no update. Constraints the service relies on: Telnyx's message id unique (a redelivery inserts nothing), E.164 sender, masked text at most 4096 characters, a reply id only on a button or list reply, a vendor's `va:` token never stored live (only `va:[REDACTED]`, however cased or spaced), a source tag `^[a-z0-9_-]{1,40}$`, a 64-hex hash. pgTAP infra/db/tests/21_messaging_inbound.sql (26 assertions) checks the shape, the policies, every right, other actors refused, the constraints, and runs every statement of services/messaging-gateway/src/db.ts verbatim as `svc_messaging_app` (test/db.test.ts keeps the texts equal).

### messaging tables (step 8 slice 2, sending; migration 0022)
`contact_channels` and `outbound_messages`: RLS forced, select, insert and update each for `svc_messaging_app` with actor `system` alone (6 policies); no delete on either (retention comes with its job). 0022 also adds `inbound_messages_update` (system only) with an update grant on two columns only, `media_keys` and `media_pending` (photos copied after the ack), so `inbound_messages` is otherwise still append-only. `contact_channels` (keyed by E.164) holds the routing record: last inbound channel and time, and the WhatsApp window end; it never moves back in time. `outbound_messages` holds a masked copy of each send (pickup codes, one-time codes and link tokens masked; a check refuses a live `/l/<token>`), its idempotency key (unique), the channel asked for and the one that delivered, a status (sending, sent, delivered, failed, unconfirmed, refused, unknown) that a receipt moves forward only (from sending, sent, unknown or unconfirmed, never unconfirmed back to sent; a partial index on status and sent time serves the sweeps), Telnyx's message id (unique) and an error code (never provider text), and the current try's `claim_token` (only its holder records the outcome; status `unknown` when Telnyx may have sent it). `inbound_messages.media_keys` holds R2 keys only (at most 10, never a URL). pgTAP infra/db/tests/22_messaging_sending.sql (49 assertions) checks the shape, the policies, other roles refused, the constraints, and runs every slice-2 statement of src/db.ts verbatim as `svc_messaging_app`.

### messaging tables (step 8 slice 4, the model relay; D-109 item 2, D-116; migration 0023)
`relay_usage`, `relay_spend` and `relay_flags`: RLS forced, one policy per command, each for `svc_messaging_app` with actor `system` alone (8 policies: relay_usage and relay_spend 3 each: select, insert, update; relay_flags 2: select, insert); no delete on any (retention comes with its job) and no update on `relay_flags`, so each flag is set once. Only agent-orchestrator's relay call writes them, as system; no person reads them through the service. `relay_usage` holds, per number per UTC day, the turns and tokens used and the last idempotency key (a repeat of it is not a new turn); the number is only its HMAC-SHA256 under `OPT_OUT_HASH_KEY` (a 64-hex hash, never the number, docs/ALGORITHMS.md §22); a turn is reserved by one conditional upsert, so concurrent calls cannot pass the limit. `relay_spend` holds the model spend per UTC day in micro-USD, in two parts, neither ever negative: `micro_usd` from the token counts Telnyx reported (the only part the kill switch reads) and `estimated_usd` for tries Telnyx did not report (they count toward the first ceiling and the month's warnings only). `relay_flags` holds only the kill switch (`kill_switch`, persisted until flipped back by hand, next slice) and each month's 50% and 80% warnings (`alert_50:YYYY-MM`, `alert_80:YYYY-MM`), with a reason code. pgTAP infra/db/tests/23_messaging_relay.sql (27 assertions) checks the shape, the policies, other roles refused, the constraints, and runs every relay statement of services/messaging-gateway/src/db.ts verbatim as `svc_messaging_app` (test/db.test.ts keeps the texts equal). Added under D-052, aligning with D-116.

### messaging tables (step 8 slice 6, erasure and retention; docs/ALGORITHMS.md §22; D-119; migration 0024)
0024 adds one delete policy each on `inbound_messages`, `outbound_messages`, `contact_channels` and `relay_usage`, for `svc_messaging_app` with actor `system` alone, and the delete grant on those four tables; nothing else (the totals become inbound_messages 4, outbound_messages 4, contact_channels 4, relay_usage 4). Still no delete on `relay_spend` or `relay_flags` (no personal data), and `opt_outs` keeps only 0021's delete (an opt-in): erasure and retention never delete an opt-out, so STOP keeps working (§22). Only the `user.closed` consumer and the daily job delete, as system: erasure deletes one number's rows in all four up to the account's closing (outbound messages up to 24 hours after it, our own copies; relay_usage by the number's keyed hash, up to the closing's UTC day; a contact row only if its last message was before the closing), for the number user-service's `getErasureTarget` answers (D-119), and that number's unpublished rows in `messaging.outbox`: the `message.received` of each inbound message it erased (by Telnyx's id) and `security.secret_exposed` up to the closing under the existing `outbox_delete` policy (0004); retention deletes inbound messages received over 12 months ago whose photos are settled, outbound messages created over 12 months ago in a final status (never `sending` or `sent`), contacts with no inbound message for 12 months, and relay_usage days over 30 days old, in bounded batches. `inbound_messages` is otherwise still append-only (update only on its two photo columns, 0022). pgTAP infra/db/tests/24_messaging_retention.sql (29 assertions) checks the four policies and the rights, other roles and actors refused, and runs every erasure and retention statement of services/messaging-gateway/src/db.ts verbatim as `svc_messaging_app` (test/db.test.ts keeps the texts equal); 21, 22 and 23 now expect the delete policies. Added under D-052, aligning with D-119 and §22.

### messaging tables (iMessage on the Blooio line; D-162; migration 0038)
0038 widens four checks and two patterns, nothing else: `inbound_messages.channel`, `contact_channels.last_inbound_channel` and `outbound_messages.channel_requested` take `imessage` beside sms, rcs and whatsapp; `outbound_messages.channel_delivered` takes `imessage` beside rcs, sms, mms and whatsapp; `provider_message_id` on both message tables may hold an underscore (`^[A-Za-z0-9_-]{1,128}$`), as Blooio's ids may, so it is unique across Telnyx's and Blooio's ids together. No right or policy changes. It runs with a 5-second lock timeout. Deploy order: 0038 on a database before messaging-gateway's Blooio code runs there, and before `IMESSAGE_ENABLED` is on. pgTAP `infra/db/tests/38_messaging_imessage.sql` (11 assertions, as `svc_messaging_app` with the system actor).

### vendors tables (step 9; docs/ALGORITHMS.md §1, §17, §22; D-023, D-054, D-059, D-061, D-074; migration 0025)
RLS forced on all twelve (`vendors`, `vendor_categories`, `required_documents`, `vendor_locations`, `vendor_hours`, `vendor_closures`, `vendor_documents`, `vendor_staff`, `staff_phones`, `calendar_slots`, `review_ratings`, `idempotency`), one policy per command, each for `svc_vendor_app` alone, every vendor clause on `ctx.vendor_id()` (nothing set: no rows, no error). As the summary above, with these readings:
- Onboarding rows (`vendors`, `vendor_categories`, `vendor_locations`, `vendor_documents`) take the vendor clause at any status (D-023). A vendor's own person never changes its review status (the update's check keeps it the one in the context); categories are paused and lifted only by system (the expiry job) and ops or owner staff (an approved renewal). Documents are inserted `pending` by the owner or a manager and decided only by ops or owner staff or system; deleted only by system (retention, D-059). No delete on `vendors`, `vendor_categories` or `vendor_locations` (closed status instead).
- `vendor_hours` and `vendor_closures` need an approved vendor; the owner or a manager replaces them (delete, then insert: no update right, so the summary's owner/manager update is carried by insert and delete).
- `vendor_staff`: an approved vendor's rows; before approval only the owner's own row, so the owner can verify their phone (D-023). The owner adds and removes staff once approved.
- System only: `staff_phones` (which person holds a verified number, across vendors, §17, D-059; no update), `calendar_slots` (holds and frees for the service callers; no delete), `review_ratings` (no update). `required_documents` is seeded by the migration and read only (vendor, staff and system actors). `idempotency`: the vendor's own keyed answers, staff's for their two decisions only (`reviewDocument`, `setStatus`; never a vendor's answers, such as an upload URL) and system's; no update; delete by system only.
- Columns (defence in depth under the policies, which cannot name columns; the trigger `vendors.vendor_columns_guard`): a vendor actor's update may change only the vendor's display name and public phone (0031, D-128 item 1; the public phone only by the owner role, trigger `vendors.public_phone_owner_only`), a location's switches, pause and service area, and a staff row's phone columns. Staff and system are not limited by it. The staff phone claim refuses a number that is a vendor's public phone, unless the claimant is that vendor's owner (D-074, D-132 item 2): trigger `staff_phone_not_public` (0031) takes a transaction lock on the number and refuses with 23505; the service checks the other order before saving a public phone.
Request-driven cross-vendor paths use the kinds this file gives them: admin review as `staff` (ops or owner role), `listCandidates`, `getAvailability`, slot holds, `getStaffByPhone`, `getAlertRecipients`, `getPayoutAccount` and the applicant routes as `system`, set only in services/vendor-service/src/system.ts (the portal module cannot import it; test/wiring.test.ts). pgTAP infra/db/tests/25_vendors.sql (216 assertions) checks the shape, the policies, the column guard, every right, other roles and actors refused, the constraints, the PostGIS candidate query (radius edges, service areas, timezones and DST, closures, pauses, documents, with and without a category, a document's last day in the location's timezone), the slot hold race, and runs every statement of services/vendor-service/src/db.ts verbatim as `svc_vendor_app` (test/db.test.ts keeps the texts equal). The interleaved-requests test through real Hyperdrive runs in staging (not yet). Added under D-052, aligning with D-023 and D-059.

### delivery tables (step 10; docs/ALGORITHMS.md §11, §19, §22; migration 0026)
`provider_config`, `quotes`, `deliveries`, `provider_events`, `idempotency`, `erasures`: RLS forced, one policy per command, each for `svc_delivery_app`, as the summary row: SELECT for actor `system` or staff `ops`/`owner`, INSERT for `system`, UPDATE for `system` on all but `provider_events` and `idempotency` (append-only: no update grant); no DELETE policy or grant on any (16 policies). Every caller is a service or the provider's webhook, so the service always acts as `system`; no person reaches these rows through it yet (staff reads come with the admin portal). Nothing is deleted: a quote's pickup and drop-off snapshots are cleared in place once no longer needed (§22), and a booking the courier refused stays as `refused`, which frees the order (a partial unique index). pgTAP: infra/db/tests/26_delivery.sql.
### orders tables (step 13, product orders; docs/ALGORITHMS.md §3–5, §12, §16, §17, §19, §22; D-022, D-037, D-047, D-089; migration 0029)
`orders`, `order_items`, `status_events` and `idempotency`: RLS forced on all four, one policy per command, each for `svc_orders_app`; 12 policies in all (orders 3: select, insert, update; order_items 3; status_events 2: select, insert; idempotency 3: select, insert, delete). `orders` and `order_items` follow the two-party template and the summary row above: the customer's own rows, the own vendor (approved; `paused` or `closed` read only, D-047), system, and support, ops, finance and owner staff reading (finance reads only; support, ops and owner also update); the lines follow their order's visibility. No delete on either (an order is cancelled, never deleted). `status_events` is append-only (no update or delete): its reads follow the order's; system inserts, and a customer or an approved vendor only rows naming itself as the actor of a change to its own order; a vendor row must name the staff member and the door (§17); a change the system makes (an auto-cancel, a completion) is recorded in a system transaction or as the acting vendor's own, never as `system` from a vendor's (review of step 13). `idempotency` (each keyed write's answer, rule 9) is system only, never updated. So that an answer commits in the same transaction as its change, order-booking's store reads and writes it as `system` inside a customer's or vendor's own transaction: only for this table, only inside the service's own transactions, in a savepoint (`KEY_SAVEPOINT`) where the actor is set to system for that one statement and back to the real actor before the savepoint is released; an error rolls the savepoint back, which restores the actor and leaves the transaction usable (services/order-booking-service/src/db.ts `asSystem`; owner 2026-12-04, D-127). A wrong pickup code is kept here as `verifyPickupCodeMissed` under the request key and an HMAC (PICKUP_ATTEMPT_KEY) of the key, the order and the typed code, with only whether it matched and which attempt it was: never the code or a plain hash of it (D-127 item 5); the retention sweep deletes answers after 30 days (§22). No answer holds a PIN or pay link (D-164: a live bearer token is not kept at rest; a repeat of the key mints the link again), and an answer of a confirm method stored before D-164 with one is deleted by system once 35 minutes old, when its link is dead (`KEYED_LINK_DELETE_SQL`, under the same delete policy). Constraints the service relies on: amounts that add up (total = items + tax + delivery fee + service fee; tax = items tax + fees tax), a payment plan that is a saved card or a link, never both (D-089 item 4), no delivery fee on a pickup order, the pickup code only as a 64-hex SHA-256 and only while the order is `READY_FOR_PICKUP` (§16), statuses from the state machines only, unique refs and draft keys. `erase_after` (set by `user.closed`) and a partial index serve the erasure sweep, which nulls the drop-off snapshot as system (§22). Bookings (`orders.bookings`, migration 0033, D-138 item 2) follow `orders` exactly: the two-party template, three policies (select, insert, update), no delete; a booking's history goes to `status_events` with `ref_type` 'booking', whose select and insert policies (altered in 0033) treat it as an order's: its reads follow the booking's, system inserts, a customer or an approved vendor only rows naming itself for its own booking. Constraints: amounts that add up (total = call-out fee + tax + service fee; tax = items tax + fees tax), a payment plan never split, a slot that ends after it starts, statuses from the booking machine, a final amount only with its summary hash; a wallet step not taken (`settlements_pending`) keeps a closed booking in the sweep's index, as for orders; the address snapshot, notes and photo keys are erased like an order's drop-off (§22). pgTAP infra/db/tests/33_bookings.sql (46 assertions, BOOKING_INSERT_SQL and USER_HAS_BOOKINGS_SQL run verbatim as `svc_orders_app`). A line a draft drops is marked `removed` (never deleted, and never read by the service), so no delete right is needed on `order_items`. Step 6 (migration 0037, D-156 item 1, D-089 items 4 and 5, D-159) adds two columns to `orders` and no right or policy: `saved_card` (the card a PIN plan's summary names: the Vault's id, never Stripe's, the brand and the last 4, checked as a uuid, 1 to 20 characters and four digits; no expiry, no card number) and `points_used` (the Dovo Points the PIN approved, 0 to 3), each only with a PIN plan (`orders_card_on_pin_plan`, `orders_points_on_pin_plan`); they are read and written with the row, under the same policies. The service sends the card out only on the customer's own draft, never in a vendor, staff or secure-page answer, and clears it on every order of the person at `user.closed` (§22); a draft kept as a keyed answer (`orders.idempotency`) keeps the brand and last 4 until that table's 30-day retention. pgTAP infra/db/tests/29_orders.sql (100 assertions) checks the shape, the policies, every right, other roles and actors refused, the constraints and the switch to system and back for the key table (and its error path), and runs every statement of services/order-booking-service/src/db.ts verbatim as `svc_orders_app` (test/db.test.ts keeps the texts equal); the store also runs end to end on a real database as that role (the service's test/pg). Added under D-052, aligning with the summary row and §22; the store under D-125 item 1; the keyed answers without a link under D-164.

### catalogue tables (step 11; docs/ALGORITHMS.md §1, §2, §22; D-028, D-040; migration 0027)
RLS forced on all nine, one policy per command, each for `svc_catalogue_app` alone; 29 policies in all (products 4, services_offered 4, embeddings 4, embedding_jobs 4, quote_requests 3, vendor_signals_cache 3, idempotency 3, synonyms 2, ranking_weights 2). Listings follow the "Vendor-owned table" template above exactly (active rows of approved vendors to every actor, the approved vendor's own rows, system, ops/owner staff; insert by the approved owner or manager, update by the approved vendor, delete by the approved owner); vendor staff writing stock only (AUTH.md §7) is a method not in the contract yet, so the service refuses staff every write. `vendor_signals_cache` holds each vendor's status from vendor-service's events (forward only by event time), read by every actor because the listing policies look in it, written by system alone. `embeddings` are readable exactly when their listing is (the listings' policies decide) and written by system (the embedding job); `embedding_jobs` are inserted with the listing by the approved vendor (or system) and read, run and deleted by system. `quote_requests` as the summary: own user, own approved vendor, system; the user inserts, the vendor quotes and the user accepts (update), system expires and erases; no delete (revoked). Erasure (§22) nulls the description and empties the photo keys and stamps `erased_at` (a check keeps the three together), as system, for a closed account and for requests over 12 months old. `synonyms` and `ranking_weights` are read by every actor (search runs as the asking customer) and inserted by system only (no update or delete; admin edits come with step 19). `idempotency` keeps each keyed answer under its writer (a user's names no vendor and the reverse), deleted by system (closed accounts, 30-day retention). pgTAP infra/db/tests/27_catalogue.sql (126 assertions) checks the shape, the policies and their totals, other roles and actors refused, search relevance (English and French stemming, synonym terms, vectors of one model only, vendors not approved hidden), and runs every statement of services/catalogue-quotes-service/src/db.ts verbatim as `svc_catalogue_app` (test/db.test.ts keeps the texts equal). Added under D-052, aligning with the template above and D-040.

### wallet tables (step 12; docs/ALGORITHMS.md §3, §6, §12, §13, §20, §21, §22; D-022, D-026, D-028, D-038, D-047, D-089, D-091, D-152; migrations 0028, 0035)
RLS forced on all fourteen, one policy per command, each for `svc_wallet_app` alone; 36 policies in all (ledger_transactions 2, ledger_entries 2, holds 3, payment_links 3, customers 3, saved_cards 4, refunds 2, points_entries 2, points_progress 3, chargebacks 3, connect_accounts 2, payouts 3, stripe_events 2, idempotency 2). The service works as `system`; no customer, staff or other service actor reads here (staff go through admin-service's RPC, customers through the service's own code, golden rule 3). A vendor's owner or manager (approved, paused or closed, D-047) reads only its own figures: its payouts and chargebacks, its charged holds, the refunds on those sales, the ledger lines on its own `vendor_payable:<id>` account and the postings that carry such a line (the dates behind its statement and earnings); it writes nothing, never locks a row and never reads a saved card, a customer, a link, points or a Stripe account id. Rights beyond the defaults: the ledger, the points ledger, refunds, Stripe events and keyed answers are append-only (no update or delete; a trigger also refuses UPDATE and DELETE on the two ledgers and the points ledger for every role); money records (holds, links, progress, chargebacks, Connect accounts, payouts) are never deleted; only the Vault's rows are (a removed card, erasure); no update on customers or Connect accounts. Constraints the service relies on: every ledger transaction balances with at least two non-zero lines (a deferred constraint trigger, checked at commit), account codes from a fixed list (no customer balance account, D-089), one posting per entry key; one live hold per ref and part (D-022), never charged above what was held, at most 3 points and only on a card hold, a card hold names its card and PaymentIntent, a link authorisation (`link_auth`, D-152) names its PaymentIntent and no card, a charge names its vendor; saved cards keep Stripe's reference, brand, last 4 and expiry only, one default per customer; a payment link is a Checkout Session or a PaymentIntent, never both: a Checkout link's URL only on checkout.stripe.com, a PaymentIntent link keeps no URL (its `pay_link` token is kept nowhere here, D-152 amendment), an authorisation link always a PaymentIntent, a summary hash 64 hex characters (0035, D-152; policies unchanged); one refund per ref, reason and item, only the contract's reasons; points signed by kind (earned only, never bought), one entry per key; one payout per vendor and period, a sent payout names its transfer; a closed chargeback has its closing time. pgTAP infra/db/tests/28_wallet.sql (220 assertions) checks the shape, the policies and their totals, every right, other roles and actors refused, the constraints, the balance check and the append-only triggers, and runs every statement of services/wallet-payments-service/src/db.ts verbatim as `svc_wallet_app` with the parameter types the server infers (test/db.test.ts keeps the texts equal). Added under D-052, aligning with D-089 and the wallet's allowed-caller table; the vendor read of its own postings is recorded in docs/overnight/step-12-decisions.md.

### reviews tables (step 15; docs/ALGORITHMS.md §12, §20, §21, §22; D-059, D-060, D-061; migration 0030)
**Proposed at step 15 (overnight, 2026-12-04), not yet approved by the owner** (docs/overnight/step-15-decisions.md, decision 15): migration 0030 goes beyond the summary rows above in these points, each a new rule for the owner to approve or change: support, ops and owner staff read hidden reviews (to moderate them) and system reads and writes every table (events, timers, erasure); the review hide is support or owner (not ops); finance reads disputes and, with support and owner, updates them (deciding a dispute; the service lets support, finance or owner decide, never ops, docs/AUTH.md §7), and ops update one only by writing in its thread; the customer and their approved vendor update their own dispute, only to move its status when they answer in the thread (and the trigger below holds them to that); disputes are opened by the customer only (the summary also names the vendor and support); dispute messages are written by the customer, their approved vendor and support/ops/finance/owner staff.
RLS forced on all eight tables, one policy per command, each for `svc_reviews_app` alone; 25 policies in all (refs 3, reviews 3, disputes 3, dispute_messages 4, chargebacks 3, evidence_retained 3, erasures 3, idempotency 3). `refs` (what order-booking's events say of each order or booking: whose, which vendor, its short ref, when fulfilled and completed) is written by system only and read by its own customer and system. `dispute_messages` are readable as their dispute and append-only for the people in the thread: no update except the `evidence_keys` column, by system, once the files are deleted (D-060, §22), and delete by system only (erasure). `chargebacks` (the wallet's chargeback cases, a legal hold, D-059), `evidence_retained` (an erased customer's message photos kept until the chargeback window has passed, §22's R2 row; select, insert and delete) and `erasures` (a closed customer waiting for erasure) are system only. `idempotency` holds each keyed answer under its own actor (a customer's by user id, a vendor's by vendor id, staff's under neither, system's), delete by system only (30-day purge, erasure). Rights beyond the defaults: no delete on refs, reviews, disputes, chargebacks or erasures; no update on idempotency or evidence_retained. Every actor shares `svc_reviews_app`, so column grants cannot tell them apart: two triggers hold the columns for every role (defence in depth). `disputes_party_update`: a customer, a vendor or ops staff moves only an open dispute's status between the open states (never the outcome, refund, decider or anything else, and never reopens a closed one). `reviews_actor_update`: a vendor writes only its reply, staff only the hide. Constraints the service relies on: one review and one dispute per order or booking, a rating 1 to 5, a hidden review always says who hid it, a closed dispute always has its outcome, refund, liable party and decider, a refund only with an outcome that refunds, at most two approvals counted, the vendor window and SLA after creation, at most 30 evidence keys on a dispute and 10 on a message, a chargeback closed only with its outcome. pgTAP infra/db/tests/30_reviews.sql (63 assertions) checks the shape, the policies, every right, other roles and actors refused, the constraints, the two triggers, and runs every statement of services/reviews-disputes-service/src/db.ts verbatim as `svc_reviews_app` (test/db.test.ts keeps the texts equal).

### agent tables (step 16; docs/ALGORITHMS.md §22, §23; D-077, D-126; migration 0032)
**Proposed at step 16 (2026-12-04), not yet approved by the owner:** the tables and their rights below are new rules (no decision in docs/DECISIONS.md lists them yet), so this entry is not made under D-052. RLS forced on all five tables, one policy per command, each for `svc_agent_app` with actor `system` alone (15 policies: conversations 4, prompt_versions 2, agent_logs 3, routes 3, eval_runs 3); no person reads them through the service. No text, phone number, link or code is stored anywhere in the schema. `conversations` (id, do_key = the Durable Object's 64-hex id, never the number; user_id once known; created_at, last_at); `prompt_versions` (version `YYYY-MM-DD.n`, sha256 of the system prompt; insert and select only); `agent_logs` (per turn: path code, prompt version, model, model and tool call counts, tool names with outcome codes, reply-filter block codes, token counts, latency; no update); `routes` (an order or booking id, its short ref and the conversation that learned it, so status events find their conversation; no update); `eval_runs` (no delete). Erasure on `user.closed` deletes the user's logs, routes and conversations and the Durable Object; the daily job deletes everything older than 12 months. pgTAP infra/db/tests/32_agent.sql (36 assertions) checks the shape, the policies, other roles refused, the constraints, and runs every statement of services/agent-orchestrator/src/db.ts verbatim as `svc_agent_app` (test/updates.test.ts keeps the texts equal).

## Tests (required; pgTAP or Vitest running SQL as each role)
For every table:
- Customer A cannot read, update or delete customer B's rows; vendor A cannot touch vendor B's rows.
- No context set → zero rows and inserts rejected.
- Append-only tables reject UPDATE and DELETE.
- UPDATE cannot change `user_id` or `vendor_id` to someone else (WITH CHECK).
- Browser path: a JWT without `aal2` sees nothing; a JWT for vendor A sees only A's inbox; edited `user_metadata` grants nothing; `anon` sees nothing.
- Runtime roles cannot read other schemas and have `NOBYPASSRLS`.
- authsec slice 1b (D-083, D-084): the staff idle limit's statement refuses an idle, never-seen-and-old or foreign session and never refreshes a refused one; the vendor status cache refuses a status outside `VendorStatus`; `staff_roles_audit` is append-only for every role (the trigger holds even with the grants restored); `svc_auth_app` only reads `staff_roles` and the audit; `svc_auth_owner` reaches only its three workflow tables, only as system.
- authsec PIN tables (0008): neither table is readable or writable without actor kind `system`; a hash that is not a PHC string, a pepper version outside 1 to 9, LOCKED without 5 tries (or 5 tries without LOCKED), an approval living past 10 minutes, a redeem key without a redemption and a second approval for one link are refused by the table; the service's statements count tries and lock at the fifth, use a link once, redeem an approval once and answer a retry only with the same key and bound fields.
- authsec slice 3 (0009): neither new table is readable or writable without actor kind `system`; a code that is not a hash, a code living past 15 minutes, a vendor code with a link or a page code without one, a repeated key, a cause on a block that is not a freeze, a lift key without a lifter, an issuer outside the contract's callers, an issuer without a key and a voided link that is not used are refused by the table; a consumed code cannot be updated and `security_events` cannot be updated, deleted or truncated by any role; the service's statements count a number's codes and a user's links per issuer within a window, spend a code at its last wrong try, use a code once, void only live links, lift only the owner's own freeze for the owner and only an active block for staff.
- authsec staff approvals (0010): the table is not readable or writable without actor kind `system`; an approval living past 24 hours, a refund without an amount, a lift with one, an amount above the contract's Cents maximum, an action on another kind of ref, a hash that is not one, a second approval under one staff member's key, a redemption without its key or with a count other than 1 or 2, and a redeemed approval also voided are refused by the table; a redeemed or voided approval cannot be updated (trigger), and `svc_auth_app` cannot change an approval's id hash, what it is bound to, who made it or its life, nor delete one; the service's statements lock a redemption's rows in id order, redeem only live, unvoided ones and each once, find the ids a key already redeemed, void only open lift approvals of the given blocks, read each approver's current role, and sum only the refunds a staff member approved alone within the window.
- authsec vendor actions (0011): no new table is readable or writable without actor kind `system`; a ready link without an order or from vendor-service, a pause over 10 minutes, a ready link or action record over 12 hours, an action or kind outside the contract, three actions, the `alert` ref, a ref type without its id, a number that is not E.164 and a second row under one issuer's (or number's) key are refused by the table, and so is a `coded_lock` block; an action record without a staff member is refused; a used or voided link or record cannot be updated (trigger), and `svc_auth_app` cannot delete a link or record, cannot update a signal, and cannot delete a signal younger than 60 minutes (the delete policy hides it); the service's statements use a link or record once, re-key only an open one, count a phone's links for one action and target within the window (the hourly cap), void a phone's open links for one action and target, an order's or booking's open links and records issued at or before an event, a staff member's open links and records and every open link and record of a number, count a number's signals of one kind within the window only after its latest step-up hour ended (ran out, or lifted), and remove signals older than the window, oldest first, a batch at a time.
- authsec vendor display (0012, D-090; pgTAP infra/db/tests/12_authsec_vendor_display.sql, which runs the changed statements verbatim): a link carries its page's display text, written once and never updated by `svc_auth_app`: a ready link without its order's short ref, a pause link with one, an empty, over-long or missing store name, one with a control (C0 or C1), bidi or zero-width character, leading or trailing spaces, a web address (`://`, `www.`, a dotted domain) or 7 digits or more (a phone number) and a language other than `en` or `fr` are refused; `command_signals` takes the `accept` kind, and declines are counted only after the number's latest accept. RLS and rights are otherwise those of 0011.
- authsec factor tables (D-081): no role but auth-security's runtime role reads or writes them; `anon`, `authenticated` and every other service's role see nothing; no column holds a code, PIN or email address in clear; a consumed challenge, and an approved or voided pending PIN, cannot be updated.
- Vendor status: an applicant (`applied`, `under_review`) reads and writes its own vendor profile, locations and documents, cannot write catalogue rows that customers see, and cannot see orders, quote requests or payouts. No vendor status set → no rows on operational tables.
- Catalogue search never returns a product or service of a vendor that is not approved (`applied`, `under_review`, `paused`, `rejected`, `closed`).
- A vendor whose status becomes `paused` or `closed` loses every operational write: no catalogue writes, no order, booking or quote changes; its inbox rows are removed and no new ones are written.
- A `paused` or `closed` vendor still reads its own orders, bookings and payouts, and cannot insert, update or delete any of them; `applied`, `under_review` and `rejected` vendors see only their onboarding rows.
