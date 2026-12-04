# reviews-disputes-service

## Purpose
Ratings and reviews after completed orders/jobs, vendor replies, and dispute cases with outcomes that drive refunds.

## Owns (schema `reviews`)
- `reviews` (id, ref_type, ref_id UNIQUE, user_id, vendor_id, rating 1–5, text, lang, status published|hidden, vendor_reply, vendor_replied_at, created_at)
- `disputes` (id, ref_type, ref_id, user_id, vendor_id, reason missing|wrong|damaged|spoiled|not_delivered|quality|no_show|other, description, evidence_keys, status open|awaiting_vendor|awaiting_customer|resolved|rejected, outcome full_refund|partial_refund|replacement|none, refund_cents, liable vendor|courier|platform, resolved_by, sla_due_at, timestamps)
- `dispute_messages` (dispute_id, author_type, text, at)

## Key logic
- Review prompt sent by the agent after COMPLETED; one review per order; vendor may reply once; moderation filter (abuse, personal data) → hidden pending review.
- Disputes: open within policy windows (24 h products, 7 days trades); vendor response window 48 h; SLA 3 business days; evidence photos in R2.
- Resolution emits `dispute.resolved {refundCents, liable}`; order-booking computes and requests the refund; vendor-liable amounts are charged to vendor payable.

## Events
Publishes: review.created, review.hidden, dispute.opened, dispute.updated, dispute.resolved.
Consumes: order.confirmed, booking.confirmed (whose and which vendor), order.delivered, order.collected, order.completed, booking.completed, booking.no_show (eligibility), chargeback.opened, chargeback.closed (legal holds), user.closed (erasure).

## Tests
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).
Eligibility windows, single review per order, moderation, SLA timers, outcome → refund event, access control (users see own, vendors see theirs).

