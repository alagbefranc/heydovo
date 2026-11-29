# Contract review tables

Generated from `packages/contracts` by `pnpm --filter @heydovo/contracts review`. Do not edit by hand.

Every contract is a **v1 draft** until its service is built. "From" says where a shape came from:
`documented` (written in the docs), `designed` (worked out in this package) or `mixed`.
A named type such as `Uuid`, `Cents` or `E164` is defined in `src/common`.

Totals: 109 methods (44 web-facing), 84 events, 22 agent tools, 50 templates.

## admin-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `listReviewItems` | read | **web-facing** (admin-portal; staff session: owner, support, ops, finance; never from the browser: staffId; standard rate limit) | – | { staffId: AuthUserId, status?: ReviewItemStatus, kind?: ReviewItemKind, assignee?: "me" \| "none" \| "anyone", page?: { cursor?: string, limit?: int } } | { items: ReviewItem[], nextCursor?: string } | – | designed | [CONFIRM] which staff roles see and act on which review kinds; every role is let through here and admin-service filters by kind. `staffId` is the signed-in staff member, supplied by api-gateway. |
| `assignReviewItem` | write | **web-facing** (admin-portal; staff session: owner, support, ops, finance; never from the browser: staffId; standard rate limit) | – | { staffId: AuthUserId, reviewItemId: Uuid, assigneeId: AuthUserId, idempotencyKey: IdempotencyKey } | ReviewItem | – | designed | [CONFIRM] which staff roles see and act on which review kinds; every role is let through here and admin-service filters by kind. `staffId` is the signed-in staff member, supplied by api-gateway. |
| `resolveReviewItem` | write | **web-facing** (admin-portal; staff session: owner, support, ops, finance; never from the browser: staffId; standard rate limit) | – | { staffId: AuthUserId, reviewItemId: Uuid, resolution: string, idempotencyKey: IdempotencyKey } | ReviewItem | – | designed | [CONFIRM] which staff roles see and act on which review kinds; every role is let through here and admin-service filters by kind. `staffId` is the signed-in staff member, supplied by api-gateway. Resolving only records the outcome and the audit entry: a lift, refund or over-cap decision is its own call (auth-security liftBlock, wallet refund, order-booking decideDeliveryOverCap). |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `settings.changed` | api-gateway, messaging-gateway, agent-orchestrator, user-service, auth-security-service, vendor-service, catalogue-quotes-service, order-booking-service, wallet-payments-service, delivery-service, notification-service, reviews-disputes-service, mcp-connector-service, admin-service, analytics-service | { key: string } | – | documented |  |
| `flag.changed` | api-gateway, messaging-gateway, agent-orchestrator, user-service, auth-security-service, vendor-service, catalogue-quotes-service, order-booking-service, wallet-payments-service, delivery-service, notification-service, reviews-disputes-service, mcp-connector-service, admin-service, analytics-service | { key: string } | – | documented | [CONFIRM] the flag key format; the pattern here is designed. |

## agent-orchestrator

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `handoff.requested` | admin-service, notification-service | { userId: Uuid, conversationId: Uuid, reason: HandoffReason } | – | mixed | `conversationId` is designed as a UUID the orchestrator assigns, so the event never carries the phone number that keys the Durable Object. |
| `handoff.ended` | admin-service, notification-service | { userId: Uuid, conversationId: Uuid, reason: HandoffEndReason } | – | mixed | Open question: services/admin-service/CLAUDE.md says admin-service publishes handoff.ended when staff end a takeover, and services/agent-orchestrator/CLAUDE.md says handoff.ended returns control to the agent; the CONTRACTS.md table lists only agent-orchestrator as producer. Kept as the table until decided. The end reasons are designed [CONFIRM]. |
| `message.send` | messaging-gateway | { toE164?: E164, toBsuid?: Bsuid, channel?: Channel, text: string, buttons?: ({ id: string, label: string })[], linkButton?: { label: string, url: HttpsUrl }, list?: { buttonLabel: string, rows: ({ id: string, title: string, description?: string })[] }, locationRequest?: true, templateKey?: string, templateVars?: Record<string, string \| number>, locale?: Locale, mediaRefs?: string[], priority: MessagePriority } | text, templateVars, buttons, linkButton | mixed | auth-security-service produces it for one-time codes. `locale` and the priority values are designed [CONFIRM]. Open question: admin-service also sends staff takeover replies as message.send (services/agent-orchestrator/CLAUDE.md), but the producer table does not list it; add it once confirmed. |

## auth-security-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `createSecureLink` | write | internal | order-booking-service, wallet-payments-service, agent-orchestrator, notification-service, mcp-connector-service | { purpose: LinkPurpose, userId: Uuid, refType?: RefType, refId?: Uuid, amountCents?: PositiveCents, summaryHash?: SummaryHash, idempotencyKey: IdempotencyKey } | { linkId: Uuid, url: HttpsUrl, expiresAt: IsoUtc } | out: url | mixed | Each caller may create only its own purposes (SECURE_LINK_PURPOSES_BY_CALLER). |
| `resolveLink` | read | **web-facing** (secure-pages; link: setup, pin_approve, pin_reset, topup, pay_link, track, privacy, not_me, muse_link, clients; never from the browser: token; strict rate limit) | – | { token: LinkToken } | { purpose: LinkPurpose, locale: Locale, firstName?: string, amountCents?: Cents, expiresAt: IsoUtc, pinState: "ok" \| "locked" \| "reset_required" \| "not_set", linkId: Uuid, userId: Uuid, refType?: RefType, refId?: Uuid } | in: token | mixed |  |
| `startOtp` | write | **web-facing** (secure-pages; link: setup, pin_reset, muse_link; never from the browser: token, phoneE164; strict rate limit) | vendor-service | { purpose: OtpPurpose, phoneE164?: E164, token?: LinkToken, idempotencyKey: IdempotencyKey } | { challengeId: Uuid, expiresAt: IsoUtc, sendsLeft: int } | in: token | mixed |  |
| `verifyOtp` | write (single-use token) | **web-facing** (secure-pages; link: setup, pin_reset, muse_link; never from the browser: token; strict rate limit) | vendor-service | { challengeId: Uuid, code: OtpCode, token?: LinkToken } | { verified: true } | in: code, in: token | designed |  |
| `setPin` | write (single-use token) | **web-facing** (secure-pages; link: setup, pin_reset; never from the browser: token; strict rate limit) | – | { token: LinkToken, pin: Pin, pinConfirm: Pin } | Ack | in: token, in: pin, in: pinConfirm | documented |  |
| `verifyPin` | write (single-use token) | **web-facing** (secure-pages; link: pin_approve, muse_link; never from the browser: token; strict rate limit) | – | { token: LinkToken, pin: Pin } | Ack | in: token, in: pin | documented |  |
| `startPinReset` | write | **web-facing** (secure-pages; link: pin_approve; never from the browser: token, userId; strict rate limit) | agent-orchestrator | { userId?: Uuid, token?: LinkToken, idempotencyKey: IdempotencyKey } | { linkId: Uuid, url: HttpsUrl, expiresAt: IsoUtc } | in: token, out: url | designed |  |
| `getSpendAllowance` | read | internal | order-booking-service | { userId: Uuid } | { walletApprovals: "allowed" \| "capped" \| "blocked", remainingCents?: Cents, until?: IsoUtc, blockKind?: BlockKind } | – | designed |  |
| `redeemApproval` | write | internal | wallet-payments-service | { approvalId: ApprovalId, bound: { userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents }, idempotencyKey: IdempotencyKey } | { approved: true } | in: approvalId | documented |  |
| `issueActionCode` | write | internal | agent-orchestrator, notification-service | { phoneE164: E164, action: VendorActionKind, refType?: "order" \| "booking" \| "location", refId?: Uuid, idempotencyKey: IdempotencyKey } | { code: ActionCode, buttonToken: ButtonToken, expiresAt: IsoUtc } | out: code, out: buttonToken | mixed |  |
| `verifyActionCode` | write (single-use token) | internal | agent-orchestrator | { phoneE164: E164, code?: ActionCode, buttonToken?: ButtonToken } | { action: VendorActionKind, refType?: "order" \| "booking" \| "location", refId?: Uuid } | in: code, in: buttonToken | mixed |  |
| `verifyStaffSession` | read | internal | api-gateway | { jwt: SessionJwt } | { staffId: AuthUserId, role: StaffRole } | in: jwt | mixed |  |
| `verifyVendorSession` | read | internal | api-gateway, wallet-payments-service | { jwt: SessionJwt } | { authUserId: AuthUserId, staffId: Uuid, vendorId: Uuid, role: VendorStaffRole, locationIds: Uuid[] } | in: jwt | mixed |  |
| `requireReverification` | write | internal | wallet-payments-service, admin-service | { userId: Uuid, reason: ReverifyReason, idempotencyKey: IdempotencyKey } | Ack | – | mixed |  |
| `checkSecretExposure` | write (single-use token) | internal | messaging-gateway, mcp-connector-service | { sender: Sender, candidates: string[] } | { results: ExposureResult[] } | in: candidates | documented |  |
| `getCommandPolicy` | read | internal | agent-orchestrator | { phoneE164: E164 } | { codesRequiredUntil?: IsoUtc, codedLockUntil?: IsoUtc, frozen: boolean } | – | documented |  |
| `recordCommandSignal` | write | internal | agent-orchestrator | { phoneE164: E164, kind: CommandSignalKind, idempotencyKey: IdempotencyKey } | Ack | – | documented |  |
| `approveStaffAction` | write | **web-facing** (admin-portal; staff session: finance, support; never from the browser: staffJwt; strict rate limit) | – | { action: StaffApprovalAction, refType: ApprovalRefType, refId: Uuid, amountCents?: Cents, staffJwt: SessionJwt, idempotencyKey: IdempotencyKey } | { approvalId: ApprovalId, expiresAt: IsoUtc } | in: staffJwt, out: approvalId | mixed | `close_wallet` as an approval action and `block`, `chargeback`, `user` as ref types are designed: §20 lists four actions and does not say what a lift, an evidence pack or a wallet closing is bound to. |
| `redeemStaffApprovals` | write | internal | wallet-payments-service, order-booking-service | { approvalIds: ApprovalId[], bound: { action: StaffApprovalAction, refType: ApprovalRefType, refId: Uuid, amountCents?: Cents }, idempotencyKey: IdempotencyKey } | { approved: true, staffIds: AuthUserId[] } | in: approvalIds | documented | order-booking may redeem only `delivery_over_cap` approvals. |
| `listBlocks` | read | **web-facing** (admin-portal; staff session: owner, support, finance, ops; never from the browser: staffJwt; standard rate limit) | – | { staffJwt: SessionJwt, subject: BlockSubject } | { blocks: ({ blockId: Uuid, kind: BlockKind, setAt: IsoUtc, until?: IsoUtc, liftedAt?: IsoUtc, liftable: boolean, needsSecondApproval: boolean })[] } | in: staffJwt | mixed |  |
| `liftBlock` | write | **web-facing** (admin-portal; staff session: owner, support, finance; never from the browser: staffJwt; strict rate limit) | – | { staffJwt: SessionJwt, blockId: Uuid, reason: string, identityCheck: { passed: boolean, checks: string[] }, approvalIds?: ApprovalId[], idempotencyKey: IdempotencyKey } | Ack | in: staffJwt, in: approvalIds | mixed |  |
| `freeze` | write (single-use token) | **web-facing** (secure-pages; link: not_me; never from the browser: linkToken, buttonToken; strict rate limit) | agent-orchestrator | { linkToken?: LinkToken, buttonToken?: ButtonToken } | { frozen: "account" \| "staff_phone" } | in: linkToken, in: buttonToken | documented |  |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `auth.phone_verified` | user-service | { userId: Uuid, phoneE164: E164 } | – | documented |  |
| `pin.set` | user-service, agent-orchestrator, notification-service | { userId: Uuid } | – | documented |  |
| `pin.reset` | user-service, agent-orchestrator, notification-service | { userId: Uuid, spendHoldUntil?: IsoUtc } | – | documented |  |
| `pin.verified` | order-booking-service | { userId: Uuid, linkId: Uuid, approvalId: ApprovalId, refType: RefType, refId: Uuid, amountCents: PositiveCents, summaryHash: SummaryHash } | approvalId | documented |  |
| `pin.failed` | agent-orchestrator, notification-service, admin-service | { userId: Uuid, attemptsLeft: int } | – | documented |  |
| `pin.locked` | agent-orchestrator, notification-service, admin-service | { userId: Uuid, attemptsLeft: 0 } | – | documented |  |
| `auth.reverify_required` | user-service, agent-orchestrator | { userId: Uuid, reason: ReverifyReason } | – | documented |  |
| `security.block_set` | agent-orchestrator, admin-service, notification-service | { subjectType: BlockSubjectType, subjectId: Uuid \| E164, kind: BlockKind, until?: IsoUtc } | – | documented |  |
| `security.block_lifted` | agent-orchestrator, admin-service, notification-service | { subjectType: BlockSubjectType, subjectId: Uuid \| E164, kind: BlockKind, liftedBy?: AuthUserId } | – | documented |  |
| `message.send` | messaging-gateway | { toE164?: E164, toBsuid?: Bsuid, channel?: Channel, text: string, buttons?: ({ id: string, label: string })[], linkButton?: { label: string, url: HttpsUrl }, list?: { buttonLabel: string, rows: ({ id: string, title: string, description?: string })[] }, locationRequest?: true, templateKey?: string, templateVars?: Record<string, string \| number>, locale?: Locale, mediaRefs?: string[], priority: MessagePriority } | text, templateVars, buttons, linkButton | mixed | auth-security-service produces it for one-time codes. `locale` and the priority values are designed [CONFIRM]. Open question: admin-service also sends staff takeover replies as message.send (services/agent-orchestrator/CLAUDE.md), but the producer table does not list it; add it once confirmed. |

