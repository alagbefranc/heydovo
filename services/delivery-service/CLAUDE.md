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
- order-booking books at `order.ready`, where the READY reply code protects the booking by SMS; cancel if the order is cancelled before pickup. D-059 moves the booking to vendor acceptance, with the pickup time set to the vendor's ready time, where Uber Direct supports a scheduled pickup; it is not built until the owner answers its three [CONFIRM]s: (1) Uber Direct scheduled pickup; (2) a reply code on an SMS accept that books a courier, since today only READY carries one; (3) how the over-cap choices work at acceptance (docs/ALGORITHMS.md §11, §19).
- Webhooks verified [CONFIRM Uber Direct signing method], deduped, mapped to our statuses.
- Share only the data couriers need (first name, address, delivery notes; phone only if the provider requires it, as disclosed in the Privacy Policy).
- Production access: build against the Uber Direct sandbox and apply for Uber Direct production access early [CONFIRM approval and timeline].

## Events
Publishes: delivery.quoted, delivery.created, delivery.assigned, delivery.picked_up, delivery.delivered, delivery.cancelled, delivery.failed.
Consumes: none directly (order-booking calls `book`/`cancel`).

## Tests
Uber Direct adapter contract tests against its sandbox, selection rule cases (written against the interface with fake providers, so a second provider can be added later), timeout and outage fallback to self-delivery and pickup, quote expiry + fee absorb, webhook verification/dedupe/out-of-order, cancellation.
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).

## Added scope (designed 2026-11-27)
- Quotes carry `expiresAt` [CONFIRM how long an Uber Direct quote is valid]. order-booking re-quotes at confirmation and at booking (docs/ALGORITHMS.md §19); this service just answers honestly: a fresh quote each time, never a cached one.
- The absorb cap and the over-cap flow belong to order-booking (D-022: one re-quote of every provider, then the customer chooses). This service reports the quote and the booked fee, and answers a re-quote with a fresh quote.
- Erasure: drop-off snapshots and courier notes for a closed user (docs/ALGORITHMS.md §22).
- Added tests: expired quote refused at booking, fresh quote returned, booked fee reported, erasure.
