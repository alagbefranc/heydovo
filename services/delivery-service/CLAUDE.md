# delivery-service

## Purpose
Courier delivery behind one internal interface. Provider at launch: Uber Direct only. The interface stays provider-neutral so a second courier or in-house drivers can be added later (feature flag). We hold the Uber Direct business account; vendors need no courier accounts. Read docs/ALGORITHMS.md §11.

## Owns (schema `delivery`)
- `quotes` (id, provider, pickup snapshot, dropoff snapshot, fee_cents, eta_at, expires_at, provider_quote_id)
- `deliveries` (id, order_id UNIQUE, provider, provider_delivery_id, quote_id, status, fee_cents, tracking_url, courier_first_name, eta_at, created_at, updated_at)
- `provider_events` (provider_event_id UNIQUE, delivery_id, type, payload_redacted, at)
- `provider_config` (provider, enabled, regions, priority)

## Interface
```ts
interface DeliveryProvider {
  quote(req: QuoteRequest): Promise<Quote>;
  create(req: CreateRequest): Promise<Delivery>;
  cancel(id: string): Promise<void>;
  get(id: string): Promise<Delivery>;
}
```
Adapters: `UberDirectAdapter` (https://developer.uber.com/docs/deliveries/overview), `InHouseAdapter` (later).

## Key logic
- Quotes, selection rule and fallbacks (§11). With Uber Direct as the only provider, no coverage or an outage falls back to vendor self-delivery if enabled, then to offering pickup. Re-quote if expired; never charge the user more than the summary (platform absorbs). `book` returns the booked `feeCents` so order-booking can pass any difference to the ledger as a delivery subsidy.
- order-booking books at `order.ready` (D-060); by text, ready on a delivery order comes only through the one-tap link (D-074), which replaced the READY reply code; cancel if the order is cancelled before pickup. Booking at vendor acceptance, with the pickup time set to the vendor's ready time (D-059), is a post-launch change that needs first the same protection on an accept (D-060 named a reply code, which D-074 replaced with links, so what protects an accept is [CONFIRM]) and a way for the over-cap choices to work at acceptance; Uber Direct's scheduled pickup matters only then [CONFIRM] (docs/ALGORITHMS.md §11, §19).
- Webhooks verified [CONFIRM Uber Direct signing method], deduped, mapped to our statuses.
- Share only the data couriers need (first name, address, delivery notes; phone only if the provider requires it, as disclosed in the Privacy Policy).
- Production access: build against the Uber Direct sandbox and apply for Uber Direct production access early [CONFIRM approval and timeline].

## Events
Publishes: delivery.quoted, delivery.created, delivery.assigned, delivery.picked_up, delivery.delivered, delivery.cancelled, delivery.failed.
Consumes: `user.closed` (erasure, §22); order-booking calls `book`/`cancel` directly.

## Tests
Uber Direct adapter contract tests against its sandbox, selection rule cases (written against the interface with fake providers, so a second provider can be added later), timeout and outage fallback to self-delivery and pickup, quote expiry + fee absorb, webhook verification/dedupe/out-of-order, cancellation.
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).

## Added scope (designed 2026-11-27)
- Quotes carry `expiresAt` [CONFIRM how long an Uber Direct quote is valid]. order-booking re-quotes at confirmation and at booking (docs/ALGORITHMS.md §19); this service just answers honestly: a fresh quote each time, never a cached one.
- The absorb cap and the over-cap flow belong to order-booking (D-022: one re-quote of every provider, then the customer chooses). This service reports the quote and the booked fee, and answers a re-quote with a fresh quote.
- Erasure: drop-off snapshots and courier notes for a closed user (docs/ALGORITHMS.md §22).
- Added tests: expired quote refused at booking, fresh quote returned, booked fee reported, erasure.

## Built (step 10, 2026-12-03; not committed yet)
A Worker from the user-service pattern (same lib, config, lint and Workers-runtime Vitest). No contract change, no new dependency, no allow-list change.