## catalogue-quotes-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `searchProducts` | read | internal | agent-orchestrator, mcp-connector-service | { query: string, userPoint: Point, fulfilment: Fulfilment, limit: int } | { items: ({ productId: Uuid, vendorId: Uuid, locationId: Uuid, vendorName: string, name: string, sizeLabel?: string, priceCents: Cents, inStock: boolean, distanceM: int, etaMinutes?: int, deliveryFeeCents?: Cents, rating?: { avg: number, count: int }, score: number })[] } | – | mixed |  |
| `searchServices` | read | internal | agent-orchestrator, mcp-connector-service | { need: string, category?: CategorySlug, userPoint: Point, at: IsoUtc, emergency: boolean } | { items: ({ serviceId: Uuid, vendorId: Uuid, vendorName: string, name: string, category: CategorySlug, pricingType: ServicePricingType, priceCents?: Cents, hourlyRateCents?: Cents, calloutFeeCents: Cents, arrivalAt?: IsoUtc, distanceM: int, rating?: { avg: number, count: int }, score: number })[] } | – | mixed |  |
| `getProducts` | read | internal | order-booking-service | { ids: Uuid[] } | { items: ({ productId: Uuid, vendorId: Uuid, locationId: Uuid, name: string, priceCents: Cents, taxCategory: string, inStock: boolean, stockQty?: int, active: boolean })[] } | – | mixed |  |
| `upsertProduct` | write | **web-facing** (vendor-portal; vendor session: owner, manager; never from the browser: vendorId; standard rate limit) | – | { vendorId: Uuid, productId?: Uuid, locationId: Uuid, name: string, description?: string, category: CategorySlug, brand?: string, sizeLabel?: string, unit?: string, priceCents: PositiveCents, salePriceCents?: PositiveCents, saleStartsAt?: IsoUtc, saleEndsAt?: IsoUtc, taxCategory: string, inStock: boolean, stockQty?: int, imageKeys?: string[], active?: boolean, idempotencyKey: IdempotencyKey } | { productId: Uuid, created: boolean } | – | designed | The service checks that the sale price is below the price and that the location belongs to the vendor. [CONFIRM] how product images are uploaded (no catalogue upload method exists). |
| `bulkUpload` | write | **web-facing** (vendor-portal; vendor session: owner, manager; never from the browser: vendorId; standard rate limit) | – | { vendorId: Uuid, locationId: Uuid, format: "csv" \| "xlsx", contentBase64: string, idempotencyKey: IdempotencyKey } | { applied: boolean, created: int, updated: int, errors: ({ row: int, field?: string, message: string })[] } | – | designed | Designed: the file travels inline (about 3 MB at most) and the upload is all or nothing. [CONFIRM] the size limit and the template columns. |
| `upsertService` | write | **web-facing** (vendor-portal; vendor session: owner, manager; never from the browser: vendorId; standard rate limit) | – | { vendorId: Uuid, serviceId?: Uuid, category: CategorySlug, name: string, description?: string, pricingType: ServicePricingType, priceCents?: PositiveCents, hourlyRateCents?: PositiveCents, minHours?: number, calloutFeeCents: Cents, emergencyCalloutFeeCents?: Cents, afterHoursMultiplierBps?: int, active?: boolean, idempotencyKey: IdempotencyKey } | { serviceId: Uuid, created: boolean } | – | designed | NOT_ELIGIBLE: the vendor has no valid licence for this category (§1). |
| `createQuoteRequest` | write | internal | agent-orchestrator | { userId: Uuid, vendorId: Uuid, serviceId?: Uuid, description: string, photoKeys: string[], idempotencyKey: IdempotencyKey } | { quoteId: Uuid, status: "requested" } | – | designed | One request per vendor (quote_requests.vendor_id). |
| `submitQuote` | write | **web-facing** (vendor-portal; vendor session: owner, manager; never from the browser: vendorId, actor; standard rate limit) | – | { vendorId: Uuid, quoteId: Uuid, actor: VendorActor, amountCents: PositiveCents, validUntil: IsoUtc, note?: string, idempotencyKey: IdempotencyKey } | { quoteId: Uuid, status: QuoteStatus, vendorId: Uuid, serviceId?: Uuid, amountCents: PositiveCents, validUntil: IsoUtc } | – | designed | [CONFIRM] whether amountCents is before tax (designed: before tax, like every subtotal). |
| `acceptQuote` | write | internal | agent-orchestrator | { userId: Uuid, quoteId: Uuid, idempotencyKey: IdempotencyKey } | { quoteId: Uuid, status: QuoteStatus, vendorId: Uuid, serviceId?: Uuid, amountCents: PositiveCents, validUntil: IsoUtc } | – | designed | Accepting a quote moves no money: the booking draft, summary, YES and PIN still follow. |
| `getRankingWeights` | read | internal | admin-service | { category: CategorySlug } | { category: CategorySlug, version: int, weights: RankingWeights, emergencyWeights?: RankingWeights } | – | mixed | [CONFIRM] where emergency weights live: designed as a second set on the same category row. |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `stock.changed` | analytics-service | { productId: Uuid, vendorId: Uuid, inStock: boolean } | – | mixed |  |
| `quote.requested` | agent-orchestrator, order-booking-service, notification-service | { quoteId: Uuid, userId: Uuid, vendorId: Uuid, serviceId?: Uuid } | – | mixed | No amount yet: the vendor has not quoted. |
| `quote.sent` | agent-orchestrator, order-booking-service, notification-service | { quoteId: Uuid, userId: Uuid, vendorId: Uuid, serviceId?: Uuid, amountCents: PositiveCents, validUntil: IsoUtc } | – | mixed |  |
| `quote.accepted` | agent-orchestrator, order-booking-service, notification-service | { quoteId: Uuid, userId: Uuid, vendorId: Uuid, serviceId?: Uuid, amountCents: PositiveCents } | – | documented |  |
| `quote.expired` | agent-orchestrator, order-booking-service, notification-service | { quoteId: Uuid, userId: Uuid, vendorId: Uuid, serviceId?: Uuid, amountCents?: PositiveCents } | – | mixed |  |

