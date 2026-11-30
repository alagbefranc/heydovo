# Hey Dovo — Contracts (APIs, events, agent tools)

The source of truth is `packages/contracts` (zod schemas + TypeScript types). This file is the human-readable map; the full field-by-field reference is generated into `packages/contracts/REVIEW.md`.
Change the schema first, version it, and keep old versions working until every consumer has moved.

## Conventions
- Internal sync calls: Workers RPC methods on each service's `WorkerEntrypoint`, called through service bindings with clients from `packages/sdk`.
- External (web apps): REST JSON through api-gateway at `/api/<service>/...`. Only methods the contract marks as web-facing get a route; every other RPC method is internal.
- Every call carries `correlationId`; every write carries `idempotencyKey`.
- Each RPC method takes one input object and returns one output object. Where this file writes positional arguments (`capture(holdId, splits)`), they are fields of that object with the same names. `correlationId` travels beside the input, not inside it. A write may go without `idempotencyKey` only when a single-use token, code or approval in its input already makes a repeat safe (for example `verifyPin`).
- Every contract is a v1 draft until its service is built and its table in `REVIEW.md` is reviewed; then it is published and never changes (a change is a new version beside it).
- A web-facing method names its proof (a link purpose, optionally confirmed by OTP; a vendor session, approved vendors only unless it is an onboarding route; an applicant session for sign-up; a staff session), its rate-limit class, whether it needs Turnstile, and the fields a browser can never send; api-gateway fills those from the verified proof.
- **Who is acting** travels as the verified `actor` (docs/AUTH.md §6), built by api-gateway or agent-orchestrator, never taken from a request body: `VendorActor {kind, id, vendorId, role, locationIds, via}`, `StaffActor {kind, id, role, via}`, `CustomerActor`, `SystemActor`. Vendor-portal methods take their vendor scope from it. Internal customer methods keep `userId`.
- **Codes (D-048):** reply, alert and step-up codes (`ActionCode`) are 3 characters from the no-lookalike alphabet with at least one letter and one digit, never digits followed only by letters; pickup codes (`PickupCode`) have at least one letter and one digit. So an ordinary word or time ("YES", "THE", "5PM") is never a code, and a mistyped code is re-prompted, never counted as a wrong try.
- **Tokens:** a link token reaches only api-gateway and auth-security (docs/DECISIONS.md D-021): the gateway resolves it, then calls the service with the verified user and the ref bound to the link. A session token reaches only auth-security, with no exception: the wallet's payout setup takes the verified actor (D-036).
- **Entrypoints:** each service exposes named entrypoints per caller group; api-gateway binds `SecurePagesApi`, `VendorPortalApi` or `AdminPortalApi`. The wallet's table is in services/wallet-payments-service/CLAUDE.md (docs/AUTH.md §6).
- Errors: `{ error: { code, message, requestId, details? } }`. Codes are UPPER_SNAKE, for example `INSUFFICIENT_FUNDS`, `SUMMARY_CHANGED`, `PIN_LOCKED`, `PIN_RESET_REQUIRED`, `PIN_RESET_HOLD`, `LINK_EXPIRED`, `VENDOR_CLOSED`, `NOT_SERVED`, `INVALID_TRANSITION`.
- Money: `{ amountCents: int, currency: "CAD" }`. Ids: UUID v7. Phones: E.164. Times: ISO 8601 UTC.
- Event type names: `<entity>.<past_tense>`; version lives in the envelope.

## Event envelope
```ts
{
  id: string;            // uuid v7
  type: string;          // e.g. "order.confirmed"
  version: number;       // schema version, starts at 1
  occurredAt: string;    // ISO UTC
  correlationId: string;
  idempotencyKey: string;
  actor: {
    kind: "user" | "vendor" | "staff" | "system" | "agent";
    id?: string;         // the user, the vendor staff member, or the Hey Dovo staff member
    via?: "portal" | "admin_portal" | "sms" | "rcs" | "whatsapp" | "voice" | "mcp" | "system"; // the door it came through
  };
  data: Record<string, unknown>; // validated by the event's zod schema
}
```

