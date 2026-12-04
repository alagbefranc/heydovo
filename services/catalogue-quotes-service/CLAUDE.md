# catalogue-quotes-service

## Purpose
What vendors sell and offer, how users find it, custom quotes, and the vendor ranking algorithm. Read docs/ALGORITHMS.md §1–2.

## Owns (schema `catalogue`)
- `products` (id, vendor_id, location_id, name, description, category, brand, size_label, unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock, stock_qty, image_keys, embedding vector(1536) [CONFIRM model dims], search_tsv, active)
- `services_offered` (id, vendor_id, category, name, description, pricing_type fixed|hourly|quote, price_cents, hourly_rate_cents, min_hours, callout_fee_cents, emergency_callout_fee_cents, after_hours_multiplier_bps, embedding, active)
- `quote_requests` (id, user_id, vendor_id, service_id, description, photo_keys, status requested|quoted|accepted|declined|expired, amount_cents, valid_until)
- `synonyms` (term, equivalents[], lang)
- `ranking_weights` (category, weights jsonb, version, updated_by)
- `vendor_signals_cache` (vendor_id, rating, reliability, status) from events

## Key logic
- Hybrid search: full-text (EN/FR) + pgvector, merged with Reciprocal Rank Fusion; synonym expansion.
- Ranking: filter (via vendor-service `listCandidates`) → shortlist → travel times → courier quotes (delivery-service) for top few → weighted score → top 2–3.
- `getProducts(ids)` returns live price/stock for draft re-checks.
- Embedding jobs on a Queue; never block writes on the AI call.
- Bulk upload (CSV/XLSX) validation with row-level errors.
- Quotes: request (with photos) → vendor `submitQuote` → `quote.sent` → user accepts via agent → booking draft.

## Events
Publishes: stock.changed, quote.requested, quote.sent, quote.accepted, quote.expired.
Consumes: vendor.*, review.created, settings.changed (weights).

## Must never
- Pass vendor-written text to the agent without marking it as untrusted data. Return other users' quotes.

## Tests
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).
Search relevance fixtures (incl. synonyms and French), RRF merge, ranking maths (normalisation, weights, ties, emergency weights), filter correctness, bulk upload errors, quote lifecycle, price re-check.

## Decisions of 2026-11-29 (docs/DECISIONS.md)
- **Vendor portal (D-028):** `listVendorProducts` and `listVendorServices` on `VendorPortalApi`, at most 50 per page, filters for status and date. Portal writes (`upsertProduct`, `bulkUpload`, `upsertService`, `submitQuote`) take the verified vendor `actor` and their vendor scope from it. AUTH.md §7 lets vendor staff change stock only; that method does not exist yet.

## Built (step 11, 2026-12-04)
A Worker from the user-service pattern (same lib, config, db layer, Workers-runtime Vitest). No contract change, no new dependency (the versions every service already pins), no allow-list row. vendor-service is bound (`VENDOR_SERVICE` → its `CatalogueApi` entrypoint, wrangler.jsonc; vendor-service is not a guarded service, so no allow-list row is needed) and called through packages/sdk's client (`vendorsFrom`, src/deps.ts: the contract's input and output, this service's caller table, timeouts and read retries); any failure fails closed (UNAVAILABLE).

**Entrypoints** (src/index.ts; one per caller, by composition; the default export serves `GET /health`, runs the crons and has a `queue` handler for consumed events (ack when processed or a duplicate, retry otherwise, so a broken message dead-letters), no RPC): `AgentOrchestratorApi` (searchProducts, searchServices, createQuoteRequest, acceptQuote), `McpConnectorApi` (searchProducts, searchServices), `OrderBookingApi` (getProducts), `AdminApi` (getRankingWeights), `VendorPortalApi` (api-gateway: upsertProduct, bulkUpload, upsertService, listVendorProducts, listVendorServices, submitQuote). This service is not guarded in infra/bindings/allow-list.json; until it is, the entrypoint names are the boundary (owner question, docs/PENDING.md).