## delivery-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `quote` | read | internal | order-booking-service, agent-orchestrator, catalogue-quotes-service, mcp-connector-service | { pickup: Address, dropoff: Address, orderValueCents: Cents, readyAt: IsoUtc } | { best: DeliveryQuote, alternatives: DeliveryQuote[] } | – | mixed | [CONFIRM] how long an Uber Direct quote is valid (about 15 min). Marked `read` although it stores the quote: a repeat is a fresh quote, never a double booking. mcp-connector-service is a caller because its get_delivery_quote tool uses the same RPC clients (services/mcp-connector-service/CLAUDE.md). Open question: the courier needs the recipient's first name and delivery notes; `Address.notes` carries the notes, and nothing yet carries the first name. |
| `book` | write | internal | order-booking-service | { orderId: Uuid, quoteId: Uuid, idempotencyKey: IdempotencyKey } | { deliveryId: Uuid, provider: DeliveryProvider, feeCents: Cents, status: DeliveryStatus, etaAt?: IsoUtc, trackingUrl?: HttpsUrl } | – | mixed | `CONFLICT` when the order already has a delivery (order_id is unique). An expired quote is refused with QUOTE_EXPIRED; order-booking re-quotes (§19). |
| `cancel` | write | internal | order-booking-service | { deliveryId: Uuid, idempotencyKey: IdempotencyKey } | Ack | – | mixed | `INVALID_TRANSITION` once the courier has picked up. Open question: a courier cancellation fee after assignment is not modelled. |
| `get` | read | internal | order-booking-service | { deliveryId: Uuid } | { deliveryId: Uuid, orderId: Uuid, provider: DeliveryProvider, status: DeliveryStatus, feeCents: Cents, etaAt?: IsoUtc, trackingUrl?: HttpsUrl, courierFirstName?: string, updatedAt: IsoUtc } | – | designed |  |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `delivery.quoted` | order-booking-service, agent-orchestrator | { quoteId: Uuid, provider: DeliveryProvider, feeCents: Cents, etaAt: IsoUtc, expiresAt: IsoUtc } | – | designed | A quote comes before any delivery or order exists, so it carries the quote, not the documented deliveryId and orderId. |
| `delivery.created` | order-booking-service, agent-orchestrator | { deliveryId: Uuid, orderId: Uuid, provider: DeliveryProvider, etaAt?: IsoUtc, trackingUrl?: HttpsUrl, quoteId: Uuid, feeCents: Cents } | – | mixed |  |
| `delivery.assigned` | order-booking-service, agent-orchestrator | { deliveryId: Uuid, orderId: Uuid, provider: DeliveryProvider, etaAt?: IsoUtc, trackingUrl?: HttpsUrl, courierFirstName?: string } | – | mixed |  |
| `delivery.picked_up` | order-booking-service, agent-orchestrator | { deliveryId: Uuid, orderId: Uuid, provider: DeliveryProvider, etaAt?: IsoUtc, trackingUrl?: HttpsUrl } | – | mixed |  |
| `delivery.delivered` | order-booking-service, agent-orchestrator | { deliveryId: Uuid, orderId: Uuid, provider: DeliveryProvider, etaAt?: IsoUtc, trackingUrl?: HttpsUrl } | – | mixed |  |
| `delivery.cancelled` | order-booking-service, agent-orchestrator | { deliveryId: Uuid, orderId: Uuid, provider: DeliveryProvider, etaAt?: IsoUtc, trackingUrl?: HttpsUrl, reasonCode?: string } | – | mixed |  |
| `delivery.failed` | order-booking-service, agent-orchestrator | { deliveryId: Uuid, orderId: Uuid, provider: DeliveryProvider, etaAt?: IsoUtc, trackingUrl?: HttpsUrl, reasonCode: string } | – | mixed |  |

## mcp-connector-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `listClients` | read | **web-facing** (secure-pages; link: clients; never from the browser: userId; strict rate limit) | agent-orchestrator | { userId: Uuid } | { clients: LinkedClient[] } | – | designed |  |
| `unlinkClient` | write | **web-facing** (secure-pages; link: clients; never from the browser: userId; strict rate limit) | agent-orchestrator | { userId: Uuid, clientId: Uuid, idempotencyKey: IdempotencyKey } | Ack | – | designed |  |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `client.linked` | agent-orchestrator, notification-service, auth-security-service | { userId: Uuid, clientId: Uuid, clientName: string } | – | mixed |  |
| `client.unlinked` | agent-orchestrator, notification-service, auth-security-service | { userId: Uuid, clientId: Uuid, clientName: string, reason: ClientUnlinkReason } | – | mixed | `reason` is designed [CONFIRM]. |

## messaging-gateway

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `lookupNumber` | read | internal | auth-security-service | { phoneE164: E164 } | { status: NumberChangeStatus, kind?: NumberChangeKind, changedAt?: IsoUtc, checkedAt: IsoUtc } | – | mixed | [CONFIRM] whether Telnyx Number Lookup can report a SIM change or port for Canadian numbers. The answer works either way: if it cannot, every lookup returns `unavailable`, and auth-security decides what `unavailable` means for a PIN reset (open question). A failed lookup is `unavailable`, never an error and never `no_recent_change`. |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `message.received` | agent-orchestrator, analytics-service | { fromE164?: E164, fromBsuid?: Bsuid, channel: Channel, type: InboundMessageType, textRedacted: string, redactions: RedactionKind[], buttonId?: string, listRowId?: string, location?: { point: Point, label?: string }, mediaRefs: string[], providerMessageId: string } | buttonId | mixed | Fields as documented; bounds, the message types and the location shape are designed. There is deliberately no raw-text field. |
| `message.delivered` | agent-orchestrator, notification-service | { messageId: Uuid, channel: DeliveredChannel } | – | mixed |  |
| `message.failed` | agent-orchestrator, notification-service | { messageId: Uuid, error: string } | – | mixed | `messageId` is the id of the message.send event. `error` is a code only, never a provider message. |
| `messaging.opted_out` | user-service, notification-service | { phoneE164: E164, keyword: string } | – | documented | Open question: an opt-out from a WhatsApp BSUID with no phone number has no field here. |
| `messaging.opted_in` | user-service, notification-service | { phoneE164: E164, keyword: string } | – | documented |  |
| `security.secret_exposed` | auth-security-service, agent-orchestrator | { phoneE164?: E164, bsuid?: Bsuid, kind: SecretKind } | – | documented | Never the digits. Open question: §23 masks Meta Muse tool arguments "as in §15", which would make mcp-connector-service a producer too; the table lists only messaging-gateway. |

## notification-service

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `message.send` | messaging-gateway | { toE164?: E164, toBsuid?: Bsuid, channel?: Channel, text: string, buttons?: ({ id: string, label: string })[], linkButton?: { label: string, url: HttpsUrl }, list?: { buttonLabel: string, rows: ({ id: string, title: string, description?: string })[] }, locationRequest?: true, templateKey?: string, templateVars?: Record<string, string \| number>, locale?: Locale, mediaRefs?: string[], priority: MessagePriority } | text, templateVars, buttons, linkButton | mixed | auth-security-service produces it for one-time codes. `locale` and the priority values are designed [CONFIRM]. Open question: admin-service also sends staff takeover replies as message.send (services/agent-orchestrator/CLAUDE.md), but the producer table does not list it; add it once confirmed. |

