# analytics-service

## Purpose

Collects events into a pseudonymised warehouse and serves metrics to the admin portal.

## Owns

- Schema `analytics` (Postgres; Analytics Engine cannot correct or delete a row, which late events and erasure need): facts keyed by random ids that only a keyed hash (HMAC, `PSEUDONYM_KEY`) of the user, vendor, order or refund id leads to. No names, phone numbers, addresses, message text or raw ids.

## Metrics

The full list the reports aim at: onboarding funnel and drop-off per step, time to first order, orders and bookings per day/week, GMV, revenue (service fees + commission), average order value, repeat rate, delivery cost ratio, net delivery subsidy per month, vendor accept and on-time rates, agent handoff rate, share of requests completed without a human, time from request to confirmation, PIN lockouts, refunds and disputes rate. "Reports" says what is built, "Not computed" what the events cannot give and why.

## Events

Consumes: every event whose contract lists this service ("Built" says which are kept and which only acknowledged). Publishes: `privacy.erasure_completed`.

## Must never

- Store personal data or allow re-identification in reports.
- Show a number the events cannot support, or an estimate that does not say it is one.

## Tests

Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).
Pseudonymisation, metric calculations on fixtures, late/duplicate events, retention jobs.

## Added scope (designed 2026-11-27)

- Metric: net delivery subsidy and orders over the absorb cap (docs/ALGORITHMS.md §19). The subsidy is not computed, the orders only in part: see "Not computed".
- Erasure: nothing to erase by name; answer `privacy.erasure_completed` so user-service can close the request (docs/ALGORITHMS.md §22).

## Built (step 20)

