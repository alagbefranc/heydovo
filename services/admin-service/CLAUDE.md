# admin-service

## Purpose
Backend for the admin portal. Reads and acts on the platform by calling each owning service's API; owns only platform settings, flags, launch regions, approvals and the audit log.

## Owns (schema `admin`)
- `settings` (key, value jsonb, version, updated_by, updated_at) — service fee, commission defaults, ranking weights pointers, wallet limits, link TTLs, accept timeout, refund thresholds
- `feature_flags` (key, enabled, rules jsonb {cities, percentage, providers})
- `launch_regions` (id, name, polygon geography, active)
- (no `refund_approvals` table: staff approvals are kept by auth-security alone, `authsec.staff_approvals`, D-026, docs/ALGORITHMS.md §20; not built here in step 19)
- `takeover_sessions` (conversation/user, staff_id, started_at, ended_at)
- `review_items` (docs/ALGORITHMS.md §18), `endings` (what an event said has ended, 30 days) and `idempotency` (staff writes, each staff member's own)
- `audit_log` (id, actor, action, target_type, target_id, before, after, correlation_id, at) — append-only. No `ip` until the gateway passes one

## Capabilities
Dashboards (from analytics + live service queries), users, vendors and approvals (document review), live orders/bookings (cancel, reassign vendor, rebook delivery), conversations + human takeover (sends `message.send`), disputes, ledger and refunds, payout runs, settings, flags, service health grid (`/health` of each Worker), staff roles.

## Access
Cloudflare Zero Trust Access (Google as the login method, D-060) in front of the portal + Supabase Auth with mandatory 2FA + role checks (owner, support, finance, ops). Least privilege per role.

## Events
Publishes: settings.changed, flag.changed, handoff.ended (when staff end takeover).
Consumes: handoff.requested, dispute.*, chargeback.opened, payout.failed, health alerts.

## Must never
- Write to another service's schema. Skip the audit log. Let one person approve a large refund alone.

## Tests
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).
Role matrix for every endpoint, audit entries for every write, two-person approval, flag evaluation rules, settings validation and cache refresh.

## Added scope (designed 2026-11-27)
- Review queue (docs/ALGORITHMS.md §18): `review_items`, opened from `security.block_set` (including the new `inactive_reset` block), `chargeback.opened`, `refund.review_required` (`photo_refund_review`), wallet closing remainders and overdue erasures, with deadlines and assignment.
- Lifting a block and approving a refund are done by the staff member's own session against auth-security (`liftBlock`, `approveStaffAction`); this service only records the review item and the audit entry, and passes approval ids on. It never handles a staff session token for an approval.
- Chargebacks (docs/ALGORITHMS.md §21): gather the evidence pack through each owning service's API, store it in R2, submit through the wallet.
- Delivery subsidy report: net of `delivery_subsidy_expense` by day and month, by city and vendor, orders over the cap, and the `deliveryFeeAdjustmentBps` and `deliveryAbsorbCapCents` settings (docs/ALGORITHMS.md §19).
- Erasure tracking view and legal holds (docs/ALGORITHMS.md §22).
- Yearly seller report and a copy per vendor, if the accountant confirms it applies (docs/LAUNCH.md).
- New settings: `deliveryAbsorbCapCents`, `deliveryFeeAdjustmentBps`, `overCapRequoteWaitMinutes`, `overCapReplyMinutes`, `refundTwoPersonThresholdCents`, `pinResetCooldownCents`, `pinResetCooldownHours`, `simChangeHoldHours` (72 hours, D-059), the command thresholds.
- Added tests: each review kind opens, is assigned and resolves; a lift or refund attempted through this service without valid approvals fails at auth-security or the wallet; the subsidy report matches ledger fixtures; evidence pack contents.

## Decisions of 2026-11-29 (docs/DECISIONS.md)
- **Courier over the cap (D-022, D-037):** no review item and no staff decision any more. `delivery.absorbed_over_cap` raises an ops alert each time the platform absorbs more than the cap; `delivery.over_cap_cancelled` raises one when an order was cancelled because the rise passed `deliveryAbsorbMaxCents` with no reply (staff may still book the courier by hand).
- **Photo refunds over the limit (D-038):** `refund.review_required` opens a `photo_refund_review` item; staff decide (approve as a person-decided refund, or decline with a reason). Flag customers whose photo refunds repeat across several vendors.
- **Payout account changes (D-036):** record `payout_account.changed` in the audit log.
- **Staff actor (AUTH.md §6):** the review-queue methods take the verified staff `actor` built by api-gateway, not a staff id field.
- **Refunds (D-026):** goodwill refunds go to the wallet with staff approvals: one up to $100, two above, and a second approver once a staff member passes $500 approved alone in 24 hours.