## Events
| Event | Producer | Main consumers | Key data |
|-------|----------|----------------|----------|
| message.received | messaging-gateway | agent-orchestrator, analytics | fromE164 or fromBsuid, channel, type, textRedacted, redactions? (kinds only, never the digits), buttonId?, listRowId?, location?, mediaRefs, providerMessageId |
| message.send | agent, notification | messaging-gateway | toE164 or toBsuid, channel?, text (full plain-text version), buttons?, linkButton?, list?, locationRequest?, templateKey?, templateVars?, mediaRefs?, priority |
| message.delivered / message.failed | messaging-gateway | agent, notification | messageId, error? |
| messaging.opted_out / messaging.opted_in | messaging-gateway | user-service, notification | phoneE164, keyword |
| security.secret_exposed | messaging-gateway | auth-security, agent | phoneE164 or bsuid, kind (pin, otp, card) |
| handoff.requested / handoff.ended | agent-orchestrator | admin-service, notification | userId, reason, conversationId |
| user.registered / user.updated / user.verified / user.closed | user-service | agent, analytics, notification | userId, changedFields |
| consent.changed | user-service | notification, analytics | userId, kind, granted, version |
| auth.phone_verified | auth-security | user-service | userId, phoneE164 |
| pin.set / pin.reset | auth-security | user-service, agent, notification | userId, spendHoldUntil? |
| pin.verified | auth-security | order-booking | userId, linkId, approvalId, refType, refId, amountCents, summaryHash |
| pin.failed / pin.locked | auth-security | agent, notification, admin | userId, attemptsLeft |
| auth.reverify_required | auth-security | user-service, agent | userId, reason |
| vendor.applied / vendor.approved / vendor.paused / vendor.resumed / vendor.updated | vendor-service | catalogue, notification, admin, analytics | vendorId, status |
| vendor.document_expiring / vendor.document_expired | vendor-service | notification, catalogue | vendorId, docKind, expiresAt |
| stock.changed | catalogue | analytics | productId, inStock |
| quote.requested / quote.sent / quote.accepted / quote.expired | catalogue | agent, order-booking, notification | quoteId, userId, vendorId, amountCents |
| order.draft_created | order-booking | analytics | orderId, totals |
| order.awaiting_payment | order-booking | agent | orderId, method, linkUrl? |
| order.confirmed | order-booking | notification (vendor), agent, analytics | orderId, vendorId, fulfilment, totals |
| order.accepted / order.declined | order-booking | agent, analytics | orderId, reason? |
| order.substitution_proposed / order.item_refunded | order-booking | agent | orderId, items |
| order.ready | order-booking | agent | orderId, readyAt, pickupCode? (pickup orders only; never logged or stored by the consumer) |
| order.collected / order.delivered / order.completed | order-booking | agent, reviews, analytics | orderId |
| order.cancelled | order-booking | agent, notification, analytics | orderId, by, reason, refundCents |
| booking.confirmed / booking.on_the_way / booking.started / booking.final_quote_sent / booking.completed / booking.cancelled / booking.no_show | order-booking | agent, notification, reviews | bookingId, details |
| payment.succeeded / payment.failed | wallet | order-booking, agent | refType, refId, amountCents, method |
| wallet.topped_up | wallet | agent, analytics | userId, amountCents, balanceCents |
| hold.created / hold.captured / hold.released | wallet | order-booking, analytics | holdId, refId, amountCents |
| refund.issued | wallet | agent, notification, analytics | refType, refId, amountCents, destination |
| payout.sent / payout.failed | wallet | notification (vendor), admin | vendorId, amountCents, period |
| chargeback.opened | wallet | admin, reviews-disputes | userId, refId, amountCents |
| delivery.quoted / delivery.created / delivery.assigned / delivery.picked_up / delivery.delivered / delivery.cancelled / delivery.failed | delivery | order-booking, agent | deliveryId, orderId, provider, etaAt, trackingUrl |
| review.created / review.hidden | reviews-disputes | vendor-service (stats), catalogue, analytics | vendorId, rating |
| dispute.opened / dispute.updated / dispute.resolved | reviews-disputes | order-booking, admin, notification | disputeId, refId, outcome, refundCents, liable |
| settings.changed / flag.changed | admin-service | all (cache refresh) | key |