- **Worker** (src/index.ts): `GET /health`, the `queue` handler, and one daily cron (`41 6 * * *`: the unsent erasure answers, then retention). No RPC entrypoint yet: the reports are internal code until packages/contracts has read methods for admin-service. Without a pseudonym key `/health` answers 503 and every message goes back to the queue.
- **Queues** (wrangler.jsonc, D-245): it reads its inbox and the wallet's lane, in batches of 10, at most two at once of each: with the daily job, the five database connections it has (D-227), which test/queues.test.ts adds up. A read entrypoint for admin-service will need its share of them. A failure that is not the message's own (the database, a missing key) waits 30 s, 2.5 min, 12.5 min, then an hour, and after the fifth delivery goes to its dead-letter queue, which nothing reads and which keeps it 4 days. A message it can never take goes there in about two minutes. It sends one thing, the answer to an erasure, to user-service's inbox.
- **Staging** (D-245): deploy-staging.yml deploys it after the binding check; no route, so no `/health` over HTTP. An event it takes leaves no log line, but an erasure does (`erasure_done`, a count and never who): look at the queues' backlog and at `analytics.processed_events`. The deploy step stops first when the Worker does not hold `PSEUDONYM_KEY_V1`. **To stop it**, pause delivery on both queues (`wrangler queues pause-delivery <queue>`; `resume-delivery` starts it again): what comes meanwhile waits, 4 days in the inbox and 14 in the lane. Taking the consumers out of wrangler.jsonc, or reverting the change, does not stop it: a deploy never removes a consumer. Never stop it by removing its key: everything waiting would go to the dead-letter queue.
- **Pseudonyms** (src/pseudonym.ts, src/config.ts): HMAC-SHA256 over `<kind>:<id>`, kind user, vendor, order or refund, so the same UUID in two kinds never matches. The hash leads, in `pseudonyms`, to a random id made here; facts carry only the random id. Keys are `PSEUDONYM_KEY_V1` to `_V9`; a placeholder (few different characters, or one piece repeated) refuses to serve.
- **Rotation**: add the next version and keep the old one. Every link is written under every version the Worker holds, and one found under some is written under the others, so Workers with and without the new key can run together and a rollback loses nobody. Removing a version loses the link of whatever was not seen since the next one came (that person would count as a new one), so keep it until the facts from before have aged out. **Rotating does not contain a leaked key**: links made with it stay, and new ones are still written under it, for as long as it is held. Containing one means removing that version and deleting its rows from `pseudonyms`, which splits everyone not seen since.
- **Order and refund ids are treated like user ids**: both lead to a person in order-booking's and the wallet's tables. Booking and hold ids, order refs, location ids, reason texts, items and event contents are not kept at all. The raw ids of handled events are kept 90 days in `processed_events` (duplicates), as in every service; they name no one by themselves.
- **Facts** (src/events.ts, src/db.ts, migration 0049): `people` (when each onboarding step first happened), `orders` (when each step happened, who cancelled, the pre-tax items and service fee as confirmed), `refunds` (reason kind and amount), `over_cap`. Kept from 13 events: user.registered, user.updated, user.verified, user.closed, order.draft_created, order.confirmed, order.accepted, order.declined, order.cancelled, order.completed, delivery.absorbed_over_cap, delivery.over_cap_cancelled, refund.issued.
- **Any order, any number of times**: an event is handled once (`processed_events`, same transaction as its fact), and a refund once however it is sent again (its own link). Each step keeps its earliest time, with what that same event said (who cancelled, the amounts, the rise), and a fact may come before the order or person it belongs to. Times are the events' own (`occurredAt`), never the arrival. Reports read the facts when asked, so a late event changes the day it happened. The one exception is an erased person (below).
- **Locks** (src/db.ts `lock`, `alone`): an event shares one lock for the whole warehouse and then holds the ids it names; an erasure and each batch of the retention hold the warehouse alone. So they never meet halfway and cannot deadlock. Take them first and in that order in anything new that writes. Postgres stops a statement, a wait for a lock included, after 4 seconds; the event is then tried again.
- **Lanes** (D-058): `refund.issued` counts only from `heydovo-<env>-analytics-service-from-wallet`, everything else only from the ordinary inbox; the other way round it is retried and dead-lettered, never stored.
- **Erasure** (§22): `user.closed`, in one transaction, deletes the person's row, empties their link and those of their orders and refunds, and answers `privacy.erasure_completed`. Their orders and refunds stay, for nobody: no id leads to them, even with the key and order-booking's or the wallet's tables. (Someone holding order-booking's table could still match a row by its exact time and amount, and learns nothing that table does not already say.) The empty links stay 90 days.
- **What arrives after an erasure is dropped**, whatever it is: a late refund of an erased person is missing from the totals, and an order still open would never show as completed (§22 closes no account with an open order). An order first heard of after its person was erased is not kept. An erased person also leaves the numbers about people (customers, repeat rate, onboarding), past periods included; the orders and money already counted stay.
- **Retention** (src/jobs.ts, daily): an order, with its refunds and over-cap facts, goes 25 months after the last event about it [CONFIRM the period], a person likewise and only once no order or refund of theirs is left; empty links and handled event ids after 90 days. In batches of 500 and in parts: a part that fails is logged (`retention_failed`, with its name) and the others still run, then the job ends as a failure.
- **RLS**: every table forced, system actor only (docs/RLS_POLICIES.md). Staff read nothing directly: that needs an owner decision on roles, with the read contract.
- **Logs**: codes, counts and event types; the logger also drops any field named like an id, hash or reason.

### Acknowledged, nothing kept

| Event | Why |
|---|---|
| booking.confirmed, booking.completed, booking.cancelled, dispute.opened, dispute.resolved | Received since the owner's decision of 2026-12-23 (docs/CONTRACTS.md, "Changes for the menu import and the reports"); no fact or report of them is built yet. When one is, the free-text `reason` of booking.cancelled and the `approvalIds` of dispute.resolved are still never stored or logged |
| consent.changed, flag.changed, settings.changed, message.received | No metric in the list uses them |
| hold.created, hold.captured, hold.released, wallet.topped_up | Payment steps, not sales: the order's own events carry the amounts; there are no top-ups since D-089 |
| order.collected, order.delivered | `order.completed` follows both |
| refund.review_required | A review item, not a refund |
| review.created, review.hidden, stock.changed | No metric in the list uses them |
| vendor.applied, vendor.approved, vendor.paused, vendor.resumed, vendor.status_changed, vendor.updated | No vendor onboarding metric in the list |

A new event in the contracts that lists this service fails test/events.test.ts until it is put in one list or the other.