## Decisions of 2026-11-30, ninth round (D-059)
- **Chargebacks:** the account's first chargeback pauses top-ups and ordering pending a support review [CONFIRM which review ends the pause and how: the `chargeback` review item is finance's evidence item, due before Stripe's deadline]. A chargeback confirmed as fraudulent closes the account, and any remaining balance goes back to the original payment method minus amounts owed (docs/ALGORITHMS.md §21). How the review's outcome reaches auth-security, the wallet and user-service is a contract change, to build.
- **Lifting freezes:** a fraud freeze set by staff is lifted by one staff member with a reason, or two when the account has open fraud or chargeback flags; the customer lifts their own "That wasn't me" freeze with no staff (docs/ALGORITHMS.md §18). The lift itself stays the staff member's own `liftBlock` call to auth-security.

## Built (step 19, the service half)

What packages/contracts names is built in full; settings and flags are built as internal, tested code that no RPC reaches yet.

- **Entrypoints** (src/index.ts): `AdminPortalApi`, which trusts the staff actor its caller passes, so api-gateway alone may bind it (guarded in infra/bindings/allow-list.json and `REQUIRED_GUARDED`; owner, 2026-12-23), with exactly the contract's three methods, `listReviewItems`, `assignReviewItem`, `resolveReviewItem`. The default export answers `GET /health`, takes consumed events (`queue`) and runs the crons (`*/15 * * * *` sweep, `41 5 * * *` purge). Every method validates input, meta and output against packages/contracts, refuses with one generic message and logs no input (src/handlers.ts); of an error, a log line holds its type and code only (`errorFields`). Ids are put in lower case at the door: the contract takes either case.
- **Review queue** (src/reviews.ts): a role sees and works on its own kinds only (`KINDS_BY_ROLE`, the same list as the RLS policies in 0048; a test compares them) [CONFIRM]: owner all; support all but `chargeback` and `wallet_close_remainder`; finance `chargeback`, `photo_refund_review`, `wallet_close_remainder`; ops `vendor_command_lock`. Asking for another role's kind is FORBIDDEN; another role's item is NOT_FOUND, since the database hides it, and the code would refuse it as FORBIDDEN if it did not. Oldest deadline first. Resolving records the outcome only: a lift or a refund approval is the staff member's own call to auth-security.
- **Deadlines** (src/sla.ts), counted from when the event happened: 4 business hours for the security kinds, 8 (one business day) for `photo_refund_review`, 3 days before Stripe's date for `chargeback`. Business hours are Monday to Friday, 09:00 to 17:00 America/Toronto, no holidays [CONFIRM]. The sweep reports each late item once a day until it is resolved (`review_item_overdue`, warn), and a chargeback from the start of the day of Stripe's own deadline at error (`chargeback_evidence_due`), that day as soon as it starts. At least once: a crash can repeat a report, not lose it. **It is a log line only: nothing sends it to anyone yet.**
- **Events** (src/events.ts): every event the contract routes here, each handled once. A lane-only sender's event is taken only from its own lane (D-058). `security.block_set` opens `sim_change`, `not_me`, `vendor_command_lock` or `inactive_reset`; `locked`, `reset_required` and `post_reset_cap` open nothing. Every freeze is a `not_me` item, the contract's only kind for them; its reason says which freeze it is and who may lift it (§18). `refund.review_required` opens `photo_refund_review`, `chargeback.opened` a `chargeback` item. The same alarm (a freeze by its cause, a refund by order, item and amount, a chargeback by its case) opens no second item while its first is unresolved.
- **One request for a person, one session** (D-237): a turn that ran again sends `handoff.requested` under another event id but the same key, so the session's id is made from the conversation and that key (`uuidOf`, a v7 id as the contracts want). Asked again it moves to the later moment and is open again; an ending after that moment is then applied. Never skip a request because one is open: a repeated ending may be about to close it. **For whoever builds taking a session over:** one opened again keeps its `staff_id` and `started_at`, so decide there what "waiting" means for it, and have a staff member's own ending written to `admin.endings` too, or a late repeat opens it again.
- **What has ended** (`admin.endings`, so the order events arrive in does not matter): `chargeback.closed` closes the case's item, and a later `chargeback.opened` leaves none open; `chargeback.opened` again with another date moves the item's deadline. `security.block_lifted` closes nothing: the item says who lifted the block and when, and staff resolve it, because §18 does not say what a lift does to an item and an open `not_me` item keeps a SIM-change block on [CONFIRM]. auth-security sends nothing when a block runs out, so the item says when it does. `handoff.requested` and `handoff.ended` open and close `takeover_sessions`.
- **Audit lines from events**: `security.block_lifted`, `payout_account.changed` (D-036), `chargeback.closed`, `payout.failed` and the two over-cap events (D-022, D-037), the last three with a warn line. Only a private lane proves its sender, so a line from the ordinary inbox is the system's and keeps the actor it named as `claimedActor`. Each line keeps `occurredAt`, when the event happened, beside its own time. The remaining events are acknowledged with no effect.
- **Audit log**: every write puts its line in the same transaction. `admin.audit_log` takes lines from `system` alone, so inside a staff transaction that one insert runs as `system` in a savepoint (src/db.ts): a second use of D-127's exception, for this table only (owner, 2026-12-23). No staff role may insert there. A trigger refuses update, delete and truncate from any role. Never holds an item's reason or resolution, or a whole phone number.
- **In one's own name**: a staff transaction sets `app.user_id` to the staff member's id, and the policies hold `resolved_by`, `updated_by`, a takeover's `staff_id`, a keyed answer's `staff_id` and the audit line's actor to it.
- **Settings** (src/settings.ts): one row per setting changed from its default, with a version. `changeSettings` (owner) takes several changes together, all or none, checked whole against `Settings`; an old version is CONFLICT, a value left out is VALIDATION_FAILED. The whole value goes to CONFIG_KV under `settings:v1` (D-057), as delivery-service reads it. If that fails the change stands and the sweep publishes it. Nothing is written to KV until a first change is made, so the value infra seeded stands. A stored value the contract no longer takes stops all publishing: every sweep then fails and logs `settings_invalid` with the setting's key.
- **Flags** (src/flags.ts): `setFlag`, `listFlags` (owner) and `flagOn` (enabled, and every rule present holds). Not published: the contract has no KV key or shape for flags.
- **Launch regions**: the table, its policies and pgTAP only.
- **Database**: infra/db/migrations/0048_admin.sql, pgTAP infra/db/tests/48_admin.sql, which runs every statement of src/db.ts as `svc_admin_app` (test/db.test.ts keeps the texts equal: change both together).
- **Tests**: `pnpm test` (deadlines, settings and flag rules, the data module, the entrypoint's surface); `pnpm test:integration` (needs Docker; CI's `integration` job): this Worker on a real Postgres with every migration, as `svc_admin_app` under RLS, with a real local KV. The producers' events are built from packages/contracts and handed to the `queue` handler (D-126); test/entrypoints.test.ts checks that wrangler.jsonc binds the inbox and the two lanes, locally and on staging.