**Queues (D-057).** Each service has its own inbox queue (`heydovo-<environment>-<service>`) and a dead-letter queue (`…-dlq`); its Worker is the inbox's only consumer. A producer puts each event in the inbox of every service the table above lists as a consumer (`settings.changed` and `flag.changed`: every service), through packages/sdk `queueSender` routes. **Private lanes (D-058):** the events only auth-security or the wallet may publish (`pin.*`, `auth.*`, `security.block_*`; `payment.*`, `hold.*`, `refund.*`, `payout.*`, `payout_account.*`, `chargeback.*`, `wallet.*`) go instead to a lane per receiver, `heydovo-<environment>-<receiver>-from-auth-security` or `…-from-wallet`, which only that sender may send to (the allow-list CI check), and a receiver refuses those event types on its ordinary inbox. Only Cloudflare Queues writes to a dead-letter queue: no Worker may send to a `-dlq`, and a lane-only event taken back out of one goes back through its lane. The lanes are listed in infra/terraform/modules/platform/private-lanes.json, kept equal to the event table by a test. The sealed PIN re-checks of D-051 have their own queue (`heydovo-<environment>-secret-recheck`, consumed by auth-security, produced by messaging-gateway and mcp-connector-service): retried for up to 12 hours, then kept up to 12 more in its dead-letter queue, never more than 24 hours in all (D-058).

## Sync APIs (RPC methods)
- **user-service**: `getByPhone`, `getByBsuid`, `getById`, `createPending`, `updateProfile`, `addAddress` (geocodes, checks served area), `listAddresses`, `setDefaultAddress`, `recordConsent`, `getOnboarding`, `setOnboardingStep`, `exportData`, `closeAccount`.
- **auth-security-service**: `createSecureLink({purpose, userId, refType?, refId?, amountCents?, summaryHash?})`, `resolveLink(token)`, `startOtp(phone, purpose)`, `verifyOtp`, `setPin(token, pin, pinConfirm)`, `verifyPin(token, pin)`, `startPinReset`, `getSpendAllowance(userId)`, `redeemApproval(approvalId, bound, idempotencyKey)` (wallet only), `issueActionCode`, `verifyActionCode`, `verifyStaffSession(jwt)`, `verifyVendorSession(jwt)`, `requireReverification(userId, reason)`, `checkSecretExposure({sender, candidates})` (internal, on its own entrypoint bound only by messaging-gateway and mcp-connector-service; `sender` is exactly one of `e164` or `bsuid`; answers per candidate `pin`, `otp`, `none` or `unavailable`, where a rate limit, lookup failure or internal error is `unavailable`, never `none`; docs/ALGORITHMS.md §15).
- **vendor-service**: `apply`, `getVendor`, `updateProfile`, `getUploadUrl`, `reviewDocument`, `setStatus`, `listCandidates({point, kind, category?, fulfilment?, at})`, `getAvailability(vendorId, range)`, `holdSlot`, `releaseSlot`, `getStaffByPhone(phoneE164)`, `getPayoutAccount`.
- **catalogue-quotes-service**: `searchProducts({query, userPoint, fulfilment, limit})`, `searchServices({need, category?, userPoint, at, emergency})`, `getProducts(ids)` (current price/stock), `upsertProduct`, `bulkUpload`, `upsertService`, `createQuoteRequest`, `submitQuote`, `acceptQuote`, `getRankingWeights(category)`.
- **order-booking-service**: `createDraft({userId, vendorId, items, fulfilment, addressId?, deliveryQuoteId?})`, `updateDraft`, `requestConfirmation(draftId, summaryHash)`, `createBookingDraft`, `requestBookingConfirmation`, `getStatus(refId)`, `cancel(refId, by, reason)`, `switchFulfilment`; vendor actions `accept`, `decline`, `proposeSubstitution`, `markReady`, `verifyPickupCode`, `updateBookingStatus`, `submitFinalQuote`.
- **wallet-payments-service**: `getBalance(userId)`, `createTopUpLink(userId, amountCents)`, `hold({userId, refType, refId, amountCents, approvalId, idempotencyKey})`, `capture(holdId, splits)`, `release(holdId)`, `createPaymentLink({userId, refType, refId, amountCents})`, `refund({refType, refId, amountCents, reason, idempotencyKey})`, `getLedger(filter)` (admin), `runPayouts(period)` (Workflow), `createConnectOnboardingLink({actor, twoFactorAt, idempotencyKey})`. Each method is exposed only to the callers in the allowed-caller table in `services/wallet-payments-service/CLAUDE.md`. `createTopUpLink(userId, amountCents)` is one method for every caller: for the top-up page, api-gateway resolves the page's link token through auth-security (the purpose must be `topup`) and supplies the user, so the wallet never sees that token. `createConnectOnboardingLink` takes the verified vendor actor (owner only, fresh 2FA within 10 minutes, any vendor status so onboarding can set it up; D-036); every payout account change emits `payout_account.changed`, and the owner is emailed.
- **messaging-gateway**: `lookupNumber(phoneE164)` (auth-security only; reports a recent SIM change or port [CONFIRM availability]; a reported change blocks wallet approvals for `simChangeHoldHours`, 72 hours, D-059).
- **delivery-service**: `quote({pickup, dropoff, orderValueCents, readyAt})` (best quote + alternatives), `book({orderId, quoteId})` (returns the booked `feeCents`), `cancel(deliveryId)`, `get(deliveryId)`.
- **reviews-disputes-service**: `createReview`, `replyToReview`, `hideReview`, `openDispute`, `addDisputeMessage`, `resolveDispute`.
- **admin-service**: settings, flags, launch regions, audit log, refund approvals, takeover messages (see its CLAUDE.md).