**Entrypoints** (src/index.ts): the default entrypoint's RPC methods `quote`, `book`, `cancel`, `get` (delivery-service is not a guarded service; callers bind it at their own steps and their sdk clients enforce the contract's caller tables); fetch `GET /health` and `POST /webhooks/uber-direct` (no route: the Worker is internal until the owner approves a webhook host); queue: our inbox (`user.closed`; other types acknowledged and ignored); cron every minute: snapshot scrub, erasure answers, consumer-dedupe prune, outbox sweep. Every method validates input, `RpcMeta` and output against packages/contracts, refuses only with its declared codes (one generic message), turns anything unexpected into UNAVAILABLE, and logs codes and error names only. Events go to `delivery.outbox` in the transaction of the change and are published after each write and every minute (src/publisher.ts: order-booking, agent-orchestrator, user-service inboxes, from the contracts).

**What each does**
- `quote` (§11): every enabled provider for the store's area (`provider_config`: on/off, regions as a province or `PROVINCE:city`, priority), in parallel, each within 3 s; refusals for coverage and errors dropped; the selection rule (`rankQuotes`: lowest fee unless more than `deliveryEtaToleranceMin` slower than the fastest, read from `settings:v1` in CONFIG_KV; missing or invalid settings refuse). The ready time sent is never in the past (clamped to now, as at booking). Every quote is new from the provider and stored with its `expiresAt` (the provider's own) and the pickup and drop-off snapshots; `delivery.quoted` for each. None left: NO_COVERAGE when every provider said so, UNAVAILABLE when any failed or timed out. A quote already expired on arrival is not offered.
- Fallback (§11 step 5): this service answers NO_COVERAGE or UNAVAILABLE fast; self-delivery (a vendor-location flag, vendor-service) and then pickup are the caller's (order-booking, agent), since `quote` names no vendor.
- `book` (§19, D-060): reserve (one courier per order, a provider quote books once: CONFLICT; unknown quote NOT_FOUND; expired QUOTE_EXPIRED, never reused), then the provider's Create Delivery outside any transaction with our delivery id as its idempotency key, then record the booked fee and `delivery.created`. Nothing is reserved unless the provider is configured and the courier details are at hand; a reservation racing another (unique index) is CONFLICT. On a first attempt a definite refusal (any 4xx but 408 and 409, or a request that never reached the provider) frees the order: NO_COVERAGE, QUOTE_EXPIRED, or UNAVAILABLE for any other. An unknown outcome keeps it reserved and the same key resumes with the same delivery id; a refusal on such a retry is not trusted (the first try may have booked a courier): it stays `requested` and answers UNAVAILABLE (`book_unresolved`). The pickup time sent is never in the past. Returns the booked `feeCents` (the courier's, which order-booking compares with the fee shown; the absorb cap and over-cap flow stay order-booking's).
- `cancel`: before pickup only (INVALID_TRANSITION after, or when the provider says not cancellable on a first attempt; any other refusal UNAVAILABLE); already cancelled answers ok; the row is read with its lock, so a webhook's change is not overwritten; `delivery.cancelled` (`order_cancelled`) once; keyed. The row is marked (`cancel_requested_at`) before the provider is asked, so Uber's own `canceled` webhook landing first still reports `order_cancelled`, and after an unknown outcome a "not cancellable" answers UNAVAILABLE (`cancel_unresolved`) until the webhook settles it.
- `get`: our record, updated by the webhook.
- Webhook (src/webhook.ts): verified first (stand-in: refuses every request, below), 64 KiB at most (counted in bytes as the body streams), zod; deduped by Uber's event id in `provider_events` (status only, no payload); Uber's statuses mapped (pending → created, pickup → assigned, pickup_complete and dropoff → picked_up, delivered, canceled → cancelled, returned → failed) and applied only forward, never after an end; `delivery.assigned` with the courier's first name only (never the courier's phone; a reassignment to another courier replaces the name and publishes again), `delivery.cancelled` (`provider_cancelled`), `delivery.failed` (`returned`). A delivery not recorded yet answers 404 without recording the event, so Uber delivers it again.
- Uber Direct adapter (src/uber-direct.ts): OAuth client credentials (`eats.deliveries`), token in memory until a minute before expiry; Get Delivery Quote, Create Delivery, Cancel Delivery; through the sdk breaker; CAD whole cents only; `redirect: "manual"`; a 4xx is a refusal (known codes: no coverage, expired quote, not cancellable; any other `rejected`) except 408 and 409 (unknown outcome, as are a timeout, a network error and a 5xx); a Create that never reached Uber (no token, a 429, the breaker open) is a `not_sent` refusal, so `book` frees the order and answers UNAVAILABLE. Shares with Uber at quote time only the two addresses, points, ready time and order value; at booking also the store's name and phone, the customer's first name and phone, the drop-off notes and the items (CourierDetails).
- Erasure and retention (src/privacy.ts, §22): the snapshots carry no user id (`quote` and `book` name no user), so every minute the pickup and drop-off snapshots (the notes included) are cleared once a quote has expired and no booking whose outcome is unknown (`requested`) uses it (once booked, the courier has them, so a delivery stuck without webhooks does not hold them); fee, status and times stay. `user.closed` is recorded and answered with `privacy.erasure_completed` once no snapshot from before the closing is left (a closed user has no open order, §22).