## order-booking-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `createDraft` | write | internal | agent-orchestrator, mcp-connector-service | { userId: Uuid, vendorId: Uuid, locationId?: Uuid, items: ItemRequest[], fulfilment: Fulfilment, addressId?: Uuid, deliveryQuoteId?: Uuid, idempotencyKey: IdempotencyKey } | OrderDraft | – | mixed |  |
| `updateDraft` | write | internal | agent-orchestrator, mcp-connector-service | { draftId: Uuid, items?: ItemRequest[], addressId?: Uuid, deliveryQuoteId?: Uuid, idempotencyKey: IdempotencyKey } | OrderDraft | – | designed |  |
| `requestConfirmation` | write | internal | agent-orchestrator, mcp-connector-service | { draftId: Uuid, summaryHash: SummaryHash, idempotencyKey: IdempotencyKey } | { status: "AWAITING_PAYMENT", paymentPlan: PaymentPlan, pinLinkUrl?: HttpsUrl, payLinkUrl?: HttpsUrl, expiresAt: IsoUtc } | out: pinLinkUrl, out: payLinkUrl | documented |  |
| `createBookingDraft` | write | internal | agent-orchestrator, mcp-connector-service | { userId: Uuid, vendorId: Uuid, serviceId: Uuid, quoteId?: Uuid, slotStart: IsoUtc, slotEnd: IsoUtc, emergency: boolean, addressId: Uuid, notes?: string, photoKeys?: string[], idempotencyKey: IdempotencyKey } | BookingDraft | – | designed |  |
| `requestBookingConfirmation` | write | internal | agent-orchestrator, mcp-connector-service | { draftId: Uuid, summaryHash: SummaryHash, idempotencyKey: IdempotencyKey } | { status: "AWAITING_PAYMENT", paymentPlan: PaymentPlan, pinLinkUrl?: HttpsUrl, payLinkUrl?: HttpsUrl, expiresAt: IsoUtc } | out: pinLinkUrl, out: payLinkUrl | documented |  |
| `getStatus` | read | **web-facing** (secure-pages; link: track, pin_approve, pay_link; never from the browser: refId, ref, userId; standard rate limit) | agent-orchestrator, mcp-connector-service, admin-service | { refId?: Uuid, ref?: OrderRef, userId?: Uuid } | { refType: RefType, refId: Uuid, ref: OrderRef, status: OrderStatus \| BookingStatus, vendorName: string, fulfilment?: Fulfilment, lines?: OrderLine[], totals?: Totals, etaAt?: IsoUtc, courierTrackingUrl?: HttpsUrl, timeline: ({ status: OrderStatus \| BookingStatus, at: IsoUtc })[] } | – | mixed | `getStatus(refId)` is documented. The lookup by typed ref plus `userId` is designed: the agent's tools name orders by ref, and "own orders only" needs the owner checked by the service. |
| `cancel` | write | internal | agent-orchestrator, mcp-connector-service, admin-service | { refId: Uuid, by: CancelledBy, reason: string, confirm: boolean, idempotencyKey: IdempotencyKey } | { cancelled: boolean, refundCents: Cents, keptCents: Cents } | – | mixed |  |
| `switchFulfilment` | write | internal | agent-orchestrator, mcp-connector-service | { draftId: Uuid, fulfilment: Fulfilment, addressId?: Uuid, deliveryQuoteId?: Uuid, idempotencyKey: IdempotencyKey } | OrderDraft | – | designed |  |
| `accept` | write | **web-facing** (vendor-portal; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref?: OrderRef, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `decline` | write | **web-facing** (vendor-portal; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref?: OrderRef, reason: DeclineReason, reasonText?: string, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `proposeSubstitution` | write | **web-facing** (vendor-portal; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref: OrderRef, productId: Uuid, substituteProductId: Uuid \| null, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `markReady` | write | **web-facing** (vendor-portal; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref: OrderRef, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `verifyPickupCode` | write | **web-facing** (vendor-portal; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref: OrderRef, pickupCode: PickupCode, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | in: pickupCode | designed |  |
| `updateBookingStatus` | write | **web-facing** (vendor-portal; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref: OrderRef, status: "ON_THE_WAY" \| "STARTED" \| "DONE" \| "VENDOR_CANCELLED" \| "NO_SHOW", actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `submitFinalQuote` | write | **web-facing** (vendor-portal; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref: OrderRef, finalAmountCents: PositiveCents, notes?: string, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `decideDeliveryOverCap` | write | internal | admin-service | { orderId: Uuid, decision: OverCapDecision, approvalIds: ApprovalId[], idempotencyKey: IdempotencyKey } | Ack | in: approvalIds | documented | Open question: your newer rule sends the customer a new summary above the cap. If that also applies after the order is paid and ready, this method, `delivery.over_cap` and `overCapDecisionMinutes` change. |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `order.draft_created` | analytics-service | { orderId: Uuid, ref: OrderRef, userId: Uuid, vendorId: Uuid, fulfilment: Fulfilment, totals: Totals } | – | mixed |  |
| `order.awaiting_payment` | agent-orchestrator | { orderId: Uuid, ref: OrderRef, method: "wallet" \| "link" \| "split", linkUrl?: HttpsUrl } | linkUrl | mixed |  |
| `order.confirmed` | notification-service, agent-orchestrator, analytics-service | { orderId: Uuid, ref: OrderRef, userId: Uuid, vendorId: Uuid, locationId: Uuid, fulfilment: Fulfilment, totals: Totals, acceptDeadline: IsoUtc } | – | mixed |  |
| `order.accepted` | agent-orchestrator, analytics-service, auth-security-service | { orderId: Uuid, ref: OrderRef, vendorId: Uuid } | – | mixed |  |
| `order.declined` | agent-orchestrator, analytics-service, auth-security-service | { orderId: Uuid, ref: OrderRef, vendorId: Uuid, reason?: DeclineReason } | – | mixed |  |
| `order.substitution_proposed` | agent-orchestrator, auth-security-service | { orderId: Uuid, ref: OrderRef, items: ({ productId: Uuid, name: string, substitute: OrderLine \| null })[] } | – | mixed |  |
| `order.item_refunded` | agent-orchestrator, auth-security-service | { orderId: Uuid, ref: OrderRef, items: ({ productId: Uuid, name: string, refundCents: PositiveCents })[] } | – | mixed |  |
| `order.ready` | agent-orchestrator, auth-security-service | { orderId: Uuid, ref: OrderRef, readyAt: IsoUtc, fulfilment: Fulfilment, pickupCode?: PickupCode } | pickupCode | documented |  |
| `order.collected` | agent-orchestrator, reviews-disputes-service, analytics-service, auth-security-service | { orderId: Uuid, ref: OrderRef } | – | documented |  |
| `order.delivered` | agent-orchestrator, reviews-disputes-service, analytics-service, auth-security-service | { orderId: Uuid, ref: OrderRef } | – | documented |  |
| `order.completed` | agent-orchestrator, reviews-disputes-service, analytics-service, auth-security-service | { orderId: Uuid, ref: OrderRef } | – | documented |  |
| `order.cancelled` | agent-orchestrator, notification-service, analytics-service, auth-security-service | { orderId: Uuid, ref: OrderRef, by: CancelledBy, reason: string, refundCents: Cents } | – | documented |  |
| `booking.confirmed` | agent-orchestrator, notification-service, reviews-disputes-service, auth-security-service | { bookingId: Uuid, ref: OrderRef, userId: Uuid, vendorId: Uuid, slotStart: IsoUtc, slotEnd: IsoUtc, emergency: boolean } | – | mixed |  |
| `booking.on_the_way` | agent-orchestrator, notification-service, reviews-disputes-service, auth-security-service | { bookingId: Uuid, ref: OrderRef, etaAt?: IsoUtc } | – | mixed |  |
| `booking.started` | agent-orchestrator, notification-service, reviews-disputes-service, auth-security-service | { bookingId: Uuid, ref: OrderRef } | – | mixed |  |
| `booking.final_quote_sent` | agent-orchestrator, notification-service, reviews-disputes-service, auth-security-service | { bookingId: Uuid, ref: OrderRef, finalAmountCents: PositiveCents } | – | mixed |  |
| `booking.completed` | agent-orchestrator, notification-service, reviews-disputes-service, auth-security-service | { bookingId: Uuid, ref: OrderRef } | – | mixed |  |
| `booking.cancelled` | agent-orchestrator, notification-service, reviews-disputes-service, auth-security-service | { bookingId: Uuid, ref: OrderRef, by: CancelledBy, reason: string, refundCents: Cents, late: boolean } | – | mixed |  |
| `booking.no_show` | agent-orchestrator, notification-service, reviews-disputes-service, auth-security-service | { bookingId: Uuid, ref: OrderRef, by: "vendor" \| "user" } | – | mixed |  |
| `delivery.over_cap` | admin-service, agent-orchestrator | { orderId: Uuid, feeShownCents: Cents, bookedQuoteCents: PositiveCents } | – | documented | Open question: see order-booking-service.decideDeliveryOverCap. |

## reviews-disputes-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `createReview` | write | internal | agent-orchestrator | { userId: Uuid, refType: RefType, refId: Uuid, rating: int, text?: string, lang?: Locale, idempotencyKey: IdempotencyKey } | { reviewId: Uuid, status: CustomerReviewStatus } | – | designed | NOT_ELIGIBLE: the order or job is not COMPLETED. CONFLICT: it already has a review (one per ref). |
| `replyToReview` | write | **web-facing** (vendor-portal; vendor session: owner, manager; never from the browser: vendorId, actor; standard rate limit) | – | { vendorId: Uuid, reviewId: Uuid, actor: VendorActor, text: string, idempotencyKey: IdempotencyKey } | { reviewId: Uuid, repliedAt: IsoUtc } | – | designed | One reply per review: a second is CONFLICT. The reply goes through the same moderation filter. [CONFIRM] whether staff may reply too (designed: owner and manager). |
| `hideReview` | write | internal | admin-service | { reviewId: Uuid, reason: string, hiddenBy: Uuid, idempotencyKey: IdempotencyKey } | { reviewId: Uuid, status: "hidden" } | – | designed |  |
| `openDispute` | write | internal | agent-orchestrator | { userId: Uuid, refType: RefType, refId: Uuid, reason: DisputeReason, description: string, evidenceKeys: string[], idempotencyKey: IdempotencyKey } | { disputeId: Uuid, status: DisputeStatus, slaDueAt: IsoUtc } | – | designed | NOT_ELIGIBLE: outside the window (24 h products, 7 days trades). [CONFIRM] whether a photo is required for missing/wrong/damaged/spoiled items (§12 says 'with photo'). |
| `addDisputeMessage` | write | **web-facing** (vendor-portal; vendor session: owner, manager; never from the browser: author; standard rate limit) | agent-orchestrator, admin-service | { disputeId: Uuid, author: DisputeAuthor, text: string, evidenceKeys?: string[], idempotencyKey: IdempotencyKey } | { disputeId: Uuid, status: DisputeStatus, at: IsoUtc } | – | designed | Web-facing for the vendor portal Disputes page (48 h vendor response window). INVALID_TRANSITION on a resolved or rejected dispute. |
| `resolveDispute` | write | internal | admin-service | { disputeId: Uuid, outcome: DisputeOutcome, refundCents: Cents, liable: DisputeLiableParty, note: string, resolvedBy: Uuid, approvalIds?: ApprovalId[], idempotencyKey: IdempotencyKey } | { disputeId: Uuid, status: "resolved" \| "rejected", outcome: DisputeOutcome, refundCents: Cents } | in: approvalIds | mixed | This service only records and forwards the approval ids; the wallet redeems them with auth-security when order-booking asks for the refund. The amount is bounded by what was paid there, not here. Outcome `none` gives status `rejected`. |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `review.created` | vendor-service, catalogue-quotes-service, analytics-service | { reviewId: Uuid, vendorId: Uuid, refType: RefType, refId: Uuid, rating: int, status: CustomerReviewStatus } | – | mixed | A review held by moderation is created `hidden`; stats consumers count only `published`. |
| `review.hidden` | vendor-service, catalogue-quotes-service, analytics-service | { reviewId: Uuid, vendorId: Uuid, refType: RefType, refId: Uuid, rating: int } | – | mixed |  |
| `dispute.opened` | order-booking-service, admin-service, notification-service | { disputeId: Uuid, refType: RefType, refId: Uuid, vendorId: Uuid, userId: Uuid, reason: DisputeReason, slaDueAt: IsoUtc } | – | mixed |  |
| `dispute.updated` | order-booking-service, admin-service, notification-service | { disputeId: Uuid, refType: RefType, refId: Uuid, vendorId: Uuid, status: DisputeStatus } | – | mixed |  |
| `dispute.resolved` | order-booking-service, admin-service, notification-service | { disputeId: Uuid, refType: RefType, refId: Uuid, vendorId: Uuid, outcome: DisputeOutcome, refundCents: Cents, liable: DisputeLiableParty, approvalIds?: ApprovalId[] } | approvalIds | mixed | Carries staff approval ids as services/reviews-disputes-service/CLAUDE.md says, which conflicts with src/common/primitives.ts ('never put in an event'). Open question: should order-booking fetch them by RPC instead? |

## user-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `getByPhone` | read | internal | agent-orchestrator, messaging-gateway, auth-security-service | { phoneE164: E164 } | UserProfile | – | mixed | An unknown number is NOT_FOUND; the agent then calls createPending. |
| `getByBsuid` | read | internal | agent-orchestrator, messaging-gateway, auth-security-service | { bsuid: Bsuid } | UserProfile | – | designed | A BSUID that is not linked yet is NOT_FOUND (auth-security answers `unavailable` for it, §15). |
| `getById` | read | internal | agent-orchestrator, auth-security-service, notification-service, mcp-connector-service, admin-service | { userId: Uuid } | UserProfile | – | designed |  |
| `createPending` | write | internal | agent-orchestrator | { phoneE164?: E164, bsuid?: Bsuid, language?: Locale, idempotencyKey: IdempotencyKey } | { user: UserProfile, created: boolean } | – | designed |  |
| `updateProfile` | write | internal | agent-orchestrator | { userId: Uuid, firstName?: string, language?: Locale, fulfilmentDefault?: Fulfilment, idempotencyKey: IdempotencyKey } | UserProfile | – | designed | quiet_hours is left out until a flow needs it. |
| `addAddress` | write | internal | agent-orchestrator | { userId: Uuid, address: Address, label?: string, makeDefault?: boolean, idempotencyKey: IdempotencyKey } | SavedAddress | – | mixed | Geocodes and checks the served area (documented). [CONFIRM] geocoding provider. Open question: the agent confirms the address with the user; is that before this call (a separate geocode step) or after (this returns the geocoded address to confirm)? Designed as after. NOT_SERVED also puts the user on the waitlist. |
| `listAddresses` | read | internal | agent-orchestrator, order-booking-service, mcp-connector-service | { userId: Uuid, page?: { cursor?: string, limit?: int } } | { items: SavedAddress[], nextCursor?: string } | – | designed |  |
| `setDefaultAddress` | write | internal | agent-orchestrator | { userId: Uuid, addressId: Uuid, idempotencyKey: IdempotencyKey } | Ack | – | designed |  |
| `recordConsent` | write | **web-facing** (secure-pages; link: setup; never from the browser: userId, method; strict rate limit) | agent-orchestrator | { userId: Uuid, kind: ConsentKind, granted: boolean, version: string, method: ConsentMethod, source?: string, idempotencyKey: IdempotencyKey } | { consentId: Uuid, at: IsoUtc } | – | designed | Web-facing for the setup page (secure-pages: terms, privacy, marketing choice). Confirm that the page records consent here rather than through auth-security. |
| `getOnboarding` | read | internal | agent-orchestrator | { userId: Uuid } | { userId: Uuid, step: OnboardingStep, data: { language?: Locale, firstName?: string, addressId?: Uuid }, reminderSentAt?: IsoUtc, updatedAt: IsoUtc } | – | designed |  |
| `setOnboardingStep` | write | internal | agent-orchestrator | { userId: Uuid, step: OnboardingStep, data?: { language?: Locale, firstName?: string, addressId?: Uuid }, idempotencyKey: IdempotencyKey } | { step: OnboardingStep, updatedAt: IsoUtc } | – | designed | VERIFIED is reached only from events (auth.phone_verified + consents + pin.set); a call that asks for VERIFIED is INVALID_TRANSITION. |
| `exportData` | write | **web-facing** (secure-pages; link: privacy; never from the browser: userId; strict rate limit) | admin-service | { userId: Uuid, kind: "access" \| "portability", idempotencyKey: IdempotencyKey } | { requestId: Uuid, kind: PrivacyRequestKind, status: PrivacyRequestStatus, dueAt: IsoUtc } | – | designed | Open question: how the export reaches the user (a `privacy` link to download it, or email) is not documented. `correct` requests have no method of their own: profile and address changes, or staff [CONFIRM]. |
| `closeAccount` | write | **web-facing** (secure-pages; link: privacy; never from the browser: userId, proof; strict rate limit) | admin-service | { userId: Uuid, mode: UserCloseMode, proof: { kind: "link", linkToken: LinkToken } \| { kind: "staff", approvalIds: ApprovalId[] }, idempotencyKey: IdempotencyKey } | { closedAt: IsoUtc, refundedCents: Cents, remainderCents: Cents, erasureDueAt: IsoUtc } | in: proof | mixed | Proof mirrors wallet.closeWallet. Same open question as there: the link token reaches user-service and the wallet. [CONFIRM] who chooses `mode` (delete request vs closed account) and what each mode means per service. |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `user.registered` | agent-orchestrator, analytics-service, notification-service | { userId: Uuid, language?: Locale } | – | mixed |  |
| `user.updated` | agent-orchestrator, analytics-service, notification-service | { userId: Uuid, changedFields: UserProfileField[] } | – | mixed | changedFields names fields only, never their values. |
| `user.verified` | agent-orchestrator, analytics-service, notification-service | { userId: Uuid, verifiedAt: IsoUtc } | – | mixed |  |
| `user.closed` | agent-orchestrator, analytics-service, notification-service, messaging-gateway, auth-security-service, order-booking-service, wallet-payments-service, delivery-service, reviews-disputes-service, mcp-connector-service | { userId: Uuid, mode: UserCloseMode, closedAt: IsoUtc, erasureDueAt: IsoUtc } | – | mixed | Consumers widened from the events table to every service in the §22 erasure table. |
| `consent.changed` | notification-service, analytics-service | { userId: Uuid, kind: ConsentKind, granted: boolean, version: string } | – | documented |  |

## vendor-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `apply` | write | **web-facing** (vendor-portal; vendor session: owner; never from the browser: authUserId; standard rate limit) | – | { authUserId: AuthUserId, kind: VendorKind, legalName: string, displayName: string, businessNumber?: string, gstHstNumber?: string, categories: CategorySlug[], location: { address: Address, timezone: string }, idempotencyKey: IdempotencyKey } | { vendorId: Uuid, ownerStaffId: Uuid, status: "applied" } | – | designed | Open question: a new applicant has no vendor role yet, so a `vendor_session` proof with role owner does not exist before this call. Confirm how api-gateway authenticates sign-up (a vendor session without a vendor, or a separate proof kind). |
| `getVendor` | read | **web-facing** (vendor-portal; vendor session: owner, manager, staff; never from the browser: vendorId; standard rate limit) | catalogue-quotes-service, order-booking-service, admin-service | { vendorId: Uuid } | VendorProfile | – | designed |  |
| `updateProfile` | write | **web-facing** (vendor-portal; vendor session: owner, manager; never from the browser: vendorId, actor; standard rate limit) | – | { vendorId: Uuid, actor: VendorActor, displayName?: string, location?: { locationId: Uuid, pickupEnabled?: boolean, deliveryEnabled?: boolean, selfDeliveryEnabled?: boolean, deliveryRadiusM?: int, pickupHoldMinutes?: int, hours?: ({ weekday: int, opens: string, closes: string })[], closures?: ({ startsAt: IsoUtc, endsAt: IsoUtc, reason?: string })[], serviceArea?: Point[][] }, idempotencyKey: IdempotencyKey } | VendorProfile | – | designed | Legal name, business and tax numbers are set in apply and change only through staff review. Portal only: staff corrections would need a staff actor, which VendorActor cannot carry [CONFIRM if admin-service needs it]. |
| `getUploadUrl` | write | **web-facing** (vendor-portal; vendor session: owner, manager; never from the browser: vendorId; standard rate limit) | – | { vendorId: Uuid, kind: VendorDocumentKind, contentType: "application/pdf" \| "image/jpeg" \| "image/png" \| "image/webp", sizeBytes: int, expiresAt?: IsoDate, idempotencyKey: IdempotencyKey } | { documentId: Uuid, uploadUrl: HttpsUrl, expiresAt: IsoUtc } | – | designed | Documents only. [CONFIRM] max size (10 MB designed) and how product images are uploaded: catalogue `image_keys` have no upload method in the contracts. |
| `reviewDocument` | write | internal | admin-service | { documentId: Uuid, decision: "approved" \| "rejected", reason?: string, reviewedBy: Uuid, idempotencyKey: IdempotencyKey } | { documentId: Uuid, status: VendorDocumentStatus } | – | designed |  |
| `setStatus` | write | internal | admin-service | { vendorId: Uuid, status: "under_review" \| "approved" \| "paused" \| "rejected" \| "closed", reason: string, decidedBy: Uuid, idempotencyKey: IdempotencyKey } | { vendorId: Uuid, status: VendorStatus } | – | designed | Staff decision for the whole vendor. Approving without valid required documents (trades: licence + liability insurance) is DOCUMENT_INVALID. |
| `listCandidates` | read | internal | catalogue-quotes-service | { point: Point, kind: VendorKind, category?: CategorySlug, fulfilment?: Fulfilment, at: IsoUtc } | { items: ({ vendorId: Uuid, locationId: Uuid, distanceM: int })[] } | – | mixed | Input documented; output designed from 'vendor/location ids + straight-line distance'. Trades leave `fulfilment` out (on-site). |
| `getAvailability` | read | internal | catalogue-quotes-service, order-booking-service | { vendorId: Uuid, range: { from: IsoUtc, to: IsoUtc } } | { vendorId: Uuid, slots: ({ startsAt: IsoUtc, endsAt: IsoUtc })[] } | – | mixed |  |
| `holdSlot` | write | internal | order-booking-service | { vendorId: Uuid, startsAt: IsoUtc, endsAt: IsoUtc, bookingId: Uuid, idempotencyKey: IdempotencyKey } | { slotId: Uuid, holdExpiresAt: IsoUtc } | – | designed | The slot becomes booked on `booking.confirmed`. [CONFIRM] hold length (designed: until the confirmation window ends). |
| `releaseSlot` | write | internal | order-booking-service | { slotId: Uuid, idempotencyKey: IdempotencyKey } | { slotId: Uuid, released: true } | – | designed |  |
| `getStaffByPhone` | read | internal | agent-orchestrator | { phoneE164: E164 } | { items: ({ staffId: Uuid, vendorId: Uuid, role: VendorStaffRole, locationIds: Uuid[], phoneVerifiedAt: IsoUtc })[] } | – | mixed | Returns a list: [CONFIRM] whether one person may work for two vendors (§17). Today one verified number belongs to one staff member at one vendor, so the list has at most one item. |
| `getPayoutAccount` | read | internal | wallet-payments-service | { vendorId: Uuid } | { vendorId: Uuid, connectAccountId: string } | – | designed |  |
| `startStaffPhoneVerification` | write | **web-facing** (vendor-portal; vendor session: owner, manager, staff; never from the browser: vendorId, staffId; strict rate limit) | – | { vendorId: Uuid, staffId: Uuid, phoneE164: E164, idempotencyKey: IdempotencyKey } | { expiresAt: IsoUtc } | – | designed |  |
| `confirmStaffPhone` | write (single-use token) | **web-facing** (vendor-portal; vendor session: owner, manager, staff; never from the browser: vendorId, staffId; strict rate limit) | – | { vendorId: Uuid, staffId: Uuid, phoneE164: E164, code: OtpCode } | { staffId: Uuid, phoneE164: E164, verifiedAt: IsoUtc } | in: code | designed | The single-use OTP makes a repeat safe. Verifying lifts a staff-phone freeze (§18) only through auth-security. |
| `getAlertRecipients` | read | internal | notification-service | { locationId: Uuid, kind: VendorAlertKind } | { items: ({ staffId: Uuid, role: VendorStaffRole, phoneE164: E164 })[] } | – | mixed | `kind` values designed from §17 'Who gets which message'. Email recipients for staff are not in vendor-service's data [CONFIRM where notification-service gets them]. |
| `pauseLocation` | write | **web-facing** (vendor-portal; vendor session: owner, manager; never from the browser: vendorId, actor; standard rate limit) | agent-orchestrator | { vendorId: Uuid, locationId: Uuid, actor: VendorActor, idempotencyKey: IdempotencyKey } | { locationId: Uuid, paused: true, at: IsoUtc } | – | mixed | Owner and manager only (§17), checked here from actor.staffId whatever the door. By SMS the agent has already checked the PAUSE reply code. Pausing an already paused location returns the same answer. |
| `resumeLocation` | write | **web-facing** (vendor-portal; vendor session: owner, manager; never from the browser: vendorId, actor; standard rate limit) | agent-orchestrator | { vendorId: Uuid, locationId: Uuid, actor: VendorActor, idempotencyKey: IdempotencyKey } | { locationId: Uuid, paused: false, at: IsoUtc } | – | mixed | Owner and manager only (§17). A vendor paused by staff (setStatus) cannot resume itself: VENDOR_NOT_APPROVED. |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `vendor.applied` | catalogue-quotes-service, notification-service, admin-service, analytics-service | { vendorId: Uuid, kind: VendorKind, status: VendorStatus } | – | mixed |  |
| `vendor.approved` | catalogue-quotes-service, notification-service, admin-service, analytics-service | { vendorId: Uuid, kind: VendorKind, status: VendorStatus } | – | mixed |  |
| `vendor.paused` | catalogue-quotes-service, notification-service, admin-service, analytics-service | { vendorId: Uuid, kind: VendorKind, status: VendorStatus, locationId?: Uuid } | – | mixed | Who paused and through which door is on the envelope actor (`via`). |
| `vendor.resumed` | catalogue-quotes-service, notification-service, admin-service, analytics-service | { vendorId: Uuid, kind: VendorKind, status: VendorStatus, locationId?: Uuid } | – | mixed |  |
| `vendor.updated` | catalogue-quotes-service, notification-service, admin-service, analytics-service, auth-security-service | { vendorId: Uuid, kind: VendorKind, status: VendorStatus, changedFields: VendorField[], staff?: ({ staffId: Uuid, authUserId: AuthUserId, role: VendorStaffRole, active: boolean, phoneVerified: boolean })[] } | – | mixed | Staff changes ride on vendor.updated so auth-security can sync vendor_staff_index and void open actions. [CONFIRM] whether a dedicated staff event is wanted instead. |
| `vendor.document_expiring` | notification-service, catalogue-quotes-service | { vendorId: Uuid, documentId: Uuid, docKind: VendorDocumentKind, expiresAt: IsoDate, daysLeft: 30 \| 7 \| 1 } | – | mixed |  |
| `vendor.document_expired` | notification-service, catalogue-quotes-service | { vendorId: Uuid, documentId: Uuid, docKind: VendorDocumentKind, expiresAt: IsoDate, pausedCategories: CategorySlug[] } | – | mixed | pausedCategories: the categories auto-paused because this document expired. |

## wallet-payments-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `getBalance` | read | internal | agent-orchestrator, mcp-connector-service, order-booking-service, user-service, admin-service | { userId: Uuid } | { balanceCents: Cents, availableCents: Cents } | – | mixed |  |
| `createTopUpLink` | write | **web-facing** (secure-pages; link: topup; never from the browser: userId; strict rate limit) | agent-orchestrator, mcp-connector-service | { userId: Uuid, amountCents: PositiveCents, idempotencyKey: IdempotencyKey } | { url: HttpsUrl, expiresAt: IsoUtc } | – | mixed | One name, two destinations: from the agent the URL is the secure top-up page; from that page it is Stripe Checkout. Confirm at the wallet step. |
| `hold` | write | internal | order-booking-service | { userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents, approvalId: ApprovalId, idempotencyKey: IdempotencyKey } | { holdId: Uuid } | in: approvalId | documented |  |
| `capture` | write | internal | order-booking-service | { holdId: Uuid, splits: CaptureSplits, idempotencyKey: IdempotencyKey } | { holdId: Uuid, capturedCents: Cents } | – | mixed | `capture(holdId, splits)` is documented; the fields of `splits` are designed from §3 and §6, and idempotencyKey is added by the convention for writes. |
| `release` | write | internal | order-booking-service | { holdId: Uuid, amountCents?: PositiveCents, idempotencyKey: IdempotencyKey } | { holdId: Uuid, releasedCents: Cents } | – | mixed | `amountCents` is designed, for a cancellation that keeps part of the hold (§12). |
| `createPaymentLink` | write | internal | order-booking-service | { userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents, idempotencyKey: IdempotencyKey } | { url: HttpsUrl, expiresAt: IsoUtc } | – | mixed |  |
| `refund` | write | internal | order-booking-service, admin-service | { refType: RefType, refId: Uuid, amountCents: PositiveCents, reasonKind: RefundReasonKind, reason: string, itemId?: Uuid, approvalIds?: ApprovalId[], idempotencyKey: IdempotencyKey } | { refundId: Uuid, refundedCents: Cents, destination: RefundDestination } | in: approvalIds | mixed |  |
| `getLedger` | read | internal | admin-service | { filter: { userId?: Uuid, vendorId?: Uuid, refType?: RefType, refId?: Uuid, period?: Period }, page?: { cursor?: string, limit?: int } } | { items: ({ transactionId: Uuid, kind: string, account: string, amountCents: SignedCents, refType?: string, refId?: Uuid, createdAt: IsoUtc })[], nextCursor?: string } | – | designed |  |
| `runPayouts` | write | internal | admin-service | { period: Period, idempotencyKey: IdempotencyKey } | { workflowId: string } | – | mixed |  |
| `createConnectOnboardingLink` | write | **web-facing** (vendor-portal; vendor session: owner; never from the browser: vendorJwt; strict rate limit) | – | { vendorJwt: SessionJwt, idempotencyKey: IdempotencyKey } | { url: HttpsUrl, expiresAt: IsoUtc } | in: vendorJwt | mixed |  |
| `closeWallet` | write | internal | user-service, admin-service | { userId: Uuid, proof: { kind: "link", linkToken: LinkToken } \| { kind: "staff", approvalIds: ApprovalId[] }, idempotencyKey: IdempotencyKey } | { refundedCents: Cents, remainderCents: Cents } | in: proof | documented | Open question: the link-token proof conflicts with "the wallet never sees link tokens" (decision 5). Kept as documented until you decide. |
| `getVendorStatement` | read | **web-facing** (vendor-portal; vendor session: owner; never from the browser: vendorJwt; standard rate limit) | – | { vendorJwt: SessionJwt, period: Period, format: "json" \| "csv" } | { format: "json", lines: ({ period: Period, salesCents: Cents, commissionCents: Cents, refundsCents: Cents, taxCollectedCents: Cents, paidCents: Cents, status: "pending" \| "held" \| "paid" \| "failed" })[], totalPaidCents: Cents } \| { format: "csv", filename: string, csv: string } | in: vendorJwt | mixed |  |
| `getCheckoutUrl` | write (single-use token) | **web-facing** (secure-pages; link: pay_link, topup; never from the browser: linkToken; strict rate limit) | – | { linkToken: LinkToken } | { url: HttpsUrl, expiresAt: IsoUtc } | in: linkToken | documented | Open question: takes a link token, which conflicts with "the wallet never sees link tokens" (decision 5). Kept as documented until you decide. |
| `getChargebackCase` | read | internal | admin-service | { caseId: Uuid } | { caseId: Uuid, userId: Uuid, refType: "order" \| "booking" \| "topup", refId: Uuid, amountCents: Cents, reservedCents: Cents, status: "open" \| "evidence_submitted" \| "won" \| "lost", evidenceDueAt: IsoUtc, openedAt: IsoUtc } | – | designed |  |
| `submitChargebackEvidence` | write | internal | admin-service | { caseId: Uuid, evidenceKeys: string[], approvalIds: ApprovalId[], idempotencyKey: IdempotencyKey } | Ack | in: approvalIds | mixed |  |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `payment.succeeded` | order-booking-service, agent-orchestrator | { userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents, method: "link" \| "wallet" } | – | mixed |  |
| `payment.failed` | order-booking-service, agent-orchestrator | { userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents, method: "link" \| "wallet", reasonCode: string } | – | mixed |  |
| `wallet.topped_up` | agent-orchestrator, analytics-service | { userId: Uuid, amountCents: PositiveCents, balanceCents: Cents } | – | documented |  |
| `hold.created` | order-booking-service, analytics-service | { holdId: Uuid, userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents } | – | mixed |  |
| `hold.captured` | order-booking-service, analytics-service | { holdId: Uuid, userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents } | – | mixed |  |
| `hold.released` | order-booking-service, analytics-service | { holdId: Uuid, userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents } | – | mixed |  |
| `refund.issued` | agent-orchestrator, notification-service, analytics-service | { refundId: Uuid, userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents, destination: RefundDestination, reasonKind: RefundReasonKind } | – | mixed |  |
| `payout.sent` | notification-service, admin-service | { payoutId: Uuid, vendorId: Uuid, amountCents: PositiveCents, period: Period } | – | mixed |  |
| `payout.failed` | notification-service, admin-service | { payoutId: Uuid, vendorId: Uuid, amountCents: PositiveCents, period: Period, reasonCode: string } | – | mixed |  |
| `chargeback.opened` | admin-service, reviews-disputes-service | { caseId: Uuid, userId: Uuid, refType: "order" \| "booking" \| "topup", refId: Uuid, amountCents: PositiveCents, evidenceDueAt: IsoUtc } | – | mixed |  |
| `chargeback.closed` | admin-service, reviews-disputes-service | { caseId: Uuid, outcome: "won" \| "lost", amountCents: PositiveCents } | – | documented |  |
| `wallet.closed` | user-service, notification-service | { userId: Uuid, refundedCents: Cents, remainderCents: Cents } | – | documented |  |

## Every service that holds personal data

`privacy.erasure_completed` → user-service: { userId: Uuid, service: ServiceName }

## Agent tools

| Tool | Guard (enforced in code) | Ends in | What the model supplies |
|---|---|---|---|
| `get_profile` | none | user-service.getByPhone | {} |
| `save_onboarding_field` | onboarding_only | user-service.setOnboardingStep, user-service.addAddress | { field: "language" \| "name" \| "address", language: Locale \| null, name: string \| null, address: { line1: string, line2: string \| null, city: string, province: Province, postalCode: PostalCode, notes: string \| null } \| null } |
| `send_setup_link` | onboarding_only | auth-security-service.createSecureLink | {} |
| `search_products` | verified_user | catalogue-quotes-service.searchProducts | { query: string, fulfilment: Fulfilment \| null } |
| `search_services` | verified_user | catalogue-quotes-service.searchServices | { need: string, category: string \| null, at: IsoUtc \| null, emergency: boolean } |
| `get_delivery_quote` | verified_user | delivery-service.quote | { locationId: Uuid, addressId: Uuid \| null, items: ItemRequest[] } |
| `create_order_draft` | verified_user | order-booking-service.createDraft | { vendorId: Uuid, items: ItemRequest[], fulfilment: Fulfilment, addressId: Uuid \| null, deliveryQuoteId: Uuid \| null } |
| `update_order_draft` | verified_user | order-booking-service.updateDraft | { draftId: Uuid, items: ItemRequest[] \| null, fulfilment: Fulfilment \| null, addressId: Uuid \| null, deliveryQuoteId: Uuid \| null } |
| `create_booking_draft` | verified_user | order-booking-service.createBookingDraft | { vendorId: Uuid, serviceId: Uuid, at: IsoUtc, addressId: Uuid \| null, description: string, quoteId: Uuid \| null } |
| `request_quote` | verified_user | catalogue-quotes-service.createQuoteRequest | { vendorIds: Uuid[], need: string, addressId: Uuid \| null, preferredAt: IsoUtc \| null } |
| `confirm_order` | confirmation | order-booking-service.requestConfirmation | { draftId: Uuid, summaryHash: SummaryHash } |
| `confirm_booking` | confirmation | order-booking-service.requestBookingConfirmation | { draftId: Uuid, summaryHash: SummaryHash } |
| `get_balance` | verified_user | wallet-payments-service.getBalance | {} |
| `create_topup_link` | verified_user | wallet-payments-service.createTopUpLink | { amountCents: PositiveCents } |
| `track` | own_orders | order-booking-service.getStatus | { ref: OrderRef \| null } |
| `cancel` | own_orders_cancel | order-booking-service.cancel | { ref: OrderRef, reason: string \| null } |
| `switch_fulfilment` | before_vendor_accepts | order-booking-service.switchFulfilment | { draftId: Uuid \| null, ref: OrderRef \| null, to: Fulfilment } |
| `open_dispute` | own_orders | reviews-disputes-service.openDispute | { ref: OrderRef, description: string } |
| `leave_review` | completed_orders | reviews-disputes-service.createReview | { ref: OrderRef, rating: int, comment: string \| null } |
| `update_address` | verified_user | user-service.addAddress, user-service.setDefaultAddress | { address: { line1: string, line2: string \| null, city: string, province: Province, postalCode: PostalCode, notes: string \| null }, makeDefault: boolean } |
| `set_language` | verified_user | user-service.updateProfile | { language: Locale } |
| `handoff_to_human` | always_allowed | event:handoff.requested | { reason: "user_asked" \| "clarification_failed" \| "frustration" } |

## Message templates

French copy reviewed by a native speaker: **no**. Words to confirm: RAMASSAGE, PLUS, REPRENDRE, PRÊT, REMIS, AIDE.

| Key | For | Variables | Buttons | WhatsApp UTILITY | Masked in the stored copy |
|---|---|---|---|---|---|
| `summary.product` | customer | { vendorName: string, items: ({ name: string, qty: int, unitPriceCents: Cents })[], fulfilment: { kind: "delivery", feeCents: Cents, eta: string } \| { kind: "pickup", address: string, ready: string }, serviceFeeCents: Cents, taxCents: Cents, totalCents: PositiveCents, payment: { kind: "wallet", balanceCents: Cents } \| { kind: "link" } \| { kind: "split", walletCents: PositiveCents, linkCents: PositiveCents } } | confirm, change, cancel | – | – |
| `summary.booking` | customer | { vendorName: string, service: string, slot: string, calloutFeeCents: Cents, serviceFeeCents: Cents, taxCents: Cents, totalCents: PositiveCents, payment: { kind: "wallet", balanceCents: Cents } \| { kind: "link" } \| { kind: "split", walletCents: PositiveCents, linkCents: PositiveCents } } | confirm, change, cancel | – | – |
| `confirm.pin_link` | customer | { url: HttpsUrl, amountCents: PositiveCents, expiresMinutes: int } | open_link | – | – |
| `confirm.pay_link` | customer | { url: HttpsUrl, amountCents: PositiveCents, expiresMinutes: int } | open_link | – | – |
| `order.confirmed` | customer | { ref: OrderRef, vendorName: string, fulfilment: "delivery" \| "pickup" } | – | yes | – |
| `order.accepted` | customer | { ref: OrderRef, vendorName: string, fulfilment: "delivery" \| "pickup", ready: string } | – | yes | – |
| `order.ready_pickup` | customer | { ref: OrderRef, vendorName: string, address: string, openUntil?: string, holdUntil: string, pickupCode: PickupCode, mapUrl?: HttpsUrl } | – | yes | pickupCode |
| `delivery.picked_up` | customer | { ref: OrderRef, eta: string, trackUrl: HttpsUrl } | – | yes | – |
| `delivery.arriving` | customer | { ref: OrderRef, minutes: int } | – | yes | – |
| `order.delivered` | customer | { ref: OrderRef } | – | yes | – |
| `booking.on_the_way` | customer | { ref: OrderRef, vendorName: string, eta: string } | – | yes | – |
| `booking.final_quote` | customer | { ref: OrderRef, vendorName: string, work: string, priceCents: PositiveCents, taxCents: Cents, totalCents: PositiveCents, payment: { kind: "wallet", balanceCents: Cents } \| { kind: "link" } \| { kind: "split", walletCents: PositiveCents, linkCents: PositiveCents } } | confirm, decline | yes | – |
| `order.cancelled` | customer | { ref: OrderRef, reason: "customer" \| "vendor_declined" \| "not_accepted" \| "vendor_cancelled" \| "delivery_failed" \| "unclaimed" \| "support", refundCents: Cents, refundTo: "wallet" \| "card" } | – | yes | – |
| `refund.issued` | customer | { ref: OrderRef, amountCents: PositiveCents, refundTo: "wallet" \| "card" } | – | yes | – |
| `wallet.low_balance` | customer | { balanceCents: Cents } | – | yes | – |
| `pin.locked` | customer | { resetUrl: HttpsUrl, expiresMinutes: int } | open_link | yes | – |
| `pin.reset_alert` | customer | { notMeUrl: HttpsUrl } | not_me | yes | – |
| `pin.reset_hold` | customer | { capCents: PositiveCents, until: string } | – | – | – |
| `cancel.confirm` | customer | { ref: OrderRef, refundCents: Cents, paidCents: PositiveCents, refundTo: "wallet" \| "card", code?: ActionCode } | confirm, keep | – | – |
| `secret.exposed_warning` | customer | { kind: "pin" \| "card", resetUrl?: HttpsUrl } | – | – | – |
| `secret.otp_in_chat` | customer | {} | – | – | – |
| `secret.reminder` | customer | {} | – | – | – |
| `secret.number_hidden` | customer | {} | – | – | – |
| `emergency.safety_first` | customer | { hazard: "gas" \| "fire" \| "electrical" \| "carbon_monoxide" } | – | – | – |
| `handoff.started` | customer | { wait?: string } | – | – | – |
| `error.generic` | customer | {} | – | – | – |
| `account.frozen` | customer | { notMeUrl: HttpsUrl } | not_me | yes | – |
| `account.unfrozen` | customer | { notMeUrl: HttpsUrl } | not_me | yes | – |
| `security.not_me_link` | customer | { notMeUrl: HttpsUrl } | not_me | – | – |
| `muse.linked` | customer | { clientName: string, capCents: PositiveCents, until: string, notMeUrl: HttpsUrl } | not_me | yes | – |
| `muse.link_sent` | customer | { clientName: string, purpose: "link" \| "order" \| "booking" \| "topup" \| "cancel", ref?: OrderRef, url: HttpsUrl, expiresMinutes: int } | open_link | yes | – |
| `delivery.short_delay` | customer | { ref: OrderRef } | – | yes | – |
| `vendor.new_order` | vendor | { ref: OrderRef, items: string, subtotalCents: PositiveCents, fulfilment: "delivery" \| "pickup", acceptMinutes: int, code?: ActionCode } | accept, decline | yes | – |
| `vendor.new_booking` | vendor | { ref: OrderRef, service: string, slot: string, area: string, calloutCents: Cents, acceptMinutes: int, code?: ActionCode } | accept, decline | yes | – |
| `vendor.order_reminder` | vendor | { ref: OrderRef, minutesLeft: int, code?: ActionCode } | accept, decline | yes | – |
| `vendor.accepted_ready_prompt` | vendor | { ref: OrderRef, code?: ActionCode } | mark_ready | yes | – |
| `vendor.code_reprompt` | vendor | { action: "accept" \| "decline" \| "ready" \| "pause" \| "resume", ref?: OrderRef, code: ActionCode } | confirm_action | – | – |
| `vendor.already_done` | vendor | { ref: OrderRef, action: "accepted" \| "declined" \| "marked_ready" \| "picked_up" \| "cancelled", by?: string, at: string } | open_dashboard | – | – |
| `vendor.late_reply` | vendor | { ref: OrderRef, reason: "not_accepted" \| "customer_cancelled" \| "support", at: string } | open_dashboard | – | – |
| `vendor.order_cancelled` | vendor | { ref: OrderRef, reason: "customer" \| "not_accepted" \| "delivery_failed" \| "support" } | open_dashboard | yes | – |
| `vendor.pause_confirm` | vendor | { storeName: string, code?: ActionCode } | confirm_pause | – | – |
| `vendor.paused` | vendor | { storeName: string, by?: string, at: string, notMeUrl: HttpsUrl, code?: ActionCode } | resume, not_me | yes | – |
| `vendor.resumed` | vendor | { storeName: string, by?: string, at: string, notMeUrl: HttpsUrl } | pause, not_me | yes | – |
| `vendor.step_up` | vendor | { until: string, notMeUrl: HttpsUrl } | open_dashboard, not_me | yes | – |
| `vendor.sms_locked` | vendor | { until: string, notMeUrl: HttpsUrl } | open_dashboard, not_me | yes | – |
| `vendor.wrong_code` | vendor | { action?: "accept" \| "decline" \| "ready" \| "pause" \| "resume", ref?: OrderRef, code?: ActionCode } | open_dashboard | – | – |
| `vendor.help` | vendor | {} | open_dashboard | – | – |
| `vendor.which_do_you_mean` | vendor | { word: "yes" \| "no", vendorRef: OrderRef } | as_vendor, as_customer | – | – |
| `vendor.payout_sent` | vendor | { amountCents: PositiveCents, period: string, arrivesBy?: string } | open_dashboard | yes | – |
| `vendor.document_expiring` | vendor | { documentKind: "id" \| "business_reg" \| "licence_electrical" \| "licence_gas" \| "licence_plumbing" \| "insurance_liability" \| "other", expiresOn: string } | open_dashboard | yes | – |

### Templates still to write

| Key | For | Written at step | Why |
|---|---|---|---|
| `otp.code` | customer | 6 | auth-security texts the one-time code (§9); also used for vendor staff phones and Muse linking. |
| `onboarding.welcome` | customer | 16 | First reply to a new number: who Dovo is (an AI assistant) and the language choice (§10, LANGUAGE). |
| `onboarding.ask_name` | customer | 16 | Onboarding NAME step (§10). |
| `onboarding.ask_address` | customer | 16 | Onboarding ADDRESS step, with the WhatsApp location request (§10, CONVERSATION 'Channel rendering'). |
| `onboarding.not_served` | customer | 16 | Address outside the served area: offer the waitlist (§10). |
| `onboarding.setup_link` | customer | 16 | SETUP_LINK_SENT: the secure setup link (OTP, terms, PIN) (§10). |
| `onboarding.reminder` | customer | 16 | The single reminder after 24 h of unfinished onboarding (§10). |
| `onboarding.wallet_offer` | customer | 16 | WALLET_OFFERED step with a top-up link (§10). |
| `wallet.topup_link` | customer | 16 | create_topup_link sends a secure top-up link; wallet.low_balance tells the user to ask for one. |
| `wallet.balance` | customer | 16 | Answer to the BALANCE / SOLDE shortcut (CONVERSATION core rule 4). |
| `booking.confirmed` | customer | 13 | Booking confirmed after PIN or payment; order.confirmed covers products only. |
| `booking.started` | customer | 13 | Trades proactive update 'started' (CONVERSATION core rule 5). |
| `booking.completed` | customer | 13 | Trades proactive update 'done' (CONVERSATION core rule 5). |
| `booking.reminder` | customer | 17 | messaging-gateway lists the UTILITY template booking_reminder; no key sends it yet. |
| `order.substitution_offer` | customer | 13 | Out of stock after confirmation: the vendor's substitute, reply YES/NO (CONVERSATION 'Edge cases', order.substitution_proposed). |
| `order.declined` | customer | 13 | Vendor declined or did not accept in time: apology, automatic refund and the next-best vendor as a new summary (CONVERSATION 'Edge cases'). |
| `order.unclaimed_reminder` | customer | 13 | The one reminder before READY_FOR_PICKUP becomes UNCLAIMED (§5). |
| `delivery.failed` | customer | 13 | Courier failure: apologise, then rebook or refund per policy (CONVERSATION 'Edge cases', DELIVERY_FAILED). |
| `delivery.pickup_offer` | customer | 13 | Over-cap delivery where staff choose offer_pickup with the delivery fee refunded (§19). |
| `review.request` | customer | 15 | messaging-gateway lists the UTILITY template review_request; leave_review needs a prompt. |
| `dispute.update` | customer | 15 | open_dispute and dispute.* events need customer updates. |
| `muse.unlinked` | customer | 22 | Confirmation after the owner texts UNLINK or unlinks a client on the clients page (§24). |
| `vendor.block_lifted` | vendor | 19 | §18: the owner is told by text when staff lift a block; account.unfrozen covers customers, staff-phone and command-lock lifts have no key. |
| `messaging.stop_confirmed` | customer | 8 | Reply to STOP / ARRÊT (opt-out) handled in messaging-gateway. |
| `messaging.start_confirmed` | customer | 8 | Reply to START / REPRENDRE (opt-in) handled in messaging-gateway. |
| `messaging.help` | customer | 8 | Carrier-required reply to HELP / AIDE handled in messaging-gateway before the agent. |
| `wallet.closed` | customer | 12 | closeWallet / wallet.closed: the refunded amount and any remainder. |
| `privacy.erasure_done` | customer | 7 | Confirmation that the account was deleted or anonymised (§22). |
| `vendor.decline_reasons` | vendor | 17 | After a Decline tap, the reason list Out of stock / Too busy / Closing soon / Other (§17, WhatsApp). |
| `vendor.declined_done` | vendor | 16 | Every command is answered: confirmation of a decline (§14). |
| `vendor.ready_done` | vendor | 16 | Answer to READY: 'D4821 is marked ready. A courier is on the way.' (CONVERSATION sample). |
| `vendor.picked_done` | vendor | 16 | Answer to PICKED with a right pickup code (§14). |
| `vendor.pickup_code_wrong` | vendor | 16 | Wrong pickup code, and PICKED off for that order after 5 (§17). |
| `vendor.reprompt_limit` | vendor | 16 | After 3 re-prompts per order per hour, point to the dashboard (§17). |
| `vendor.phone_frozen` | vendor | 17 | A vendor 'this wasn't me' freezes that staff phone and alerts the owner (§18). |
| `vendor.staff_alert` | vendor | 17 | Owner alert when a lock or step-up fires on another staff member's number (§14, §17 'Who gets which message'). |
| `vendor.payout_failed` | vendor | 17 | notification-service consumes payout.failed; no key tells the owner. |
| `vendor.payout_account_changed` | vendor | 17 | §18 lists 'payout account changed' as a security change with 'This wasn't me'. |
| `vendor.approved` | vendor | 17 | notification-service consumes vendor.approved (onboarding done). |

## Settings

Defaults still to confirm: refundTwoPersonThresholdCents, simChangeHoldHours, overCapDecisionMinutes, wallet.maxBalanceCents, wallet.maxTopUpPerDayCents, wallet.firstWeekOrderCapPerDayCents.

```json
{
  "serviceFeeCents": 250,
  "commissionBps": {
    "goods": 500,
    "trades": 800
  },
  "acceptTimeoutMin": 10,
  "pickupHoldMinutes": 120,
  "pickupMaxKm": 25,
  "summaryTtlMin": 30,
  "linkTtl": {
    "pinApproveMin": 10,
    "setupMin": 30,
    "pinResetMin": 30,
    "topupMin": 30,
    "museLinkMin": 30,
    "clientsMin": 30,
    "notMeHours": 72,
    "trackDays": 7
  },
  "pinMaxAttempts": 5,
  "otp": {
    "ttlMin": 5,
    "maxAttempts": 5,
    "maxSends": 3,
    "sendWindowMin": 15
  },
  "reverifyInactiveDays": 90,
  "postResetHoldHours": 24,
  "postResetCapCents": 5000,
  "simChangeHoldHours": 72,
  "deliveryEtaToleranceMin": 15,
  "deliveryFeeAdjustmentBps": 0,
  "deliveryAbsorbCapCents": 500,
  "overCapDecisionMinutes": 10,
  "payoutDisputeBufferDays": 7,
  "refundTwoPersonThresholdCents": 0,
  "wallet": {
    "maxBalanceCents": 100000,
    "maxTopUpPerDayCents": 50000,
    "firstWeekOrderCapPerDayCents": 30000
  }
}
```