### Platform Worker: r2-backup (D-061)
Not a service (no schema, no events), so outside the RPC registry: `packages/contracts/src/rpc/r2-backup.ts`.
- `DocsCopiesApi.eraseCopies({keys, idempotencyKey}) → {copiesDeleted}`: vendor-service only, vendor document copies.
- `EvidenceCopiesApi.eraseCopies({keys, idempotencyKey}) → {copiesDeleted}`: reviews-disputes-service only, dispute evidence copies.
- 1 to 100 exact keys of originals per call. The service deletes the original first, then erases its copies, for account erasure and for the retention deletes (docs/ALGORITHMS.md §22). Safe to repeat.

## Agent tools (OpenAI function tools → service calls)
Every tool has a strict JSON schema in `packages/contracts/src/agent-tools`. The orchestrator enforces the guard column in code, never the model.

| Tool | Calls | Guard |
|------|-------|-------|
| get_profile | user.getByPhone | — |
| save_onboarding_field | user.setOnboardingStep / addAddress | onboarding only |
| send_setup_link | auth.createSecureLink(setup) | onboarding only |
| search_products | catalogue.searchProducts | verified user |
| search_services | catalogue.searchServices | verified user |
| get_delivery_quote | delivery.quote | verified user |
| create_order_draft / update_order_draft | order.createDraft / updateDraft | verified user |
| create_booking_draft | order.createBookingDraft | verified user |
| request_quote | catalogue.createQuoteRequest | verified user |
| confirm_order | order.requestConfirmation | summary shown in this conversation, same summaryHash, shown < 30 min ago, and the customer's own latest message passes the consent check (a `confirm:<summaryHash>` button or an obvious approval word; otherwise an isolated classifier that sees only the summary and that message answers `approve`; docs/CONVERSATION.md §3) |
| confirm_booking | order.requestBookingConfirmation | same as confirm_order |
| get_balance | wallet.getBalance | verified user |
| create_topup_link | wallet.createTopUpLink | verified user |
| track | order.getStatus | own orders only |
| cancel | order.cancel | own orders only; shows the refund amount first; then the confirm button for that message or an obvious approval word, matched in code (no classifier: no PIN follows a cancellation; anything less clear is asked again). On SMS, when the refund is less than the amount paid, the reply must also carry the one-time code from that message, checked in code |
| switch_fulfilment | order.switchFulfilment | before vendor accepts |
| open_dispute | reviews.openDispute | own orders only |
| leave_review | reviews.createReview | completed orders only |
| update_address / set_language | user.* | verified user |
| handoff_to_human | emits handoff.requested | always allowed |