### Open items

- [CONFIRM owner] Before any RPC reaches `changeSettings`: one owner alone could raise `refundTwoPersonThresholdCents` and `refundStaffDailyCapCents` enough to switch off D-026's two-person rule.
- [CONFIRM] What a lifted or ended block does to its item, and what a lost chargeback leaves behind: its item closes, and with it the open-chargeback risk signal of §18.
- Overdue items, failed payouts and over-cap deliveries reach nobody: they are log lines until an alert channel exists.
- No outbox relay publishes `settings.changed` and `flag.changed` (the other services read settings from KV, so they see a change without it).
- packages/contracts names no method for settings, flags, regions, the audit log, takeover, users, vendors, orders, chargeback evidence or the subsidy report. Drafts are with the owner.
- Nothing opens `exposure_limit`, `erasure_overdue` or `wallet_close_remainder` items yet: no event or method carries them.
- "Flag customers whose photo refunds repeat across several vendors" (D-038) needs the vendor in `refund.review_required`.
- `assignReviewItem` does not check that the colleague is on staff or works on that kind: no method says who is.
- The settings schema is strict: a key added to `Settings` must reach every reader before it is published, or they refuse the whole value.
- docs/ALGORITHMS.md §22 has no row for this service and `user.closed` is not routed to it: customer ids in review items, takeover sessions and the audit log, and the words staff type in a resolution, have no erasure or retention rule yet.