Every method (src/handlers.ts) validates `(input, RpcMeta)` and its output against packages/contracts, refuses only with its declared codes (or any method's) with one generic message, turns anything unexpected into UNAVAILABLE, and logs the method, the code, an error's name and SQLSTATE only, never a search, a description or a location. Every write is keyed (`keyedWrite`, src/deps.ts, golden rule 9). Events go to `catalogue.outbox` in the transaction of the change; none carries a description, a photo or a vendor's note.

**What each does**
- Listings (src/catalogue.ts): products and services written by the approved vendor's owner or manager (staff and a vendor not approved: FORBIDDEN; another vendor's id, or a product at a location outside the actor's `locationIds`: NOT_FOUND); a sale price below the price and inside its window, checked on the product as it will be saved; upsertProduct sends the whole listing (an optional field left out is cleared) except `imageKeys`, which left out keeps the images (no image upload method yet); `stock.changed` only when stock changes; each write queues the listing's embedding in its own transaction. `getProducts` answers the live price (a running sale counts) and stock, a product of a vendor no longer approved as inactive. Vendor pages: 50 at most, newest first, only the actor's locations, status, location and date filters, an opaque cursor.
- Bulk upload (src/bulk.ts): CSV inline, all or nothing, every error by row and column (a sale window or a price at or below the sale price the product already holds is a row error too, found in the transaction and rolled back). A row naming the vendor's product at another location is a row error (the file is for one location; nothing moves). An update row changes only the columns the file names: a price-only file keeps images, description, brand, sale, stock quantity and the active flag; a new row is active unless the file says otherwise.
- Search (src/search.ts, src/finder.ts, §2): the customer's words reduced to letters and digits, synonyms added (English and French, phrases up to 4 words), full text in English, French and `simple` over a generated `search_tsv`, pgvector when an embedder exists, merged with RRF (k = 60), over the 20 nearest candidates vendor-service's `listCandidates` gives, as an anonymous customer (RLS: active listings of approved vendors). No candidate at all is NOT_SERVED (§1 step 4); candidates but no match is an empty list.
- Ranking (src/ranking.ts, §1): each signal normalised across the shortlist, Σ weight × signal / Σ weights, the Bayesian rating (C = 10; an unrated vendor gets the mean, not the bottom), reliability 0.5 accept + 0.5 on time, familiarity as yes/no (not spread across the shortlist, so with no familiar vendor nobody gains from it), emergency weights for emergency trades, ties by travel, rating, id; weights per category from `ranking_weights` (newest version), §1's defaults otherwise.
- Embeddings (src/jobs.ts): jobs written with the listing, made by the minute cron outside any transaction, 20 a run, a failure retried after 10 minutes, a later edit embedded once as edited.
- Quotes (src/quotes.ts): request (an approved vendor's service; with up to 5 photo keys, each messaging-gateway's `inbound/<message id>/<n>` and nothing else; that the message is the customer's is not checked here) → `submitQuote` by the vendor (owner or manager) → `acceptQuote` by the customer (`quote.requested`, `quote.sent`, `quote.accepted`); a step out of order is INVALID_TRANSITION, accepting past validity QUOTE_EXPIRED, the minute cron expires them (`quote.expired`). Another's quote, or one erased (§22), is NOT_FOUND. Accepting a quote of a vendor no longer approved is FORBIDDEN (D-040). Accepting moves no money; the booking draft is order-booking's.
- Erasure (§22, src/events.ts, src/jobs.ts): `user.closed` erases the user's quote descriptions and photo keys (the quote itself stays under the user id) and their keyed answers; the daily cron does the same for requests older than 12 months, and prunes keyed answers and consumed event ids after 30 days. The photo objects themselves are messaging-gateway's (`inbound/<id>/n` in the media bucket, erased by its own `user.closed` handler, D-119).
- Vendor documents: `vendor.document_expiring` and `vendor.document_expired` are acknowledged and change nothing (listCandidates already leaves out a vendor whose documents are not valid; its paused categories are vendor-service's).
- Vendor status: vendor-service's `vendor.*` events kept in `vendor_signals_cache`, forward only by event time (at the same instant a status that is not approved wins); a pause or resume of one location (with `locationId`) does not change the vendor's status; RLS and search hide every vendor that is not approved (D-040).

**Stand-ins** (each fails closed): no embedder (search is full text only, jobs wait: the model is [CONFIRM]).

**Database** (infra/db/migrations/0027_catalogue.sql; pgTAP infra/db/tests/27_catalogue.sql, 126 assertions, every statement of src/db.ts verbatim as `svc_catalogue_app`; test/db.test.ts keeps the texts equal; docs/RLS_POLICIES.md "catalogue tables").

**Tests:** test/catalogue, bulk, search, ranking, finder, quotes (in-memory store, test/memory-store.ts, with packages/sdk's typed fake of vendor-service), db, entrypoints (`pnpm test`). test/integration (`pnpm test:integration`, vitest.integration.config.ts; needs Docker: skipped with the reason without it, a failure in CI; not yet in CI): no fakes (the owner, 2026-12-04): a throwaway Supabase Postgres with every migration (scripts/db-migrate.sh), this Worker as `svc_catalogue_app` and vendor-service's real Worker (bundled by Wrangler) as `svc_vendor_app` behind the real `VENDOR_SERVICE` binding; checks searchProducts (vendor-service's candidates, profile and PostGIS distance; a paused vendor hidden), NOT_SERVED from a real empty `listCandidates`, and searchServices with `getAvailability`'s first slot. The seed writes vendor-service's rows and `vendor_signals_cache` as the database superuser (no method approves a vendor without staff review and Supabase; no Queue delivers `vendor.*` yet). Each Hyperdrive client has an `error` listener: pg-cloudflare reports the socket closing after `end()` as an `error` event, an unhandled rejection otherwise (found by test/integration).

**Shortcuts (`shortcut:` at each spot):** travel time is straight-line distance; no courier quote in product ranking (delivery-service's `quote` needs a drop-off address the search input does not carry); familiarity counts for no one (no user in the input); the platform mean rating is the shortlist's; vendor calendar days are UTC days; XLSX refused (a new dependency) and the CSV columns are upsertProduct's field names; NOT_ELIGIBLE (licences) not checked; review.created and settings.changed not consumed; no queue consumer bound (the `queue` handler exists; the binding is an allow-list row) and no outbox publisher; embedding jobs on a table and the minute cron, not a Queue (until AI Gateway is bound); `user.closed` is handled but this service is not among its consumers in packages/contracts, so it answers no `privacy.erasure_completed`.

**Independent review (2026-12-04):** fixed: bulk and partial updates wiping fields; location scope on update and lists; accepting a quote of a vendor no longer approved, and quoting or accepting an erased one; photo keys' shape; a location pause hiding the whole vendor; a bulk sale-rule error refusing the whole file without a row; same-instant vendor events (fail closed); NOT_SERVED; familiarity inflating scores; the job time from the clock; the `queue` handler. Open: erasure in a deployed Worker (contract and allow-list, owner), bulk size and statement count, French row messages, a `requested` quote never expiring, embedding job growth. Not changed: the idempotency key is unique per method across actors (a reuse by another actor is IDEMPOTENCY_KEY_REUSED, its hash includes the actor, so nothing leaks).

**Open (owner, docs/PENDING.md "Step 11"):** the contract change for erasure and the consumer queue's allow-list row; when a `requested` quote expires; the bulk size limit; Mapbox travel times (D-104 item 6 vs D-103's single caller); the allow-list rows; the embedding model and dims; the quote text retention period; the bulk template columns and XLSX.
