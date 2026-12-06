# Hey Dovo — System design checklist

Every build step is checked against these 19 points (docs/BUILD_PLAN.md, "In every service step"). A step says, for each point that applies to it, how it is handled, or why the point does not apply. Most points are handled by the platform or by a shared package; the "Each step shows" column is what a service still has to do itself.

| # | Point | How Hey Dovo handles it | Each step shows |
|---|-------|-------------------------|-----------------|
| 1 | Load balancing | Cloudflare spreads every request; there is no load balancer to run. | Nothing to build. |
| 2 | CDN | The website and images are served from Cloudflare's edge. PIN, payment and secure pages are never cached (`Cache-Control: no-store`). | A page or route that handles personal data sets `no-store`. |
| 3 | Caching | Settings and flags are cached in KV and refreshed on `settings.changed` / `flag.changed`. Database query caching through Hyperdrive is off unless a read path is named cacheable (docs/SECURITY.md, Platform). | Any cache it adds: what is cached, for how long, and how it is invalidated. Never a cache in front of money, PIN, block or order state. |
| 4 | Rate limiting | api-gateway limits per IP, per user and per route, strictly on auth, OTP, PIN and payment routes (the contracts mark each route `standard` or `strict`). messaging-gateway limits per number. Turnstile on public forms. | Its public routes and their class; a test that the limit is reached. |
| 5 | Horizontal scaling | Workers and Queue consumers scale out by themselves; one Durable Object per conversation. Postgres scales up, not out. | No in-memory state shared between requests; long work in Queues or Workflows. One stated exception: the circuit breaker's state (packages/sdk), which is only a hint: losing it or isolates disagreeing costs a few extra failed calls, never a wrong result. |
| 6 | SQL or not | Postgres for money, orders, accounts and anything that needs a transaction; KV for config; R2 for files; Durable Objects for live conversation state. | Where each kind of data it owns lives, and why. |
| 7 | Indexes | Every query a service runs often has an index; unique keys enforce idempotency and refs. | Its indexes listed with its tables, and a test (EXPLAIN in CI against the schema) that its busiest queries use them. |
| 8 | ACID transactions | A state change and the event that reports it are written in one transaction (point 18). Ledger entries for a transaction sum to zero (deferred trigger) and are append-only. | Which writes must be atomic, and the test that proves it under concurrency. |
| 9 | Replication and backups | Supabase replication and backups; point-in-time recovery (D-059); a nightly copy of the R2 `docs` and `evidence` buckets to a backup bucket that expires copies at the retention period (24 months for dispute evidence [CONFIRM with the lawyer], D-060; R2 has no versioning, D-059); one rehearsed restore (docs/LAUNCH.md, step 3). | Nothing per service beyond keeping its migrations reversible. |
| 10 | Sharding | Not needed at launch. One schema per service means a busy service can move to its own database later without touching the others. | Nothing that reads another service's schema (golden rule 3). |
| 11 | Consistent hashing | Done by Cloudflare (Durable Object placement, Queues). | Nothing to build. |
| 12 | CAP | Money, orders, PINs, approvals and blocks choose consistency: if the database cannot be reached, refuse rather than guess (fail closed, docs/SECURITY.md rule 11). Notifications and analytics choose availability. | Which of its paths refuse on failure and which degrade, with a test for each. |
| 13 | Eventual consistency | Events are delivered at least once and can arrive out of order. Consumers are idempotent (processed event ids stored) and tolerate order: a late event never moves a state backwards. | A duplicate and an out-of-order test for every event it consumes. |
| 14 | Consensus | One database transaction decides "first action wins" (docs/ALGORITHMS.md §17); there is no distributed consensus to build. | The transition test where two doors act at once. |
| 15 | Message queues | Cloudflare Queues, one envelope (packages/contracts), retries, then a dead-letter queue with an alert. | Its producers and consumers match the contracts; DLQ alert wired. |
| 16 | Idempotency | Golden rule 9. Every write carries an idempotency key or a single-use token, or is a PIN check whose every try counts toward the lock (`counted`, `verifyVaultPin`, D-156 item 9; never retried) (enforced by the contract tests). Provider webhooks dedupe on the provider's event id. | A retried keyed write returns the same answer and moves nothing twice; a token or counted write is never retried automatically. |
| 17 | Microservices | 15 Workers, one schema and one database role each, talking only by RPC through named entrypoints and by events. | No call or binding outside its caller table (CI allow-list). |
| 18 | Circuit breakers and timeouts | Every external call has a timeout. The shared breaker in packages/sdk stops calling a provider that keeps failing for a short time and takes the documented fallback (docs/ARCHITECTURE.md, "Failure handling"). The outbox in packages/sdk publishes events from the same transaction as the state change, so a crash cannot lose one. | Each provider call wrapped in the breaker with its fallback; each event published through the outbox. |
| 19 | Observability | Structured logs with a correlationId and no secrets, Sentry, Analytics Engine metrics, alerts on auth anomalies, reconciliation mismatches and DLQ growth. Targets and on-call are on the launch track (docs/LAUNCH.md). | Its key metrics and alerts, and what "healthy" means for it (for example: texts answered within a few seconds). |

## Gaps found on 2026-11-29 and where they are closed
- **Lost events** (a state saved, then a crash before the event is published): the outbox, step 2 (packages/sdk).
- **No circuit breaker**: the shared breaker, step 2 (packages/sdk).
- **Index rule**: point 7, in every service step.
- **Health targets and on-call**: point 19, on the launch track.