No tool moves money directly. `confirm_order` only starts the PIN or payment-link step. `get_balance` and `create_topup_link` are the only wallet methods the agent can reach.

## Added contracts (designed 2026-11-27; details in docs/ALGORITHMS.md §17–24)
Build these in `packages/contracts` with everything above. Each is `internal` unless marked web-facing.

**RPC methods**
- **auth-security-service** (allowed callers for every method: the table in its CLAUDE.md):
  - `issueActionCode({phoneE164, actions, refType?, refId?})` returns `{code, buttonToken}`: one code answers every action the alert invites, for example YES or NO (D-025); `verifyActionCode({phoneE164, action, code? | buttonToken?})` (§17).
  - `resolveLink` also returns `otpRequired` and `otpVerifiedAt`; `startOtp` / `verifyOtp` work on `privacy` and `pin_approve` links too, and `verifyPin` refuses with `OTP_REQUIRED` until a needed OTP is done (docs/AUTH.md §2). `verifyVendorSession` also returns the vendor's status (D-023).
  - `getCommandPolicy(phoneE164)` → `{codesRequiredUntil?, codedLockUntil?, frozen}`; `recordCommandSignal({phoneE164, kind: plain_decline | unknown_ref})` (§17).
  - `approveStaffAction({action, refType, refId, amountCents?})` (web-facing, admin portal, owner, finance or support with a fresh 2FA; the staff session is the proof) → `approvalId`; `redeemStaffApprovals(approvalIds, bound, idempotencyKey)` (§20; wallet only; also enforces the per-staff daily cap, D-026).
  - `listBlocks(subject)`, `liftBlock({blockId, reason, identityCheck, approvalIds?})` (web-facing, admin portal; a fraud freeze set by staff needs one staff member and the reason, and a second approval when the account has open fraud or chargeback flags, D-059), `freeze({linkToken | buttonToken | phoneE164 + code})` (§18; "That wasn't me": a button, the `not_me` link, or by SMS a reply carrying the alert's code, checked in code; a wrong code counts against each alert open for that phone, 3 stop typed freezes for those alerts, a new alert starts fresh; D-035). `unfreeze({token, pin})` (web-facing, `unfreeze` link confirmed by OTP, then the PIN; only for the owner's own "That wasn't me" freeze, which needs no staff (D-059), and refused while a PIN-reset cooldown or SIM-change block is active: BLOCK_NOT_LIFTABLE, D-035, D-047).
  - `verifyStepUp({userId, purpose: close_wallet})` → `{verifiedAt}` (wallet only): the wallet confirms the OTP step before closing a wallet without seeing a link token (D-038).
  - Vendor step-up hour (D-034): `getStepUpCode(phoneE164)` (notification-service, to send the code to the owner by push and email, never by SMS to that number); `listStepUpCodes({actor})` (web-facing, vendor portal: staff see their own number's code, owners and managers every number at their locations); during a step-up hour `verifyActionCode` accepts only the step-up code; 3 wrong tries block vendor actions by SMS and RCS from that number for the rest of the hour (WhatsApp and the portal keep working, D-047). `issueActionCode` and `verifyActionCode` take `refType: alert` for security alert codes.
  - `startOtp` gains the purposes `vendor_staff_phone` and `muse_link`.
- **wallet-payments-service**: `closeWallet({userId, approvalIds?, idempotencyKey})` → `{refundedCents, remainderCents}` (web-facing from the privacy page, link confirmed by OTP; staff closings carry approvals); `getVendorStatement({actor, period, format})`, `listVendorPayouts`, `getVendorEarnings` (web-facing, vendor portal, owner and manager); `getCheckoutUrl({userId, refType, refId})` (web-facing, pay page; the wallet checks the payment is that user's); `refund` gains `reasonKind`, `approvalIds?` and `evidenceKeys?` (§20, D-026: system refunds by policy carry no approvals, `item_issue` needs the item and a photo, person-decided refunds always carry approvals); `hold` and `createPaymentLink` gain an optional `part` (`order` or `delivery_extra`, D-022): additive and optional, and `part` is part of the idempotency key and of the ledger's unique key, so the extra never collides with the order's own hold (D-037); `compensateVendor` pays the vendor the items subtotal minus the normal commission, tax [CONFIRM with the accountant], no customer tax (D-022, D-037); `closeWallet` calls `auth.verifyStepUp` first (D-038); `getChargebackCase(caseId)`, `submitChargebackEvidence({caseId, evidenceKeys, approvalIds})` (§21).
- **vendor-service**: `startStaffPhoneVerification`, `confirmStaffPhone` (web-facing, vendor portal); `getAlertRecipients({locationId, kind})`; `pauseLocation` / `resumeLocation` (with `actor.via`); seller tax details for platform reporting (docs/LAUNCH.md).
- **order-booking-service**: every vendor action takes the verified vendor `actor`; courier over the cap (D-022, replaces the staff decision): `chooseOverCapOption({orderId, userId, choice: pickup | cancel})` and `requestExtraConfirmation({orderId, userId, summaryHash})`; vendor portal: `listVendorOrders`, `listVendorBookings` (D-028).
- **vendor-service** sign-up (D-023): `apply` (applicant session: AAL2, verified email, no vendor yet; Turnstile; one open application per account), `getApplication`, `getApplicationUploadUrl`; approval needs the owner's phone verified by OTP.
- **catalogue-quotes-service**: `listVendorProducts`, `listVendorServices`; **reviews-disputes-service**: `listVendorReviews` (vendor portal, D-028). Every vendor-portal list: cursor pagination, at most 50 per page, filters for status and date, vendor scope from the actor. The order, booking, payout, earnings and statement reads also serve a paused or closed vendor, read only (D-047).
- **delivery-service**: `quote` returns `expiresAt`; the booked fee comes back from `book` (§19).
- **admin-service**: review items (`listReviewItems`, `assignReviewItem`, `resolveReviewItem`), chargeback evidence gathering, the delivery subsidy report, the yearly seller report (docs/LAUNCH.md).
- **user-service**: erasure tracking per service (§22).
- **mcp-connector-service**: linked clients (`listClients`, `unlinkClient`), reached from a secure page with a `clients` link token.

**Events**
| Event | Producer | Main consumers | Key data |
|-------|----------|----------------|----------|
| security.block_set / security.block_lifted | auth-security | agent, admin-service, notification | subjectType (user, staff_phone), subjectId, kind, until?, liftedBy? |
| privacy.erasure_completed | every service with personal data | user-service | userId, service |
| wallet.closed | wallet | user-service, notification | userId, refundedCents, remainderCents |
| chargeback.closed | wallet | admin, reviews-disputes | caseId, outcome (won, lost), amountCents |
| client.linked / client.unlinked | mcp-connector | agent, notification, auth-security | userId, clientName |
| delivery.over_cap | order-booking | agent | orderId, ref, userId, feeShownCents, quoteCents, extraCents (only the part above the cap, at least `deliveryAskMinCents`), extraSummaryHash, replyBy (D-022, D-037) |
| delivery.absorbed_over_cap | order-booking | notification (ops alert), admin-service, analytics | orderId, ref, absorbedCents, capCents, cause (no_reply, payment_not_completed, below_ask_minimum) |
| delivery.over_cap_cancelled | order-booking | notification (ops alert), admin-service, analytics | orderId, ref, riseCents, refundCents, cause (no_reply, payment_not_completed): rise above `deliveryAbsorbMaxCents` with no choice in time; full refund, vendor paid (D-037) |
| payout_account.changed | wallet | notification (email to the owner), admin-service | vendorId, changedAt (D-036) |
| refund.review_required | wallet | admin-service (opens `photo_refund_review`), analytics | userId, refType, refId, itemId?, amountCents, countInWindow, centsInWindow (D-038) |
| vendor.status_changed | vendor | catalogue, notification, admin-service, analytics, auth-security, order-booking | vendorId, kind, status, previous: keeps the status caches behind RLS and search current (D-040) |

`user.closed` gains `mode` (delete, anonymise). `order.*` and `booking.*` are also consumed by auth-security, to void open vendor actions.

**Templates (EN + FR, typed variables)**
- Customer: `security.was_this_you` (the "Was this you?" alert for a PIN reset, a new device or number change, or an unusual payment attempt: buttons on RCS and WhatsApp, the alert code and the secure `not_me` link on SMS (D-047); replaces `pin.reset_alert`), `security.frozen` and `security.unfrozen` (replace `account.frozen` / `account.unfrozen`), `security.not_me_link`, `muse.linked`, `muse.link_sent`, `delivery.short_delay`, `pin.reset_hold`, `cancel.confirm`, `marketing.footer_stop` (the STOP / ARRÊT line, marketing only), and the four `secret.*` keys (D-035, D-039, D-043; `secret.reminder` takes an optional `setupUrl` and `secret.exposed_warning` an optional `onCall`, D-050; `secret.reminder` and `secret.number_hidden` take an optional `changePinUrl` or `changePinLater`, D-051).
- Vendor: `vendor.new_order`, `vendor.new_booking`, `vendor.order_reminder`, `vendor.accepted_ready_prompt`, `vendor.code_reprompt`, `vendor.already_done`, `vendor.late_reply`, `vendor.order_cancelled`, `vendor.pause_confirm`, `vendor.paused`, `vendor.resumed`, `vendor.stepup_code_required` (replaces `vendor.step_up`; never contains the code, D-034), `vendor.sms_locked` (`lock`: reply codes or step-up), `vendor.wrong_code`, `vendor.help`, `vendor.which_do_you_mean`, `vendor.payout_sent`, `vendor.document_expiring`.
- Every vendor template has a rich form (buttons) and a complete plain-text form that asks naturally and names the ref. No template tells anyone to type a keyword; a reply code a step needs is asked for in plain words ("When it's ready, just tell me and add 4F9"), and STOP / ARRÊT appears only in `marketing.footer_stop` (D-039).
- Keys the flows need whose text is written at the step that sends them are listed in `packages/contracts/src/templates/todo.ts` (the one-time code text, booking started and done, the substitution offer, vendor declined, the courier over-cap offer, the background-task acknowledgement `task.working_on_it`, and others).

**Settings**
Platform settings are one typed schema in `packages/contracts/src/settings`, with a default and a safe range for each value (service fee, commission, timeouts, link and code lifetimes, PIN attempts, the PIN-reset cooldown `pinResetCooldownCents` / `pinResetCooldownHours` named as in docs/AUTH.md, the SIM-change block `simChangeHoldHours` (72 hours, D-059), the delivery absorb cap, the over-cap re-quote and reply times, the smallest extra worth asking about `deliveryAskMinCents` ($1) and the most absorbed without a reply `deliveryAbsorbMaxCents` ($15), payout buffer, the refund two-person threshold ($100) and per-staff daily cap ($500), automatic photo refunds `photoRefunds` (2 and $75 per customer per 30 days, then staff review), the tries for a vendor step-up code and an alert code `codeMaxTries` (3 each), wallet limits). admin-service owns them; every other service reads them from the KV cache: one JSON value in the shape of `Settings` under the key `SETTINGS_KV_KEY` (`settings:v1`) in CONFIG_KV, checked against the schema on read; infra seeds it with `SETTINGS_DEFAULTS`, and an incompatible change gets a new key, never a new shape under this one (D-057).