### Reports (src/metrics.ts)

Days, weeks (from Monday) and months are cut at midnight in `REPORT_TIME_ZONE` (America/Toronto), stated only there. A period is at most 366 days and starts at most 24 months back; a report Postgres cannot finish in 4 seconds is stopped there. Rates are integer basis points, null when there is nothing to divide by.

| Report | What it counts |
|---|---|
| `orders` | Confirmed on the day of confirmation. Completed orders, GMV (pre-tax items as confirmed) and service fees on the day of completion. Average order = GMV over completed orders with amounts; `withoutAmounts` counts completed orders whose confirmation never came |
| `customers` | People with a completed order in the period; repeat = two or more in the same period. Orders of erased people are counted apart |
| `onboarding` | People registered in the period: reached each step up to now, and reached the step before but not this one. Registration to first confirmed order, median and 90th percentile |
| `confirmations` | First summary shown to confirmation: share and time |
| `vendorAnswers` | Orders confirmed in the period: accepted, declined, lapsed (cancelled by the system before an answer, for any reason: the event has no fixed one, so not only a missed deadline), withdrawn (by the customer or staff first), waiting. Rate = accepted over accepted, declined and lapsed. All vendors or one |
| `refunds` | Refunds issued, by order or booking and reason; share of the orders completed in the period with a refund. Not a refund that arrived after its person was erased |
| `overCap` | Orders over the absorb cap that the platform absorbed or cancelled itself, with the whole rise |

No report returns a row about one person or one order. At low volume a day's total can still be one order's: whoever shows these numbers must know that.

### Not computed

Each needs a contract change (the owner's); none is approximated. The change of 2026-12-23 brings bookings, disputes and, on `order.completed`, the final amounts and the two times for the on-time rate, once order-booking-service sends them, and the read methods for admin-service (`analyticsServiceMethods`). Nothing here uses them yet.

- **Net delivery subsidy per month**, and the delivery cost ratio: no event carries the booked courier fee, so rises within the cap, lower fees kept and extras paid by customers are all unseen. `overCap`'s rises are not the subsidy.
- **All orders over the absorb cap**: `delivery.over_cap` does not list this service, so an order where the customer paid the extra, chose pickup or cancelled is not in `overCap`.
- **Commission, so revenue**: no event carries it; the reports give service fees only.
- **GMV after changes**: an item refunded or replaced after confirmation is not in the events, so GMV is as confirmed.
- **Bookings** (per day, GMV, average): `booking.*` does not list this service.
- **Vendor on-time rate** (`order.ready`), **handoff rate and requests completed without a human** (`handoff.*`), **PIN lockouts** (`pin.*`), **disputes rate** (`dispute.*`): not received.
- **Request to confirmation**: the request itself is in no event; `confirmations` starts at the first summary.
- **Money returned before a charge** (a released hold) is not a refund and not in `refunds`.

### Tests

- Unit (`pnpm test`): keys and pseudonyms, the event lists against the contracts, the publisher, the logger, the Worker's handlers, that every SQL statement is the one pgTAP runs, and wrangler.jsonc's queues against Terraform's lanes, the contracts and the connection limit, with this service's step in deploy-staging.yml.
- Real (`pnpm test:integration`, needs Docker; CI's `integration` job): this Worker on a real Postgres with every migration, as `svc_analytics_app` under RLS. Reports on fixtures; the same month in order, reversed, repeated, shuffled and concurrent; erasure; a new key beside the old one and rolled back; lanes; logs; retention; the real local queues, from the inbox and the lane to the answer in user-service's inbox; and events held open on the real database while an erasure or the retention runs.
- `infra/db/tests/49_analytics.sql`: shape, RLS, constraints and every statement.

### Open items

- Nothing watches its dead-letter queue yet (docs/PENDING.md, Step 17: one check in ops-monitor over all of them).
- The read contract for admin-service, and which staff roles may read reports.
- The retention period [CONFIRM].
- Rotation every 90 days (docs/ENV.md rule 7) uses up nine versions in 27 months, just over the 25 the facts are kept: a longer interval for this key is the owner's to confirm.
- The events and fields listed under "Not computed".