**Stand-ins** (src/deps.ts, each fails closed): `CourierDetails` (store name and phone, customer first name and phone, items: not in `book`'s input, no contract carries them; order-booking, step 13): book answers UNAVAILABLE in a deployed Worker. The webhook verifier refuses everything until Uber Direct's signing method is confirmed. Without the three Uber secrets, `quote` and `book` answer UNAVAILABLE.

**Database** (infra/db/migrations/0026_delivery.sql; pgTAP infra/db/tests/26_delivery.sql, 47 assertions, every statement of src/db.ts verbatim as `svc_delivery_app`, test/db.test.ts keeps the texts equal; docs/RLS_POLICIES.md "delivery tables"): `provider_config` (seeded: Uber Direct on everywhere), `quotes`, `deliveries` (one per order and per quote unless `refused`), `provider_events`, `idempotency` (never pruned yet: retention comes with its job, docs/PENDING.md), `erasures`. CLAUDE.md's `payload_redacted` column is not kept: only the status.

**Tests:** test/uber-direct (the adapter against Uber's documented request and answer shapes, fake fetch), quotes (selection rule against plain quotes, regions, coverage, outage, timeout, expiry, settings), book (booked fee, expiry, fresh re-quote, idempotency, conflicts, refusals, any other 4xx, unknown outcome and a refusal after it, reservation preconditions, racing reservations, pickup time, details stand-in, cancel and its unknown outcome), webhook (verification, mapping, dedupe, out of order, unknown delivery, sizes in bytes, reassignment, provider cancel during our cancel), privacy (scrub, erasure answer, dedupe), db, worker (health, webhook refused, no outbound call, config, publisher routes). A mutation pass (the expiry check, the forward-only rule) was caught.

**Shortcuts (`shortcut:` at each spot):** the adapter's error codes and answer shapes follow Uber's API reference and are not yet checked against the sandbox; manifest item size is `small` for every item; a `requested` row (a caller that never retries, or a retry refused after an unknown outcome: `book_unresolved`) keeps its quote's snapshots and holds every later erasure answer until handled by hand, since the adapter has no `get` to reconcile it with Uber.

**Not met yet (step 10 "Done when"), not run, not passing:** the adapter's contract run against the Uber Direct sandbox (fake fetch only; no credentials); verified webhooks (the verifier is a refuse-all stand-in until the signing method is confirmed, so in a deployed Worker no status after `created` arrives); the self-delivery and pickup fallback (the caller's; not tested here). The RPC methods have no caller check of their own: who may call rests on infra/bindings/allow-list.json and its CI (delivery-service is not a guarded service; making it one is an allow-list change for the owner).

**Open [CONFIRM owner]** (docs/PENDING.md "Delivery (step 10)"): Uber Direct sandbox credentials and the sandbox contract run; how long a quote is valid (the adapter uses Uber's own `expires`); the webhook signing method and the webhook's public host (an allow-list `routes` row); how `book` gets the courier details (a contract change, or order-booking passes them); sharing the customer's phone with Uber (Uber requires a drop-off phone; Privacy Policy); the erasure reading above (or a user id in the contracts); forcing a provider by city (only disabling by region is built); who edits `provider_config` (admin-service cannot write this schema). Not built: the adapter's `get` (nothing uses it yet), `InHouseAdapter`.