## Added scope (designed 2026-11-27)
- A resolution that refunds is a decision by a person: `resolveDispute` records the staff approval ids (one up to `refundTwoPersonThresholdCents`, two above it, D-026; docs/SECURITY.md's "at or above" wording differs and is left for the owner) and carries them in `dispute.resolved` (docs/ALGORITHMS.md §20).
- Erasure consumer (docs/ALGORITHMS.md §22). After deleting an evidence file (erasure, or the end of its 24 months, D-060), call r2-backup's `EvidenceCopiesApi.eraseCopies` with its key, so its backup copies go too (D-061).

## Decisions of 2026-11-29 (docs/DECISIONS.md)
- **Vendor portal (D-028):** `listVendorReviews` on `VendorPortalApi`, at most 50 per page, filters for status and date. `replyToReview` and the vendor side of `addDisputeMessage` take the verified vendor `actor`; `hideReview` and `resolveDispute` take the verified staff `actor`.

## Built (step 15, overnight 2026-12-04; not yet committed or reviewed by the owner)
- **Entrypoints** (src/index.ts), one per caller, by composition: `AgentReviewsApi` (agent-orchestrator: createReview, openDispute, the customer's addDisputeMessage), `AdminReviewsApi` (admin-service: hideReview, staff addDisputeMessage, resolveDispute), `VendorPortalApi` (api-gateway: replyToReview, listVendorReviews, the vendor's addDisputeMessage). Each door accepts only its own author type. The default export answers `GET /health` and runs the crons (`*/15 * * * *` timers, `23 5 * * *` daily job). Every method validates input, meta and output against packages/contracts, refuses with one generic message and logs no input (src/handlers.ts).
- **Reviews** (src/reviews.ts): one per completed order or booking (`refs.completed_at`), by its own customer; one vendor reply (owner or manager of an approved vendor); support or owner hide; vendor list at most 50 a page with status and date filters. Moderation (src/moderation.ts) is deterministic code: a review or reply that may hold personal data (email, web address, phone, card) or abuse is stored `hidden` (a reply: held), never refused; card numbers (13–19 digits, Luhn) are masked in every stored text.
- **Disputes** (src/disputes.ts): open within 24 h of fulfilment for orders, 7 days for bookings (fulfilment = delivered, collected, completed, or a booking's no-show), reasons matched to the ref type, one per ref; evidence keys must sit under the dispute's own order or booking (`order/{orderId}/...`, `booking/{bookingId}/...`, so nobody can name another case's photo) and exist in the private R2 bucket (`head` only, never a read of the bytes, keys that climb out refused); status `awaiting_vendor` with a 48 h vendor window and an SLA of 3 business days. A vendor's answer (or the customer's, when awaiting them) moves it back to `open`. `resolveDispute`: support, finance or owner (never ops, docs/AUTH.md §7); a refund needs one staff approval id up to `refundTwoPersonThresholdCents`, two distinct ones above it (else STAFF_APPROVAL_REQUIRED); approvals with no refund are refused; a refund above the table's bound ($1,000,000) is VALIDATION_FAILED; the ids travel in `dispute.resolved` (§20). This service moves no money. Two requests racing for the same ref get CONFLICT (the unique key), not UNAVAILABLE.
- **Timers and privacy** (src/jobs.ts): every 15 minutes a dispute past its vendor window goes back to `open` (`dispute.updated`), one past its SLA is flagged once and logged at warn. `user.closed` → erasure, unless a legal hold stands (an open dispute or an open chargeback of that customer, D-059): the customer's link removed from reviews, refs, disputes and chargebacks, dispute descriptions, resolution notes and messages deleted, hidden review text (moderation's or staff's) nulled, keyed answers deleted, `privacy.erasure_completed`. Evidence goes only once the dispute and chargeback windows have passed (§22's R2 row): that of disputes closed more than 180 days ago (`CHARGEBACK_WINDOW_MS` [CONFIRM]) at once (originals, then their backup copies through r2-backup's `EvidenceCopiesApi.eraseCopies`, D-061); the rest stays (message photos kept in `evidence_retained`, since the messages go) until the daily job deletes it when the window ends. The erasure is one transaction holding the customer's and the evidence transaction locks, which a new dispute and every `chargeback.opened` also take, so a hold that lands meanwhile waits rather than finding the evidence half gone. A confirmation or chargeback arriving after a completed erasure keeps no customer id. Daily (under the evidence lock): evidence of disputes closed 24 months ago (D-060) or of an erased customer's disputes past the chargeback window, unless a chargeback on the same ref is open; pending erasures retried; keyed answers older than 30 days purged.
- **Events** (src/events.ts): consumes order.confirmed/booking.confirmed (who and which vendor; order.confirmed lists this service as a consumer since step 15, additive), order.delivered/collected/completed, booking.completed/no_show, chargeback.opened/closed (the wallet's private lane), user.closed; each once (processed_events). Queues keep no order: a fulfilment before its confirmation, or a chargeback's closing before its opening, is refused UNAVAILABLE without being recorded, so the queue redelivers it (dead-lettered after its retries, for ops to replay). Publishes through the outbox: review.created, review.hidden, dispute.opened, dispute.updated, dispute.resolved, privacy.erasure_completed.
- **Database**: migration infra/db/migrations/0030_reviews.sql (refs, reviews, disputes, dispute_messages, chargebacks, evidence_retained, erasures, idempotency; 25 policies; two triggers holding which columns each actor may change: a party to a dispute moves only its status, a vendor writes only its reply, staff only the hide), pgTAP infra/db/tests/30_reviews.sql (63 assertions; runs every statement of src/db.ts as `svc_reviews_app`); docs/RLS_POLICIES.md "reviews tables" (the points beyond the summary rows are proposed, awaiting the owner).
- **Tests**: test/reviews, disputes, privacy, entrypoints, db (Vitest in the Workers runtime, an in-memory store mirroring the RLS rules).

### Open items
- No queue consumer is bound yet (`handleEvent` is built and tested; the inbox queue and the wallet lane go in wrangler.jsonc with their dead-letter queue when the queues are wired), and no outbox relay publishes the outbox yet (as the other services so far).
- The settings KV is not bound: `refundTwoPersonThresholdCents` is the contract default (`SETTINGS_DEFAULTS`) until admin-service owns settings (step 19).
- Business days skip weekends only; statutory holidays [CONFIRM which calendar].
- The moderation word list is a stand-in until the owner gives the moderation policy [CONFIRM]; support can hide anything it misses.
- Who uploads evidence into R2 (the customer's photos from messaging-gateway, the vendor's from the portal) and under which key scheme is for those steps; this service only checks the keys exist.
- An order fulfilled before this service existed has no confirmation here: its fulfilment is retried and then dead-lettered (none before launch).
- A refund outcome is final here before the wallet redeems its approvals with auth-security: if they are refused (expired, same staff member, not bound to this refund), the dispute stays `resolved` and nothing reopens it. Closing this needs a contract change (an approval check before resolving, or a refund-refused event back) and touches auth: for the owner (docs/overnight/step-15-decisions.md, decision 6).
- `awaiting_customer` is in the contract but no method sets it yet (staff asking the customer for more is a later admin-service step).
- A fraud review (§22's third legal hold) is not seen here: no event tells this service of one [CONFIRM which event].
- The chargeback window (180 days from the resolution) and the evidence key scheme (`{refType}/{refId}/...`, for messaging-gateway and the vendor portal to upload under) are overnight choices for the owner.
- Chargebacks are kept only as legal holds; showing them to staff next to the dispute is admin-service's (step 19).
- Decisions taken overnight: docs/overnight/step-15-decisions.md.
