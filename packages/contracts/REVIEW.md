# Contract review tables

Generated from `packages/contracts` by `pnpm --filter @heydovo/contracts review`. Do not edit by hand.

Every contract is a **v1 draft** until its service is built. "From" says where a shape came from:
`documented` (written in the docs), `designed` (worked out in this package) or `mixed`.
A named type such as `Uuid`, `Cents` or `E164` is defined in `src/common`.

Totals: 153 methods (68 web-facing), 92 events, 22 agent tools, 56 templates.

## admin-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `listReviewItems` | read | **web-facing** (AdminPortalApi; staff session: owner, support, ops, finance; never from the browser: actor; standard rate limit) | – | { actor: StaffActor, status?: ReviewItemStatus, kind?: ReviewItemKind, assignee?: "me" \| "none" \| "anyone", page?: { cursor?: string, limit?: int } } | { items: ReviewItem[], nextCursor?: string } | – | designed | [CONFIRM] which staff roles see and act on which review kinds; every role is let through here and admin-service filters by kind. `actor` is the signed-in staff member, built by api-gateway (AUTH.md §6). |
| `assignReviewItem` | write | **web-facing** (AdminPortalApi; staff session: owner, support, ops, finance; never from the browser: actor; standard rate limit) | – | { actor: StaffActor, reviewItemId: Uuid, assigneeId: AuthUserId, idempotencyKey: IdempotencyKey } | ReviewItem | – | designed | [CONFIRM] which staff roles see and act on which review kinds; every role is let through here and admin-service filters by kind. `actor` is the signed-in staff member, built by api-gateway (AUTH.md §6). |
| `resolveReviewItem` | write | **web-facing** (AdminPortalApi; staff session: owner, support, ops, finance; never from the browser: actor; standard rate limit) | – | { actor: StaffActor, reviewItemId: Uuid, resolution: string, idempotencyKey: IdempotencyKey } | ReviewItem | – | designed | [CONFIRM] which staff roles see and act on which review kinds; every role is let through here and admin-service filters by kind. `actor` is the signed-in staff member, built by api-gateway (AUTH.md §6). Resolving only records the outcome and the audit entry: a lift, refund or over-cap decision is its own call (auth-security liftBlock, wallet refund, order-booking decideDeliveryOverCap). |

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
| `message.send` | messaging-gateway | { toE164?: E164, toBsuid?: Bsuid, channel?: Channel, text: string, buttons?: ({ id: string, label: string })[], linkButton?: { label: string, url: HttpsUrl }, list?: { buttonLabel: string, rows: ({ id: string, title: string, description?: string })[] }, locationRequest?: true, templateKey?: string, templateVars?: Record<string, string \| SignedCents>, locale?: Locale, mediaRefs?: string[], priority: MessagePriority } | text, templateVars, buttons, linkButton | mixed | auth-security-service produces it for one-time codes. `locale` and the priority values are designed [CONFIRM]. Open question: admin-service also sends staff takeover replies as message.send (services/agent-orchestrator/CLAUDE.md), but the producer table does not list it; add it once confirmed. |

## auth-security-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `createSecureLink` | write | internal | order-booking-service, wallet-payments-service, agent-orchestrator, notification-service, mcp-connector-service | { purpose: LinkPurpose, userId: Uuid, refType?: RefType, refId?: Uuid, amountCents?: PositiveCents, summaryHash?: SummaryHash, idempotencyKey: IdempotencyKey } | { linkId: Uuid, url: HttpsUrl, expiresAt: IsoUtc } | out: url | mixed | Each caller may create only its own purposes (SECURE_LINK_PURPOSES_BY_CALLER). |
| `resolveLink` | read | **web-facing** (SecurePagesApi; link: setup, pin_approve, pin_reset, topup, pay_link, track, privacy, not_me, unfreeze, muse_link, clients, vendor_action, passkey_register, email_confirm, factor, factor_cancel, factor_undo; never from the browser: token; strict rate limit; Turnstile; the page gets only: purpose, locale, firstName, amountCents, expiresAt, pinState, vendorAction) | – | { token: LinkToken } | { purpose: LinkPurpose, locale: Locale, firstName?: string, amountCents?: Cents, expiresAt: IsoUtc, pinState: "ok" \| "locked" \| "reset_required" \| "not_set", vendorAction?: { action: "ready" \| "pause", orderRef?: OrderRef, storeName: StoreName }, linkId: Uuid, otpRequired: boolean, otpVerifiedAt?: IsoUtc, userId: Uuid, refType?: RefType, refId?: Uuid } | in: token | mixed | api-gateway keeps `userId`, `linkId`, the ref and the OTP fields for itself and gives the page only the `LinkView` fields. For a `vendor_action` link (D-081 A1) `userId` is the vendor staff member the link is bound to (the subject the gateway counts requests against), `pinState` is `not_set` (a vendor link takes no PIN), the ref is the order of a ready link, `locale` is the one the link was created with and `vendorAction` names the action, the order's short ref and the store (display text from the creator, D-090); nothing acts until the page's one POST, which api-gateway turns into `useVendorActionLink`. |
| `createVendorActionLink` | write | internal | order-booking-service, vendor-service | { action: VendorLinkAction, staffId: Uuid, vendorId: Uuid, locationId: Uuid, phoneE164: E164, orderId?: Uuid, orderRef?: OrderRef, storeName: StoreName, locale: Locale, idempotencyKey: IdempotencyKey } | { linkId: Uuid, url: HttpsUrl, expiresAt: IsoUtc } | out: url | designed | Each caller may create only its own action (VENDOR_ACTION_LINKS_BY_CALLER). A retry with the same key answers with the same link even at the cap. Voided with the order's open actions on `order.*` (§17), by any staff change for that member (`vendor.updated`), and when a step-up hour starts on that number (D-081 C11). |
| `useVendorActionLink` | write (single-use token) | internal | api-gateway | { token: LinkToken } | { action: VendorLinkAction, actor: VendorActor, locationId: Uuid, refType?: "order", refId?: Uuid } | in: token | designed | BLOCKED during a step-up hour on the link's phone or while that staff phone is frozen (D-074 item 4, §18); FORBIDDEN when the staff member is no longer at that vendor and location, or may no longer pause; VENDOR_NOT_APPROVED when the vendor's status (auth-security's cache) is not `approved`. A refused link is not spent. |
| `startOtp` | write | **web-facing** (SecurePagesApi; link: setup, pin_reset, muse_link, privacy, pin_approve, unfreeze, factor; never from the browser: token, phoneE164; strict rate limit; Turnstile) | vendor-service | { purpose: OtpPurpose, phoneE164?: E164, token?: LinkToken, idempotencyKey: IdempotencyKey } | { challengeId: Uuid, expiresAt: IsoUtc, sendsLeft: int } | in: token | mixed | ACCOUNT_FROZEN is never returned for an `unfreeze` link: that page exists for a frozen account (D-035). |
| `verifyOtp` | write (single-use token) | **web-facing** (SecurePagesApi; link: setup, pin_reset, muse_link, privacy, pin_approve, unfreeze, factor; never from the browser: token; strict rate limit; Turnstile) | vendor-service | { challengeId: Uuid, code: OtpCode, token?: LinkToken, holderPin?: Pin } | { verified: true } | in: code, in: token, in: holderPin | designed | D-106: on a setup link whose number another account holds, the right code without that account's PIN, or with a wrong one, is PIN_INCORRECT and the code stays usable; a wrong one never touches that account's PIN lock, but 5 per number per 24 hours make this path RATE_LIMITED for the day and spend the code; that account Frozen is ACCOUNT_FROZEN, suspended or without a PIN FORBIDDEN, all before the PIN is checked. |
| `setPin` | write (single-use token) | **web-facing** (SecurePagesApi; link: setup, pin_reset; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken, pin: Pin, pinConfirm: Pin, passkeyPass?: OneTimeSecret, emailPass?: OneTimeSecret } | { ok: true, registrationTicket?: OneTimeSecret, registrationExpiresAt?: IsoUtc } | in: token, in: pin, in: pinConfirm, in: passkeyPass, in: emailPass, out: registrationTicket | documented | D-147: on a `setup` link whose code is verified and whose person already has a PIN (`resolveLink` answers `pinState` other than `not_set`), the page asks for that PIN and sends it as both `pin` and `pinConfirm`. The right PIN uses the link and answers the same registration ticket a new PIN would; nothing is replaced and `pin.set` is not sent again. A wrong PIN counts toward the same lock as `verifyPin` (PIN_INCORRECT, then PIN_LOCKED); a locked or reset-required PIN is refused before any hash. A setup link never replaces an existing PIN. |
| `startPasskeyCheck` | write (single-use token) | **web-facing** (SecurePagesApi; link: pin_reset, unfreeze, factor; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken } | { options: { challenge: string, timeout: int, rpId: string, userVerification: "required" }, expiresAt: IsoUtc } | in: token | designed | A challenge lives 5 minutes; a link holds at most 3 live ones (a fourth start ends the oldest), so a looping caller cannot end the one a person is answering at once. On an `unfreeze` link of a person with no passkey that counts, the gateway asks for the one-time code first (`otpRequired`). |
| `finishPasskeyCheck` | write (single-use token) | **web-facing** (SecurePagesApi; link: pin_reset, unfreeze, factor; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken, response: { id: string, rawId: string, type: "public-key", clientExtensionResults: Record<string, unknown>, authenticatorAttachment?: "platform" \| "cross-platform", response: { clientDataJSON: string, authenticatorData: string, signature: string, userHandle?: string } } } | { passkeyPass: OneTimeSecret, expiresAt: IsoUtc } | in: token, out: passkeyPass | designed | FORBIDDEN for a check that does not pass, one answer for every reason (no live challenge, no passkey or someone else's, the wrong origin or relying party, no user verification, a bad signature, a sign count that went back); the page starts a new check. The pass lives 5 minutes and is used once. |
| `startEmailCode` | write (single-use token) | **web-facing** (SecurePagesApi; link: pin_reset, unfreeze, factor; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken } | { expiresAt: IsoUtc } | in: token | designed | 10 minutes, 5 tries, 3 sends per person per 15 minutes (OTP_SEND_LIMIT); a new code ends the link's earlier one. RATE_LIMITED while the emailed code is locked: 10 wrong codes within 24 hours, across every challenge, lock it for 24 hours (D-094 item 2); the passkey and support still work. |
| `finishEmailCode` | write (single-use token) | **web-facing** (SecurePagesApi; link: pin_reset, unfreeze, factor; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken, code: OtpCode } | { emailPass: OneTimeSecret, expiresAt: IsoUtc } | in: token, in: code, out: emailPass | designed | OTP_INCORRECT for every code that does not pass, whatever the reason (wrong, no confirmed email, a passkey decides, no code sent); the fifth wrong try ends the challenge (OTP_EXPIRED after it). RATE_LIMITED while locked (D-094 item 2). The pass lives 5 minutes and is used once. |
| `startPasskeyRegistration` | write (single-use token) | **web-facing** (SecurePagesApi; link: passkey_register; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken } | { options: { challenge: string, timeout: int, rp: { id: string, name: "Hey Dovo" }, user: { id: string, name: string, displayName: "Hey Dovo" }, pubKeyCredParams: ({ type: "public-key", alg: -7 \| -257 })[], attestation: "none", authenticatorSelection: { residentKey: "required", userVerification: "required" } }, expiresAt: IsoUtc } | in: token | designed |  |
| `finishPasskeyRegistration` | write (single-use token) | **web-facing** (SecurePagesApi; link: passkey_register; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken, response: { id: string, rawId: string, type: "public-key", clientExtensionResults: Record<string, unknown>, authenticatorAttachment?: "platform" \| "cross-platform", response: { clientDataJSON: string, attestationObject: string, transports?: ("ble" \| "cable" \| "hybrid" \| "internal" \| "nfc" \| "smart-card" \| "usb")[] } } } | Ack | in: token | designed |  |
| `addEmail` | write (single-use token) | **web-facing** (SecurePagesApi; link: passkey_register; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken, email: EmailAddress } | Ack | in: token, in: email | designed | The answer is the same whether or not the email is sent (a failed send is logged, never told to the page; the person adds it again later). FORBIDDEN while the person is Frozen, locked, reset-required, or under a SIM-change or `inactive_reset` block (as `setPin` and passkey registration answer), or when a confirmed email is already on file (changing it is the factor page's, D-079). An unconfirmed email given earlier is replaced. |
| `startFactorAdd` | write (single-use token) | **web-facing** (SecurePagesApi; link: factor; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken, pin: Pin, passkeyPass?: OneTimeSecret, emailPass?: OneTimeSecret } | { registrationTicket: OneTimeSecret, registrationExpiresAt: IsoUtc } | in: token, in: pin, in: passkeyPass, in: emailPass, out: registrationTicket | designed | FORBIDDEN, before the PIN, while Frozen, locked, reset-required or under a SIM-change or `inactive_reset` block, when a passkey or confirmed email counts and its pass is missing or not valid (the pass is used before the PIN is checked: a wrong PIN needs a new check), or, for a first factor, when the number lookup reports a recent SIM change or port (support instead; a lookup that cannot answer does not refuse, D-081 C19). RATE_LIMITED: 3 factor pages per 7 days once a first factor added later was cancelled (D-081 C16). A wrong PIN counts toward the lock and leaves the link usable; a right one uses it. |
| `removeFactor` | write (single-use token) | **web-facing** (SecurePagesApi; link: factor; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken, pin: Pin, factor: "passkey" \| "email", passkeyPass?: OneTimeSecret, emailPass?: OneTimeSecret } | Ack | in: token, in: pin, in: passkeyPass, in: emailPass | designed | FORBIDDEN, before the PIN, while Frozen, locked, reset-required or blocked, when nothing counts, or when the counting factor's pass is missing or not valid. A wrong PIN counts toward the lock; a right one uses the link. |
| `cancelFactor` | write (single-use token) | **web-facing** (SecurePagesApi; link: factor_cancel; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken } | Ack | in: token | designed |  |
| `confirmEmail` | write (single-use token) | **web-facing** (SecurePagesApi; link: email_confirm; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken } | Ack | in: token | designed | FORBIDDEN while the person is Frozen or blocked (as `addEmail`), or when the email was replaced or its factor cancelled (a freeze cancels a factor that does not count yet, D-079, D-096 item 5, and voids the link). |
| `verifyPin` | write (single-use token) | **web-facing** (SecurePagesApi; link: pin_approve, muse_link; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken, pin: Pin } | Ack | in: token, in: pin | documented |  |
| `startPinReset` | write | **web-facing** (SecurePagesApi; link: pin_approve; never from the browser: token, userId; strict rate limit; Turnstile; the page gets only: expiresAt) | agent-orchestrator | { userId?: Uuid, token?: LinkToken, idempotencyKey: IdempotencyKey } | { linkId: Uuid, url: HttpsUrl, expiresAt: IsoUtc } | in: token, out: url | designed |  |
| `getSpendAllowance` | read | internal | order-booking-service | { userId: Uuid } | { walletApprovals: "allowed" \| "capped" \| "blocked", remainingCents?: Cents, until?: IsoUtc, blockKind?: BlockKind } | – | designed |  |
| `redeemApproval` | write | internal | wallet-payments-service | { approvalId: ApprovalId, bound: { userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents }, idempotencyKey: IdempotencyKey } | { approved: true } | in: approvalId | documented |  |
| `issueActionCode` | write | internal | agent-orchestrator, notification-service | { phoneE164: E164, staffId: Uuid, actions: VendorActionKind[], refType?: "order" \| "booking" \| "location", refId?: Uuid, idempotencyKey: IdempotencyKey } | { buttonToken: ButtonToken, expiresAt: IsoUtc } | out: buttonToken | mixed | BLOCKED only while that staff phone is frozen. A step-up hour does not stop the record: its taps are refused during the hour (`verifyActionCode`), and a token issued during it works after the hour ends; tokens issued before the hour were voided when it started (D-082 3.9). RATE_LIMITED is kept for a per-phone issue cap, not enforced yet. The record is voided when its step ends (`order.*`, `booking.*`), by any staff change for that member (`vendor.updated`), and when a step-up hour starts on that number. |
| `verifyActionCode` | write (single-use token) | internal | agent-orchestrator | { phoneE164: E164, action: VendorActionKind, buttonToken: ButtonToken } | { action: VendorActionKind, refType?: "order" \| "booking" \| "location", refId?: Uuid } | in: buttonToken | mixed | CODE_INCORRECT, one answer for a token that is unknown, used, voided, expired, for another phone or for an action it was not issued for. BLOCKED during a step-up hour on that number (the vendor portal only, D-074 item 4) or while its staff phone is frozen. No reply or step-up code any more (D-074, D-081 A2). |
| `verifyStaffSession` | read | internal | api-gateway | { jwt: SessionJwt } | { twoFactorAt: IsoUtc, staffId: AuthUserId, role: StaffRole, email: Email } | in: jwt | mixed | `email` added by D-080 so one staff member's Access sign-in cannot carry another's Supabase session. |
| `verifyApplicantSession` | read | internal | api-gateway | { jwt: SessionJwt } | { authUserId: AuthUserId, email: Email, twoFactorAt: IsoUtc } | in: jwt | designed | Added by D-080: on auth-security's VendorPortalApi entrypoint, beside verifyVendorSession. |
| `verifyVendorSession` | read | internal | api-gateway | { jwt: SessionJwt, vendorId?: Uuid } | { twoFactorAt: IsoUtc, authUserId: AuthUserId, staffId: Uuid, vendorId: Uuid, role: VendorStaffRole, vendorStatus: VendorStatus, locationIds: Uuid[] } | in: jwt | mixed | `vendorId` (optional, additive) added by D-083 item 2 and D-084 item 2: the vendor selector, so one person can be staff at two vendors (D-059). The role then comes from auth-security's vendor_staff_index; any non-empty `vendor_role` in app_metadata still counts as a membership claim. The status comes from auth-security's event-fed cache (D-083 item 1); a vendor not in it is UNAVAILABLE. |
| `requireReverification` | write | internal | wallet-payments-service, admin-service | { userId: Uuid, reason: ReverifyReason, idempotencyKey: IdempotencyKey } | Ack | – | mixed |  |
| `checkSecretExposure` | write (single-use token) | internal | messaging-gateway, mcp-connector-service | { sender: Sender, candidates: string[] } | { results: ExposureResult[] } | in: candidates | documented |  |
| `getCommandPolicy` | read | internal | agent-orchestrator | { phoneE164: E164 } | { stepUpUntil?: IsoUtc, frozen: boolean } | – | documented |  |
| `recordCommandSignal` | write | internal | agent-orchestrator | { phoneE164: E164, kind: CommandSignalKind, idempotencyKey: IdempotencyKey } | Ack | – | documented | `accept` is reported only for an accept that changed an order (a YES on an order that was pending), never for a YES on an unknown or settled ref; it ends a run of declines, so "three declines in a row" means none accepted between them (D-090). An accept never starts an hour, and a signal sent during an hour is not kept. |
| `approveStaffAction` | write | **web-facing** (AdminPortalApi; staff session: owner, finance, support, fresh 2FA; never from the browser: staffJwt; strict rate limit) | – | { action: StaffApprovalAction, refType: ApprovalRefType, refId: Uuid, amountCents?: Cents, staffJwt: SessionJwt, idempotencyKey: IdempotencyKey } | { approvalId: ApprovalId, expiresAt: IsoUtc } | in: staffJwt, out: approvalId | mixed | Requires a fresh 2FA (within 10 minutes) on the staff session (AUTH.md §4). `close_wallet` as an approval action and `block`, `chargeback`, `user` as ref types are designed: §20 lists four actions and does not say what a lift, an evidence pack or a wallet closing is bound to. |
| `redeemStaffApprovals` | write | internal | wallet-payments-service | { approvalIds: ApprovalId[], bound: { action: StaffApprovalAction, refType: ApprovalRefType, refId: Uuid, amountCents?: Cents }, idempotencyKey: IdempotencyKey } | { approved: true, staffIds: AuthUserId[] } | in: approvalIds | documented | Also counts what each staff member approved alone in the last 24 hours: past `refundStaffDailyCapCents`, one approval is not enough (STAFF_APPROVAL_REQUIRED, D-026). |
| `listBlocks` | read | **web-facing** (AdminPortalApi; staff session: owner, support, finance, ops; never from the browser: staffJwt; standard rate limit) | – | { staffJwt: SessionJwt, subject: BlockSubject } | { blocks: ({ blockId: Uuid, kind: BlockKind, setAt: IsoUtc, until?: IsoUtc, liftedAt?: IsoUtc, liftable: boolean, needsSecondApproval: boolean })[] } | in: staffJwt | mixed |  |
| `liftBlock` | write | **web-facing** (AdminPortalApi; staff session: owner, support, finance, fresh 2FA; never from the browser: staffJwt; strict rate limit) | – | { staffJwt: SessionJwt, blockId: Uuid, reason: string, identityCheck: { passed: boolean, checks: string[] }, approvalIds?: ApprovalId[], idempotencyKey: IdempotencyKey } | Ack | in: staffJwt, in: approvalIds | mixed |  |
| `freeze` | write (single-use token) | **web-facing** (SecurePagesApi; link: not_me, factor_cancel, factor_undo; never from the browser: linkToken, buttonToken; strict rate limit; Turnstile) | agent-orchestrator | { linkToken?: LinkToken, buttonToken?: ButtonToken } | { frozen: "account" \| "staff_phone" } | in: linkToken, in: buttonToken | mixed |  |
| `unfreeze` | write (single-use token) | **web-facing** (SecurePagesApi; link: unfreeze; never from the browser: token; strict rate limit; Turnstile) | – | { token: LinkToken, pin: Pin, passkeyPass?: OneTimeSecret, emailPass?: OneTimeSecret } | Ack | in: token, in: pin, in: passkeyPass, in: emailPass | designed | Also BLOCK_NOT_LIFTABLE while a PIN-reset cooldown or a SIM-change block is active on the account: after a SIM swap the link, the OTP and the new PIN can all be the attacker's, so only staff lift it then (D-047). |
| `verifyStepUp` | read | internal | wallet-payments-service | { userId: Uuid, purpose: "close_wallet" } | { verifiedAt: IsoUtc } | – | designed |  |
| `listStepUpCodes` | read | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | – | { actor: VendorActor } | { codes: ({ staffId: Uuid, phoneLast4: string, code: ActionCode, until: IsoUtc })[] } | out: codes | designed |  |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `auth.phone_verified` | user-service | { userId: Uuid, phoneE164: E164, holderUserId?: Uuid } | – | documented |  |
| `pin.set` | user-service, agent-orchestrator, notification-service | { userId: Uuid } | – | documented |  |
| `pin.reset` | user-service, agent-orchestrator, notification-service | { userId: Uuid, spendHoldUntil?: IsoUtc } | – | documented |  |
| `pin.verified` | order-booking-service | { userId: Uuid, linkId: Uuid, approvalId: ApprovalId, refType: RefType, refId: Uuid, amountCents: PositiveCents, summaryHash: SummaryHash } | approvalId | documented |  |
| `pin.failed` | agent-orchestrator, notification-service, admin-service | { userId: Uuid, attemptsLeft: int } | – | documented |  |
| `pin.locked` | agent-orchestrator, notification-service, admin-service | { userId: Uuid, attemptsLeft: 0 } | – | documented |  |
| `auth.reverify_required` | user-service, agent-orchestrator | { userId: Uuid, reason: ReverifyReason } | – | documented |  |
| `security.block_set` | user-service, agent-orchestrator, admin-service, notification-service | { subjectType: BlockSubjectType, subjectId: Uuid \| E164, kind: BlockKind, until?: IsoUtc, cause?: "not_me" \| "factor_cancel" \| "factor_undo" } | – | documented |  |
| `security.factor_added` | notification-service | { userId: Uuid, factor: "passkey" \| "email" } | – | designed |  |
| `security.factor_changed` | notification-service | { userId: Uuid, factor: "passkey" \| "email", change: "added" \| "removed", addressHash?: EmailAddressHash, addressKeyVersion?: EmailKeyVersion } | addressHash | designed |  |
| `security.block_lifted` | user-service, agent-orchestrator, admin-service, notification-service | { subjectType: BlockSubjectType, subjectId: Uuid \| E164, kind: BlockKind, liftedBy?: AuthUserId } | – | documented |  |
| `message.send` | messaging-gateway | { toE164?: E164, toBsuid?: Bsuid, channel?: Channel, text: string, buttons?: ({ id: string, label: string })[], linkButton?: { label: string, url: HttpsUrl }, list?: { buttonLabel: string, rows: ({ id: string, title: string, description?: string })[] }, locationRequest?: true, templateKey?: string, templateVars?: Record<string, string \| SignedCents>, locale?: Locale, mediaRefs?: string[], priority: MessagePriority } | text, templateVars, buttons, linkButton | mixed | auth-security-service produces it for one-time codes. `locale` and the priority values are designed [CONFIRM]. Open question: admin-service also sends staff takeover replies as message.send (services/agent-orchestrator/CLAUDE.md), but the producer table does not list it; add it once confirmed. |

## catalogue-quotes-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `searchProducts` | read | internal | agent-orchestrator, mcp-connector-service | { query: string, userPoint: Point, fulfilment: Fulfilment, limit: int } | { items: ({ productId: Uuid, vendorId: Uuid, locationId: Uuid, vendorName: string, name: string, sizeLabel?: string, priceCents: Cents, inStock: boolean, distanceM: int, etaMinutes?: int, deliveryFeeCents?: Cents, rating?: { avg: number, count: int }, score: number })[] } | – | mixed |  |
| `searchServices` | read | internal | agent-orchestrator, mcp-connector-service | { need: string, category?: CategorySlug, userPoint: Point, at: IsoUtc, emergency: boolean } | { items: ({ serviceId: Uuid, vendorId: Uuid, vendorName: string, name: string, category: CategorySlug, pricingType: ServicePricingType, priceCents?: Cents, hourlyRateCents?: Cents, calloutFeeCents: Cents, arrivalAt?: IsoUtc, distanceM: int, rating?: { avg: number, count: int }, score: number })[] } | – | mixed |  |
| `getProducts` | read | internal | order-booking-service | { ids: Uuid[] } | { items: ({ productId: Uuid, vendorId: Uuid, locationId: Uuid, name: string, priceCents: Cents, taxCategory: string, inStock: boolean, stockQty?: int, active: boolean })[] } | – | mixed |  |
| `getService` | read | internal | order-booking-service | { serviceId: Uuid } | { serviceId: Uuid, vendorId: Uuid, name: string, calloutFeeCents: Cents, emergencyCalloutFeeCents: Cents \| null, vendorApproved: boolean } | – | designed | D-138 (added after v1). On the `OrderBookingApi` entrypoint. NOT_FOUND for an unknown service or an inactive listing. A vendor not approved is answered with `vendorApproved: false`: order-booking must refuse the booking (D-040). `name` is vendor-written, untrusted data. |
| `upsertProduct` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager; never from the browser: actor; standard rate limit) | – | { actor: VendorActor, productId?: Uuid, locationId: Uuid, name: string, description?: string, category: CategorySlug, brand?: string, sizeLabel?: string, unit?: string, priceCents: PositiveCents, salePriceCents?: PositiveCents, saleStartsAt?: IsoUtc, saleEndsAt?: IsoUtc, taxCategory: string, inStock: boolean, stockQty?: int, imageKeys?: string[], active?: boolean, idempotencyKey: IdempotencyKey } | { productId: Uuid, created: boolean } | – | designed | The service checks that the sale price is below the price and that the location belongs to the vendor. [CONFIRM] how product images are uploaded (no catalogue upload method exists). |
| `bulkUpload` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager; never from the browser: actor; standard rate limit) | – | { actor: VendorActor, locationId: Uuid, format: "csv" \| "xlsx", contentBase64: string, idempotencyKey: IdempotencyKey } | { applied: boolean, created: int, updated: int, errors: ({ row: int, field?: string, message: string })[] } | – | designed | Designed: the file travels inline (about 3 MB at most) and the upload is all or nothing. [CONFIRM] the size limit and the template columns. |
| `upsertService` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager; never from the browser: actor; standard rate limit) | – | { actor: VendorActor, serviceId?: Uuid, category: CategorySlug, name: string, description?: string, pricingType: ServicePricingType, priceCents?: PositiveCents, hourlyRateCents?: PositiveCents, minHours?: number, calloutFeeCents: Cents, emergencyCalloutFeeCents?: Cents, afterHoursMultiplierBps?: int, active?: boolean, idempotencyKey: IdempotencyKey } | { serviceId: Uuid, created: boolean } | – | designed | NOT_ELIGIBLE: the vendor has no valid licence for this category (§1). |
| `listVendorProducts` | read | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | – | { actor: VendorActor, status?: ("active" \| "inactive" \| "out_of_stock")[], locationId?: Uuid, period?: Period, page?: { cursor?: string, limit?: int } } | { items: ({ productId: Uuid, locationId: Uuid, name: string, category: CategorySlug, priceCents: PositiveCents, salePriceCents?: PositiveCents, inStock: boolean, stockQty?: int, active: boolean, updatedAt: IsoUtc })[], nextCursor?: string } | – | designed | AUTH.md §7 lets vendor staff change stock only; there is no stock-only method yet. |
| `listVendorServices` | read | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | – | { actor: VendorActor, status?: ("active" \| "inactive")[], period?: Period, page?: { cursor?: string, limit?: int } } | { items: ({ serviceId: Uuid, category: CategorySlug, name: string, pricingType: ServicePricingType, priceCents?: PositiveCents, hourlyRateCents?: PositiveCents, calloutFeeCents: Cents, active: boolean, updatedAt: IsoUtc })[], nextCursor?: string } | – | designed |  |
| `createQuoteRequest` | write | internal | agent-orchestrator | { userId: Uuid, vendorId: Uuid, serviceId?: Uuid, description: string, photoKeys: string[], idempotencyKey: IdempotencyKey } | { quoteId: Uuid, status: "requested" } | – | designed | One request per vendor (quote_requests.vendor_id). |
| `submitQuote` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager; never from the browser: actor; standard rate limit) | – | { quoteId: Uuid, actor: VendorActor, amountCents: PositiveCents, validUntil: IsoUtc, note?: string, idempotencyKey: IdempotencyKey } | { quoteId: Uuid, status: QuoteStatus, vendorId: Uuid, serviceId?: Uuid, amountCents: PositiveCents, validUntil: IsoUtc } | – | designed | [CONFIRM] whether amountCents is before tax (designed: before tax, like every subtotal). |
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
| `quote` | read | internal | order-booking-service, agent-orchestrator, catalogue-quotes-service, mcp-connector-service | { pickup: Address, dropoff: Address, orderValueCents: Cents, readyAt: IsoUtc } | { best: DeliveryQuote, alternatives: DeliveryQuote[] } | – | mixed | [CONFIRM] how long an Uber Direct quote is valid (about 15 min). Marked `read` although it stores the quote: a repeat is a fresh quote, never a double booking. mcp-connector-service is a caller because its get_delivery_quote tool uses the same RPC clients (services/mcp-connector-service/CLAUDE.md). The courier's delivery notes travel in `Address.notes`; the recipient's first name and phone travel with `book`'s `courier` (D-128 item 1). |
| `book` | write | internal | order-booking-service | { orderId: Uuid, quoteId: Uuid, idempotencyKey: IdempotencyKey, courier?: CourierDetails } | { deliveryId: Uuid, provider: DeliveryProvider, feeCents: Cents, status: DeliveryStatus, etaAt?: IsoUtc, trackingUrl?: HttpsUrl } | in: courier | mixed | `CONFLICT` when the order already has a delivery (order_id is unique). An expired quote is refused with QUOTE_EXPIRED; order-booking re-quotes (§19). Without `courier` (the store's name and public phone, the customer's first name and phone, the items) nothing is booked: UNAVAILABLE. A retry with the same key is matched on the order and the quote only, so `courier` read again (other order, an edited name) still gets the kept answer. `trackingUrl` goes to the agent's code for templates, never to the model (D-128 item 3). |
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
| `listClients` | read | **web-facing** (SecurePagesApi; link: clients; never from the browser: userId; strict rate limit; Turnstile) | agent-orchestrator | { userId: Uuid } | { clients: LinkedClient[] } | – | designed |  |
| `unlinkClient` | write | **web-facing** (SecurePagesApi; link: clients; never from the browser: userId; strict rate limit; Turnstile) | agent-orchestrator | { userId: Uuid, clientId: Uuid, idempotencyKey: IdempotencyKey } | Ack | – | designed |  |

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
| `relayModel` | write | internal | agent-orchestrator | { phoneE164: E164, verified: boolean, model: RelayModel, messages: RelayMessage[], tools?: RelayTool[], toolChoice?: "none" \| "auto" \| "required", maxTokens?: int, idempotencyKey: IdempotencyKey } | { status: "ok", model: RelayModel, message: { content: string \| null, tool_calls?: RelayToolCall[] }, usage: { promptTokens: int, completionTokens: int } } \| { status: "refused", reason: RelayRefusal } | in: phoneE164, in: messages, out: message | designed | D-116, D-117. Models and region USA (`mode: strict`) are fixed in messaging-gateway's code. `max_tokens` sent to Telnyx is the number's remaining daily allowance less the prompt estimate (or `maxTokens` if lower), never above the model's 64,000, recomputed for each try, so all tries stay within the number's day; the model's thinking is not limited per call. A visible reply over 800 tokens is a bad reply. Refusals: `kill_switch` (on: no model call), `number_budget` (the number's turns, or its tokens used + this call's prompt estimate reach its daily limit: verified 40 / 200,000, unverified 10 / 40,000, D-109, D-145, D-148), `global_ceiling` (the day's spend so far, reported and estimated, has reached 70% of the day's share of the month's budget, for an unverified number, or 100%, for anyone), `model_failed` (the primary, one retry, then the fallback, D-078 rule 8; a 4xx other than 429 is not retried; a visible reply over 800 tokens). Once the spend Telnyx reported reaches 100% of the day's share the kill switch flips and stays on. More than 5 tool calls in a reply are cut to the first 5. agent-orchestrator answers a refusal with its fixed reply. |
| `sendOneTimeCode` | write | internal | auth-security-service | { phoneE164: E164, code: OtpCode, purpose: OtpPurpose, locale: Locale, idempotencyKey: IdempotencyKey } | { status: "sent" } \| { status: "refused", reason: OtpSendRefusal } | in: phoneE164, in: code | designed | D-142 item 1. One fixed text in English or French with the code as its only variable (no free text), sent on messaging-gateway's own Telnyx path (RCS with SMS fallback; SMS until the RCS agent is approved). The key is scoped to the number and must be unique per code (auth-security's challenge id): a repeat of a sent key answers `sent` and sends nothing, even with another code; a repeat after `provider_unavailable` may send. The stored copy masks the code. `sent` means Telnyx took it, not that it was delivered. UNAVAILABLE when its config or database fails before the send. |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `message.received` | agent-orchestrator, analytics-service | { fromE164?: E164, fromBsuid?: Bsuid, channel: Channel, type: InboundMessageType, textRedacted: string, redactions: RedactionKind[], buttonId?: string, listRowId?: string, location?: { point: Point, label?: string }, mediaRefs: string[], providerMessageId: string } | buttonId | mixed | Fields as documented; bounds, the message types and the location shape are designed. There is deliberately no raw-text field. |
| `message.delivered` | agent-orchestrator, notification-service | { messageId: Uuid, channel: DeliveredChannel } | – | mixed |  |
| `message.failed` | agent-orchestrator, notification-service | { messageId: Uuid, error: string } | – | mixed | `messageId` is the id of the message.send event. `error` is a code only, never a provider message. |
| `messaging.opted_out` | user-service, notification-service, agent-orchestrator, order-booking-service | { phoneE164: E164, keyword: string } | – | documented | Open question: an opt-out from a WhatsApp BSUID with no phone number has no field here. |
| `messaging.opted_in` | user-service, notification-service | { phoneE164: E164, keyword: string } | – | documented |  |
| `security.secret_exposed` | auth-security-service, agent-orchestrator | { phoneE164?: E164, bsuid?: Bsuid, kind: SecretKind } | – | documented | Never the digits. Open question: §23 masks Meta Muse tool arguments "as in §15", which would make mcp-connector-service a producer too; the table lists only messaging-gateway. |

## notification-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `sendSecurityCode` | write | internal | auth-security-service | { userId: Uuid, addressHash: EmailAddressHash, addressKeyVersion: EmailKeyVersion, purpose: EmailCodePurpose, code: OtpCode, expiresAt: IsoUtc, locale: Locale, idempotencyKey: IdempotencyKey } | { sent: true } | in: code, in: addressHash | designed | notification-service hashes the stored address with the key of `addressKeyVersion` (an unknown version is FORBIDDEN). FORBIDDEN when the stored address's hash is not `addressHash`; NOT_FOUND when the person has no address. A retry with the same key sends nothing new and answers the same. Built at notification-service's own step (D-094 Status); auth-security calls it through a binding its tests fake. |
| `sendEmailConfirm` | write | internal | auth-security-service | { userId: Uuid, pendingId: Uuid, addressHash: EmailAddressHash, addressKeyVersion: EmailKeyVersion, confirmUrl: HttpsUrl, expiresAt: IsoUtc, locale: Locale, idempotencyKey: IdempotencyKey } | { sent: true } | in: confirmUrl, in: addressHash | designed | FORBIDDEN when the pending address's hash (with the key of `addressKeyVersion`; an unknown version is FORBIDDEN) is not `addressHash`; NOT_FOUND when no such pending address exists. A retry with the same key sends nothing new and answers the same. Built at notification-service's own step; auth-security calls it through a binding its tests fake. |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `message.send` | messaging-gateway | { toE164?: E164, toBsuid?: Bsuid, channel?: Channel, text: string, buttons?: ({ id: string, label: string })[], linkButton?: { label: string, url: HttpsUrl }, list?: { buttonLabel: string, rows: ({ id: string, title: string, description?: string })[] }, locationRequest?: true, templateKey?: string, templateVars?: Record<string, string \| SignedCents>, locale?: Locale, mediaRefs?: string[], priority: MessagePriority } | text, templateVars, buttons, linkButton | mixed | auth-security-service produces it for one-time codes. `locale` and the priority values are designed [CONFIRM]. Open question: admin-service also sends staff takeover replies as message.send (services/agent-orchestrator/CLAUDE.md), but the producer table does not list it; add it once confirmed. |

## order-booking-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `createDraft` | write | internal | agent-orchestrator, mcp-connector-service | { userId: Uuid, vendorId: Uuid, locationId?: Uuid, items: ItemRequest[], fulfilment: Fulfilment, addressId?: Uuid, deliveryQuoteId?: Uuid, idempotencyKey: IdempotencyKey } | OrderDraft | – | mixed | D-136 (added after v1): a delivery draft is refused before its summary when the courier could not reach one end. The store has no public phone: NOT_SERVED, and Dovo offers pickup. The customer has no phone at user-service (WhatsApp only): PHONE_REQUIRED (added after v1), and Dovo asks for a phone or offers pickup. Pickup drafts never need either. Nothing is written. |
| `updateDraft` | write | internal | agent-orchestrator, mcp-connector-service | { draftId: Uuid, items?: ItemRequest[], addressId?: Uuid, deliveryQuoteId?: Uuid, idempotencyKey: IdempotencyKey } | OrderDraft | – | designed | D-136 (added after v1): a delivery draft is refused before its summary when the courier could not reach one end. The store has no public phone: NOT_SERVED, and Dovo offers pickup. The customer has no phone at user-service (WhatsApp only): PHONE_REQUIRED (added after v1), and Dovo asks for a phone or offers pickup. Pickup drafts never need either. Nothing is written. |
| `requestConfirmation` | write | internal | agent-orchestrator, mcp-connector-service | { draftId: Uuid, summaryHash: SummaryHash, idempotencyKey: IdempotencyKey } | { status: "AWAITING_PAYMENT", paymentPlan: PaymentPlan, pinLinkUrl?: HttpsUrl, payLinkUrl?: HttpsUrl, expiresAt: IsoUtc } | out: pinLinkUrl, out: payLinkUrl | documented | FIRST_NAME_REQUIRED (D-129): a delivery order whose customer has no first name at user-service (an older account, or a name erased); Dovo asks for it, saves it to the profile and asks again with the same summary. Pickup orders never need it. The name is never invented. On the agent's door (AgentApi, D-131 item 2) SUMMARY_CHANGED also means the current summary was not marked shown (`markSummaryShown`) in its 30 minutes: the agent's code sends the summary again and marks it. Meta Muse's door does not require the mark. |
| `markSummaryShown` | write | internal | agent-orchestrator | { draftId: Uuid, summaryHash: SummaryHash, idempotencyKey: IdempotencyKey } | { draftId: Uuid, summaryHash: SummaryHash, summaryExpiresAt: IsoUtc } | – | designed | D-128 item 2 (added after v1). SUMMARY_CHANGED when the hash is not the draft's current summary or that summary has expired (an expired summary is never brought back: the agent asks for a new one); INVALID_TRANSITION once the draft is past its summary. The draft's own answer still starts the window, so a caller that never marks (Meta Muse) keeps working. |
| `createBookingDraft` | write | internal | agent-orchestrator, mcp-connector-service | { userId: Uuid, vendorId: Uuid, serviceId: Uuid, quoteId?: Uuid, slotStart: IsoUtc, slotEnd: IsoUtc, emergency: boolean, addressId: Uuid, notes?: string, photoKeys?: string[], idempotencyKey: IdempotencyKey } | BookingDraft | – | designed |  |
| `requestBookingConfirmation` | write | internal | agent-orchestrator, mcp-connector-service | { draftId: Uuid, summaryHash: SummaryHash, idempotencyKey: IdempotencyKey } | { status: "AWAITING_PAYMENT", paymentPlan: PaymentPlan, pinLinkUrl?: HttpsUrl, payLinkUrl?: HttpsUrl, expiresAt: IsoUtc } | out: pinLinkUrl, out: payLinkUrl | documented |  |
| `getStatus` | read | **web-facing** (SecurePagesApi; link: track, pin_approve, pay_link; never from the browser: refId, ref, userId; standard rate limit; Turnstile) | agent-orchestrator, mcp-connector-service, admin-service | { refId?: Uuid, ref?: OrderRef, userId?: Uuid } | { refType: RefType, refId: Uuid, ref: OrderRef, status: OrderStatus \| BookingStatus, vendorName: string, fulfilment?: Fulfilment, lines?: OrderLine[], totals?: Totals, etaAt?: IsoUtc, courierTrackingUrl?: HttpsUrl, timeline: ({ status: OrderStatus \| BookingStatus, at: IsoUtc })[] } | – | mixed | `getStatus(refId)` is documented. The lookup by typed ref plus `userId` is designed: the agent's tools name orders by ref, and "own orders only" needs the owner checked by the service. |
| `cancel` | write | internal | agent-orchestrator, mcp-connector-service, admin-service | { refId: Uuid, by: CancelledBy, reason: string, confirm: boolean, idempotencyKey: IdempotencyKey } | { cancelled: boolean, refundCents: Cents, keptCents: Cents } | – | mixed |  |
| `switchFulfilment` | write | internal | agent-orchestrator, mcp-connector-service | { draftId: Uuid, fulfilment: Fulfilment, addressId?: Uuid, deliveryQuoteId?: Uuid, idempotencyKey: IdempotencyKey } | OrderDraft | – | designed | D-136 (added after v1): a delivery draft is refused before its summary when the courier could not reach one end. The store has no public phone: NOT_SERVED, and Dovo offers pickup. The customer has no phone at user-service (WhatsApp only): PHONE_REQUIRED (added after v1), and Dovo asks for a phone or offers pickup. Pickup drafts never need either. Nothing is written. |
| `accept` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref?: OrderRef, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `decline` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref?: OrderRef, reason: DeclineReason, reasonText?: string, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `proposeSubstitution` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref: OrderRef, productId: Uuid, substituteProductId: Uuid \| null, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `markReady` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref: OrderRef, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `verifyPickupCode` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref: OrderRef, pickupCode: PickupCode, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | in: pickupCode | designed |  |
| `updateBookingStatus` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref: OrderRef, status: "ON_THE_WAY" \| "STARTED" \| "DONE" \| "VENDOR_CANCELLED" \| "NO_SHOW", actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `submitFinalQuote` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff; never from the browser: actor; standard rate limit) | agent-orchestrator | { ref: OrderRef, finalAmountCents: PositiveCents, notes?: string, actor: VendorActor, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus \| BookingStatus } | – | designed |  |
| `chooseOverCapOption` | write | internal | agent-orchestrator, mcp-connector-service | { orderId: Uuid, userId: Uuid, choice: OverCapChoice, idempotencyKey: IdempotencyKey } | { ref: OrderRef, status: OrderStatus, refundCents: Cents } | – | designed | Needs a READY → READY_FOR_PICKUP transition, which docs/ALGORITHMS.md §5 does not have yet. |
| `requestExtraConfirmation` | write | internal | agent-orchestrator, mcp-connector-service | { orderId: Uuid, userId: Uuid, summaryHash: SummaryHash, idempotencyKey: IdempotencyKey } | { status: "AWAITING_PAYMENT", paymentPlan: PaymentPlan, pinLinkUrl?: HttpsUrl, payLinkUrl?: HttpsUrl, expiresAt: IsoUtc } | out: pinLinkUrl, out: payLinkUrl | designed |  |
| `listVendorOrders` | read | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff, also when paused or closed (read only); never from the browser: actor; standard rate limit) | – | { actor: VendorActor, status?: OrderStatus[], period?: Period, locationId?: Uuid, page?: { cursor?: string, limit?: int } } | { items: VendorOrderRow[], nextCursor?: string } | – | designed |  |
| `listVendorBookings` | read | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff, also when paused or closed (read only); never from the browser: actor; standard rate limit) | – | { actor: VendorActor, status?: BookingStatus[], period?: Period, page?: { cursor?: string, limit?: int } } | { items: VendorBookingRow[], nextCursor?: string } | – | designed |  |
| `getTrackLink` | write | internal | agent-orchestrator | { refId: Uuid, userId: Uuid, idempotencyKey: IdempotencyKey } | { url: HttpsUrl, expiresAt: IsoUtc } | out: url | designed | D-153. NOT_FOUND: not this user's order, or not a delivery. On any failure the agent sends no link rather than the raw courier URL. |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `order.draft_created` | analytics-service | { orderId: Uuid, ref: OrderRef, userId: Uuid, vendorId: Uuid, fulfilment: Fulfilment, totals: Totals } | – | mixed |  |
| `order.awaiting_payment` | agent-orchestrator | { orderId: Uuid, ref: OrderRef, method: "wallet" \| "link" \| "split", linkUrl?: HttpsUrl } | linkUrl | mixed |  |
| `order.confirmed` | notification-service, agent-orchestrator, analytics-service, reviews-disputes-service | { orderId: Uuid, ref: OrderRef, userId: Uuid, vendorId: Uuid, locationId: Uuid, fulfilment: Fulfilment, totals: Totals, acceptDeadline: IsoUtc } | – | mixed |  |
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
| `delivery.over_cap` | agent-orchestrator | { orderId: Uuid, ref: OrderRef, userId: Uuid, feeShownCents: Cents, quoteCents: PositiveCents, extraCents: PositiveCents, extraSummaryHash: SummaryHash, replyBy: IsoUtc } | – | designed |  |
| `delivery.absorbed_over_cap` | notification-service, admin-service, analytics-service | { orderId: Uuid, ref: OrderRef, absorbedCents: PositiveCents, capCents: Cents, cause: "no_reply" \| "payment_not_completed" \| "below_ask_minimum" } | – | designed |  |
| `delivery.over_cap_cancelled` | notification-service, admin-service, analytics-service | { orderId: Uuid, ref: OrderRef, riseCents: PositiveCents, refundCents: Cents, cause: "no_reply" \| "payment_not_completed" } | – | designed | Derived: an extra the customer agreed to but did not pay in time is treated like no reply. |

## reviews-disputes-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `createReview` | write | internal | agent-orchestrator | { userId: Uuid, refType: RefType, refId: Uuid, rating: int, text?: string, lang?: Locale, idempotencyKey: IdempotencyKey } | { reviewId: Uuid, status: CustomerReviewStatus } | – | designed | NOT_ELIGIBLE: the order or job is not COMPLETED. CONFLICT: it already has a review (one per ref). |
| `replyToReview` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager; never from the browser: actor; standard rate limit) | – | { reviewId: Uuid, actor: VendorActor, text: string, idempotencyKey: IdempotencyKey } | { reviewId: Uuid, repliedAt: IsoUtc } | – | designed | One reply per review: a second is CONFLICT. The reply goes through the same moderation filter. [CONFIRM] whether staff may reply too (designed: owner and manager). |
| `listVendorReviews` | read | **web-facing** (VendorPortalApi; vendor session: owner, manager; never from the browser: actor; standard rate limit) | – | { actor: VendorActor, status?: CustomerReviewStatus[], period?: Period, page?: { cursor?: string, limit?: int } } | { items: ({ reviewId: Uuid, refType: RefType, ref: OrderRef, rating: int, text?: string, status: CustomerReviewStatus, createdAt: IsoUtc, reply?: { text: string, repliedAt: IsoUtc } })[], nextCursor?: string } | – | designed |  |
| `hideReview` | write | internal | admin-service | { reviewId: Uuid, reason: string, actor: StaffActor, idempotencyKey: IdempotencyKey } | { reviewId: Uuid, status: "hidden" } | – | designed |  |
| `openDispute` | write | internal | agent-orchestrator | { userId: Uuid, refType: RefType, refId: Uuid, reason: DisputeReason, description: string, evidenceKeys: string[], idempotencyKey: IdempotencyKey } | { disputeId: Uuid, status: DisputeStatus, slaDueAt: IsoUtc } | – | designed | NOT_ELIGIBLE: outside the window (24 h products, 7 days trades). [CONFIRM] whether a photo is required for missing/wrong/damaged/spoiled items (§12 says 'with photo'). |
| `addDisputeMessage` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager; never from the browser: author; standard rate limit) | agent-orchestrator, admin-service | { disputeId: Uuid, author: DisputeAuthor, text: string, evidenceKeys?: string[], idempotencyKey: IdempotencyKey } | { disputeId: Uuid, status: DisputeStatus, at: IsoUtc } | – | designed | Web-facing for the vendor portal Disputes page (48 h vendor response window). INVALID_TRANSITION on a resolved or rejected dispute. |
| `resolveDispute` | write | internal | admin-service | { disputeId: Uuid, outcome: DisputeOutcome, refundCents: Cents, liable: DisputeLiableParty, note: string, actor: StaffActor, approvalIds?: ApprovalId[], idempotencyKey: IdempotencyKey } | { disputeId: Uuid, status: "resolved" \| "rejected", outcome: DisputeOutcome, refundCents: Cents } | in: approvalIds | mixed | This service only records and forwards the approval ids; the wallet redeems them with auth-security when order-booking asks for the refund. The amount is bounded by what was paid there, not here. Outcome `none` gives status `rejected`. |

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
| `getCourierContact` | read | internal | order-booking-service | { userId: Uuid } | { firstName?: string, phoneE164: E164 } | – | designed | D-131 item 1 (added after v1). On the `OrderBookingApi` entrypoint only order-booking binds (USER_ORDER_BOOKING_ENTRYPOINT). `firstName` is absent when the profile has none or a blank one (D-129: order-booking asks for it, never invents it). NOT_FOUND for an unknown or closed user, or one with no phone yet (a WhatsApp user known only by BSUID; settled by D-133). A pending, suspended or Frozen user is answered: blocking orders is not this method's job. |
| `getDeliveryAddress` | read | internal | order-booking-service | { userId: Uuid, addressId: Uuid } | { line1: string, line2?: string, city: string, province: Province, postalCode: PostalCode, country: "CA", point: Point, notes?: string } | – | designed | D-133 (added after v1). On the `OrderBookingApi` entrypoint only order-booking binds (USER_ORDER_BOOKING_ENTRYPOINT): order-booking reads only the address chosen for the order, never the list. NOT_FOUND for an unknown or closed user, or an address that is not that user's or no longer exists. |
| `createPending` | write | internal | agent-orchestrator | { phoneE164?: E164, bsuid?: Bsuid, language?: Locale, idempotencyKey: IdempotencyKey } | { user: UserProfile, created: boolean } | – | designed |  |
| `updateProfile` | write | internal | agent-orchestrator | { userId: Uuid, firstName?: string, language?: Locale, fulfilmentDefault?: Fulfilment, idempotencyKey: IdempotencyKey } | UserProfile | – | designed | quiet_hours is left out until a flow needs it. |
| `addAddress` | write | internal | agent-orchestrator | { userId: Uuid, address: Address, label?: string, makeDefault?: boolean, idempotencyKey: IdempotencyKey } | SavedAddress | – | mixed | Geocodes and checks the served area (documented). [CONFIRM] geocoding provider. Open question: the agent confirms the address with the user; is that before this call (a separate geocode step) or after (this returns the geocoded address to confirm)? Designed as after. NOT_SERVED also puts the user on the waitlist. |
| `listAddresses` | read | internal | agent-orchestrator, mcp-connector-service | { userId: Uuid, page?: { cursor?: string, limit?: int } } | { items: SavedAddress[], nextCursor?: string } | – | designed |  |
| `setDefaultAddress` | write | internal | agent-orchestrator | { userId: Uuid, addressId: Uuid, idempotencyKey: IdempotencyKey } | Ack | – | designed |  |
| `recordConsent` | write | **web-facing** (SecurePagesApi; link: setup; never from the browser: userId, method; strict rate limit; Turnstile) | agent-orchestrator | { userId: Uuid, kind: ConsentKind, granted: boolean, version: string, method: ConsentMethod, source?: string, idempotencyKey: IdempotencyKey } | { consentId: Uuid, at: IsoUtc } | – | designed | Web-facing for the setup page (secure-pages: terms, privacy, marketing choice). Confirm that the page records consent here rather than through auth-security. |
| `getOnboarding` | read | internal | agent-orchestrator | { userId: Uuid } | { userId: Uuid, step: OnboardingStep, data: { language?: Locale, firstName?: string, addressId?: Uuid }, reminderSentAt?: IsoUtc, updatedAt: IsoUtc } | – | designed |  |
| `setOnboardingStep` | write | internal | agent-orchestrator | { userId: Uuid, step: OnboardingStep, data?: { language?: Locale, firstName?: string, addressId?: Uuid }, idempotencyKey: IdempotencyKey } | { step: OnboardingStep, updatedAt: IsoUtc } | – | designed | VERIFIED is reached only from events (auth.phone_verified + consents + pin.set); a call that asks for VERIFIED is INVALID_TRANSITION. |
| `exportData` | write | **web-facing** (SecurePagesApi; link: privacy, confirmed by OTP; never from the browser: userId; strict rate limit; Turnstile) | admin-service | { userId: Uuid, kind: "access" \| "portability", idempotencyKey: IdempotencyKey } | { requestId: Uuid, kind: PrivacyRequestKind, status: PrivacyRequestStatus, dueAt: IsoUtc } | – | designed | Open question: how the export reaches the user (a `privacy` link to download it, or email) is not documented. `correct` requests have no method of their own: profile and address changes, or staff [CONFIRM]. |
| `closeAccount` | write | **web-facing** (SecurePagesApi; link: privacy, confirmed by OTP; never from the browser: userId; strict rate limit; Turnstile) | admin-service | { userId: Uuid, mode: UserCloseMode, approvalIds?: ApprovalId[], idempotencyKey: IdempotencyKey } | { closedAt: IsoUtc, refundedCents: Cents, remainderCents: Cents, erasureDueAt: IsoUtc } | in: approvalIds | mixed | user-service then calls wallet.closeWallet for the same user, passing on the staff approvals for a staff closing (the owner's own closing needs the privacy-page OTP step-up, else OTP_REQUIRED). [CONFIRM] who chooses `mode` (a deletion request or a closed account) and what each mode means per service. |
| `saveEmailAddress` | write | internal | auth-security-service | { userId: Uuid, pendingId: Uuid, email: EmailAddress, idempotencyKey: IdempotencyKey } | { saved: true } | in: email | designed | On the `AuthSecurityProfileApi` entrypoint only auth-security binds (USER_SECURITY_ENTRYPOINT). A retry with the same key saves nothing new and answers the same. Built at user-service's own step (D-095, D-096 Status); auth-security calls it through a binding its tests fake. |
| `confirmEmailAddress` | write | internal | auth-security-service | { userId: Uuid, pendingId: Uuid, idempotencyKey: IdempotencyKey } | { confirmed: true } | – | designed | On `AuthSecurityProfileApi` (USER_SECURITY_ENTRYPOINT). A retry with the same key answers the same. Built at user-service's own step. |
| `removeEmailAddress` | write | internal | auth-security-service | { userId: Uuid, emailId?: Uuid, idempotencyKey: IdempotencyKey } | { removed: true } | – | designed | On `AuthSecurityProfileApi` (USER_SECURITY_ENTRYPOINT). A retry with the same key answers the same. Built at user-service's own step (D-099 item 5). |
| `getSecurityEmail` | read | internal | notification-service | { userId: Uuid, which: SecurityEmailWhich, pendingId?: Uuid, removed?: true } | { email: EmailAddress } | out: email | designed | On the `NotificationEmailApi` entrypoint only notification-service binds (USER_NOTIFICATION_ENTRYPOINT). Built at user-service's own step. |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `user.registered` | agent-orchestrator, analytics-service, notification-service | { userId: Uuid, language?: Locale } | – | mixed |  |
| `user.updated` | agent-orchestrator, analytics-service, notification-service | { userId: Uuid, changedFields: UserProfileField[] } | – | mixed | changedFields names fields only, never their values. |
| `user.verified` | agent-orchestrator, analytics-service, notification-service | { userId: Uuid, verifiedAt: IsoUtc } | – | mixed |  |
| `user.whatsapp_linked` | notification-service | { userId: Uuid, linkedAt: IsoUtc } | – | designed |  |
| `user.closed` | agent-orchestrator, analytics-service, notification-service, messaging-gateway, auth-security-service, order-booking-service, wallet-payments-service, delivery-service, reviews-disputes-service, mcp-connector-service | { userId: Uuid, mode: UserCloseMode, closedAt: IsoUtc, erasureDueAt: IsoUtc } | – | mixed | Consumers widened from the events table to every service in the §22 erasure table. |
| `consent.changed` | notification-service, analytics-service | { userId: Uuid, kind: ConsentKind, granted: boolean, version: string } | – | documented |  |

## vendor-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `apply` | write | **web-facing** (VendorPortalApi; applicant (AAL2, email verified, no vendor yet); never from the browser: authUserId; signup rate limit; Turnstile) | – | { authUserId: AuthUserId, kind: VendorKind, legalName: string, displayName: string, businessNumber?: string, gstHstNumber?: string, categories: CategorySlug[], location: { address: Address, timezone: string }, idempotencyKey: IdempotencyKey } | { vendorId: Uuid, ownerStaffId: Uuid, status: "applied" } | – | designed | One open application per account (APPLICATION_OPEN, with the existing vendorId in the details). The owner's phone is verified by OTP during onboarding (startStaffPhoneVerification) and approval waits for it. |
| `getApplication` | read | **web-facing** (VendorPortalApi; applicant (AAL2, email verified, no vendor yet); never from the browser: authUserId; standard rate limit) | – | { authUserId: AuthUserId } | { vendorId: Uuid, status: VendorStatus, submittedAt: IsoUtc, documents: ({ kind: VendorDocumentKind, status: VendorDocumentStatus })[], ownerPhoneVerified: boolean, payoutAccountReady: boolean } | – | designed |  |
| `getApplicationUploadUrl` | write | **web-facing** (VendorPortalApi; applicant (AAL2, email verified, no vendor yet); never from the browser: authUserId; strict rate limit) | – | { authUserId: AuthUserId, kind: VendorDocumentKind, contentType: "application/pdf" \| "image/jpeg" \| "image/png" \| "image/webp", sizeBytes: int, expiresAt?: IsoDate, idempotencyKey: IdempotencyKey } | { documentId: Uuid, uploadUrl: HttpsUrl, expiresAt: IsoUtc } | – | designed |  |
| `getVendor` | read | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff, also before approval; never from the browser: vendorId; standard rate limit) | catalogue-quotes-service, order-booking-service, admin-service | { vendorId: Uuid } | VendorProfile | – | designed |  |
| `updateProfile` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager, also before approval; never from the browser: actor; standard rate limit) | – | { actor: VendorActor, displayName?: string, publicPhoneE164?: E164 \| null, location?: { locationId: Uuid, pickupEnabled?: boolean, deliveryEnabled?: boolean, selfDeliveryEnabled?: boolean, deliveryRadiusM?: int, pickupHoldMinutes?: int, hours?: ({ weekday: int, opens: string, closes: string })[], closures?: ({ startsAt: IsoUtc, endsAt: IsoUtc, reason?: string })[], serviceArea?: Point[][] }, idempotencyKey: IdempotencyKey } | VendorProfile | – | designed | Legal name, business and tax numbers are set in apply and change only through staff review. A display name that reads as a link is VALIDATION_FAILED (D-128 item 3). A public phone that is another staff member's verified number is PHONE_IN_USE (D-074); the owner's own is allowed (D-132). |
| `getUploadUrl` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager, also before approval; never from the browser: actor; standard rate limit) | – | { actor: VendorActor, kind: VendorDocumentKind, contentType: "application/pdf" \| "image/jpeg" \| "image/png" \| "image/webp", sizeBytes: int, expiresAt?: IsoDate, idempotencyKey: IdempotencyKey } | { documentId: Uuid, uploadUrl: HttpsUrl, expiresAt: IsoUtc } | – | designed | Documents only. [CONFIRM] max size (10 MB designed) and how product images are uploaded: catalogue `image_keys` have no upload method in the contracts. |
| `reviewDocument` | write | internal | admin-service | { documentId: Uuid, decision: "approved" \| "rejected", reason?: string, actor: StaffActor, idempotencyKey: IdempotencyKey } | { documentId: Uuid, status: VendorDocumentStatus } | – | designed |  |
| `setStatus` | write | internal | admin-service | { vendorId: Uuid, status: "under_review" \| "approved" \| "paused" \| "rejected" \| "closed", reason: string, actor: StaffActor, idempotencyKey: IdempotencyKey } | { vendorId: Uuid, status: VendorStatus } | – | designed | Staff decision for the whole vendor. Approval also needs the owner's phone verified by OTP (PHONE_NOT_VERIFIED, D-023). Approving without valid required documents (trades: licence + liability insurance) is DOCUMENT_INVALID. |
| `listCandidates` | read | internal | catalogue-quotes-service | { point: Point, kind: VendorKind, category?: CategorySlug, fulfilment?: Fulfilment, at: IsoUtc } | { items: ({ vendorId: Uuid, locationId: Uuid, distanceM: int })[] } | – | mixed | Input documented; output designed from 'vendor/location ids + straight-line distance'. Trades leave `fulfilment` out (on-site). |
| `getAvailability` | read | internal | catalogue-quotes-service, order-booking-service, agent-orchestrator | { vendorId: Uuid, range: { from: IsoUtc, to: IsoUtc } } | { vendorId: Uuid, slots: ({ startsAt: IsoUtc, endsAt: IsoUtc })[] } | – | mixed |  |
| `holdSlot` | write | internal | order-booking-service | { vendorId: Uuid, startsAt: IsoUtc, endsAt: IsoUtc, bookingId: Uuid, idempotencyKey: IdempotencyKey } | { slotId: Uuid, holdExpiresAt: IsoUtc } | – | designed | The slot becomes booked on `booking.confirmed`. [CONFIRM] hold length (designed: until the confirmation window ends). |
| `releaseSlot` | write | internal | order-booking-service | { slotId: Uuid, idempotencyKey: IdempotencyKey } | { slotId: Uuid, released: true } | – | designed |  |
| `getStaffByPhone` | read | internal | agent-orchestrator | { phoneE164: E164 } | { items: ({ staffId: Uuid, vendorId: Uuid, role: VendorStaffRole, locationIds: Uuid[], phoneVerifiedAt: IsoUtc, vendorStatus: VendorStatus })[] } | – | mixed | Returns a list: [CONFIRM] whether one person may work for two vendors (§17). Today one verified number belongs to one staff member at one vendor, so the list has at most one item. |
| `getPayoutAccount` | read | internal | wallet-payments-service | { vendorId: Uuid } | { vendorId: Uuid, connectAccountId: string } | – | designed |  |
| `getPickupLocation` | read | internal | order-booking-service, agent-orchestrator | { locationId: Uuid } | { vendorId: Uuid, locationId: Uuid, displayName: string, address: Address, publicPhoneE164?: E164 } | – | designed | Added by D-128 items 1 and 2: order-booking at `order.ready` (delivery `book`'s courier details) and agent-orchestrator (the pickup address for `delivery.quote`). Never a staff member's number. A staff-paused vendor still answers (for in-flight orders): the agent starts new orders only from search results, which leave paused vendors out. |
| `getPayoutContact` | read | internal | wallet-payments-service | { vendorId: Uuid } | { email: EmailAddress } | out: email | designed | Added by D-128 item 5. NOT_FOUND: no such vendor, or its owner has no verified email. FORBIDDEN: the vendor is rejected or closed. |
| `startStaffPhoneVerification` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff, also before approval; never from the browser: actor; strict rate limit) | – | { actor: VendorActor, phoneE164: E164, idempotencyKey: IdempotencyKey } | { expiresAt: IsoUtc } | – | designed |  |
| `confirmStaffPhone` | write (single-use token) | **web-facing** (VendorPortalApi; vendor session: owner, manager, staff, also before approval; never from the browser: actor; strict rate limit) | – | { actor: VendorActor, phoneE164: E164, code: OtpCode } | { staffId: Uuid, phoneE164: E164, verifiedAt: IsoUtc } | in: code | designed | The single-use OTP makes a repeat safe. Verifying lifts a staff-phone freeze (§18) only through auth-security. |
| `getAlertRecipients` | read | internal | notification-service | { locationId: Uuid, kind: VendorAlertKind } | { items: ({ staffId: Uuid, role: VendorStaffRole, phoneE164: E164 })[] } | – | mixed | `kind` values designed from §17 'Who gets which message'. Email recipients for staff are not in vendor-service's data [CONFIRM where notification-service gets them]. |
| `pauseLocation` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager; never from the browser: actor; standard rate limit) | agent-orchestrator | { locationId: Uuid, actor: VendorActor, idempotencyKey: IdempotencyKey } | { locationId: Uuid, paused: true, at: IsoUtc } | – | mixed | Owner and manager only (§17), checked here from the actor's role whatever the door. By SMS the agent has already checked the PAUSE reply code. Pausing an already paused location returns the same answer. |
| `resumeLocation` | write | **web-facing** (VendorPortalApi; vendor session: owner, manager; never from the browser: actor; standard rate limit) | agent-orchestrator | { locationId: Uuid, actor: VendorActor, idempotencyKey: IdempotencyKey } | { locationId: Uuid, paused: false, at: IsoUtc } | – | mixed | Owner and manager only (§17). A vendor paused by staff (setStatus) cannot resume itself: VENDOR_NOT_APPROVED. |

### Events it publishes

| Event | Consumed by | Data | Never logged | From | Open question |
|---|---|---|---|---|---|
| `vendor.applied` | catalogue-quotes-service, notification-service, admin-service, analytics-service, auth-security-service | { vendorId: Uuid, kind: VendorKind, status: VendorStatus } | – | mixed |  |
| `vendor.approved` | catalogue-quotes-service, notification-service, admin-service, analytics-service | { vendorId: Uuid, kind: VendorKind, status: VendorStatus } | – | mixed |  |
| `vendor.paused` | catalogue-quotes-service, notification-service, admin-service, analytics-service | { vendorId: Uuid, kind: VendorKind, status: VendorStatus, locationId?: Uuid } | – | mixed | Who paused and through which door is on the envelope actor (`via`). |
| `vendor.resumed` | catalogue-quotes-service, notification-service, admin-service, analytics-service | { vendorId: Uuid, kind: VendorKind, status: VendorStatus, locationId?: Uuid } | – | mixed |  |
| `vendor.status_changed` | catalogue-quotes-service, notification-service, admin-service, analytics-service, auth-security-service, order-booking-service | { vendorId: Uuid, kind: VendorKind, status: VendorStatus, previous: VendorStatus } | – | designed |  |
| `vendor.updated` | catalogue-quotes-service, notification-service, admin-service, analytics-service, auth-security-service | { vendorId: Uuid, kind: VendorKind, status: VendorStatus, changedFields: VendorField[], staff?: ({ staffId: Uuid, authUserId: AuthUserId, role: VendorStaffRole, active: boolean, phoneVerified: boolean })[] } | – | mixed | Staff changes ride on vendor.updated so auth-security can sync vendor_staff_index and void open actions. [CONFIRM] whether a dedicated staff event is wanted instead. |
| `vendor.document_expiring` | notification-service, catalogue-quotes-service | { vendorId: Uuid, documentId: Uuid, docKind: VendorDocumentKind, expiresAt: IsoDate, daysLeft: 30 \| 7 \| 1 } | – | mixed |  |
| `vendor.document_expired` | notification-service, catalogue-quotes-service | { vendorId: Uuid, documentId: Uuid, docKind: VendorDocumentKind, expiresAt: IsoDate, pausedCategories: CategorySlug[] } | – | mixed | pausedCategories: the categories auto-paused because this document expired. |

## wallet-payments-service

### Methods

| Method | Kind | Exposure | Called by | Input | Output | Never logged | From | Open question |
|---|---|---|---|---|---|---|---|---|
| `getBalance` | read | internal | agent-orchestrator, mcp-connector-service, order-booking-service, user-service, admin-service | { userId: Uuid } | { balanceCents: Cents, availableCents: Cents } | – | mixed |  |
| `createTopUpLink` | write | **web-facing** (SecurePagesApi; link: topup; never from the browser: userId; strict rate limit; Turnstile) | agent-orchestrator, mcp-connector-service | { userId: Uuid, amountCents: PositiveCents, idempotencyKey: IdempotencyKey } | { url: HttpsUrl, expiresAt: IsoUtc } | – | mixed | One name, two destinations: from the agent the URL is the secure top-up page; from that page it is Stripe Checkout. Confirm at the wallet step. |
| `hold` | write | internal | order-booking-service | { userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents, approvalId: ApprovalId, part?: PaymentPart, savedCardId?: Uuid, pointsUsed?: int, idempotencyKey: IdempotencyKey } | { holdId: Uuid } | in: approvalId | documented | Documented shape kept; `part` is an optional, additive field for the extra courier cost the customer agrees to pay (D-022, approved 2026-11-30). The idempotency key and the ledger's unique key both include `part`, so the extra can never collide with the order's own hold. `savedCardId` and `pointsUsed` are optional, additive fields for the Vault and Dovo Points (D-089, step 12). |
| `capture` | write | internal | order-booking-service | { holdId: Uuid, splits: CaptureSplits, idempotencyKey: IdempotencyKey } | { holdId: Uuid, capturedCents: Cents } | – | mixed | `capture(holdId, splits)` is documented; the fields of `splits` are designed from §3 and §6, and idempotencyKey is added by the convention for writes. |
| `release` | write | internal | order-booking-service | { holdId: Uuid, amountCents?: PositiveCents, idempotencyKey: IdempotencyKey } | { holdId: Uuid, releasedCents: Cents } | – | mixed | `amountCents` is designed, for a cancellation that keeps part of the hold (§12). |
| `createPaymentLink` | write | internal | order-booking-service | { userId: Uuid, refType: RefType, refId: Uuid, amountCents: PositiveCents, part?: PaymentPart, summaryHash?: SummaryHash, slotEndsAt?: IsoUtc, idempotencyKey: IdempotencyKey } | { url: HttpsUrl, expiresAt: IsoUtc } | out: url | mixed | D-152: with PAY_LINK_MODE=embedded the URL is our `pay_link` link (PaymentIntent, manual capture), texted by our code; in checkout mode (the default) it is still Stripe Checkout's; `summaryHash` is optional while order-booking does not pass it yet. `slotEndsAt` (bookings only, the booked slot's end; refused on an order; optional while order-booking does not pass it yet): a booking whose slot ends more than 5 days after payment is charged at once, otherwise the link payment is an authorisation captured at fulfilment (D-152, amended 2026-12-05). |
| `refund` | write | internal | order-booking-service, admin-service | { refType: RefType, refId: Uuid, amountCents: PositiveCents, reasonKind: RefundReasonKind, reason: string, itemId?: Uuid, evidenceKeys?: string[], approvalIds?: ApprovalId[], idempotencyKey: IdempotencyKey } | { refundId: Uuid, refundedCents: Cents, destination: RefundDestination } | in: approvalIds | mixed | Photo refunds (`item_issue`) are automatic up to `photoRefunds` per customer in a rolling window (default 2 refunds and $75 in 30 days, counting this one). Above it nothing moves: REVIEW_REQUIRED, the wallet publishes `refund.review_required` and staff decide; never an automatic denial (D-038). |
| `compensateVendor` | write | internal | order-booking-service | { refType: RefType, refId: Uuid, vendorId: Uuid, amountCents: PositiveCents, reasonKind: "over_cap_cancel", idempotencyKey: IdempotencyKey } | { compensationId: Uuid, amountCents: Cents } | – | designed | The amount is the items subtotal minus the normal commission (2026-11-30). Tax treatment [CONFIRM with the accountant]; until then no customer tax, since the customer got a full refund. Also used when nobody answers and the rise is above deliveryAbsorbMaxCents. |
| `getLedger` | read | internal | admin-service | { filter: { userId?: Uuid, vendorId?: Uuid, refType?: RefType, refId?: Uuid, period?: Period }, page?: { cursor?: string, limit?: int } } | { items: ({ transactionId: Uuid, kind: string, account: string, amountCents: SignedCents, refType?: string, refId?: Uuid, createdAt: IsoUtc })[], nextCursor?: string } | – | designed |  |
| `runPayouts` | write | internal | admin-service | { period: Period, idempotencyKey: IdempotencyKey } | { workflowId: string } | – | mixed |  |
| `createConnectOnboardingLink` | write | **web-facing** (VendorPortalApi; vendor session: owner, also before approval, fresh 2FA; never from the browser: actor, twoFactorAt; strict rate limit) | – | { actor: VendorActor, twoFactorAt: IsoUtc, idempotencyKey: IdempotencyKey } | { url: HttpsUrl, expiresAt: IsoUtc } | – | mixed |  |
| `closeWallet` | write | **web-facing** (SecurePagesApi; link: privacy, confirmed by OTP; never from the browser: userId; strict rate limit; Turnstile) | user-service, admin-service | { userId: Uuid, approvalIds?: ApprovalId[], idempotencyKey: IdempotencyKey } | { refundedCents: Cents, remainderCents: Cents } | in: approvalIds | mixed | The owner's own closing (the privacy page, or user-service closing the account): the wallet first confirms the OTP step with auth-security.verifyStepUp(userId, close_wallet), else OTP_REQUIRED; it never sees a link token (D-038). A staff closing needs no step-up: the redeemed approvals are its proof, whether admin-service calls directly or user-service passes the approvals on for a staff account closing. |
| `getVendorStatement` | read | **web-facing** (VendorPortalApi; vendor session: owner, manager, also when paused or closed (read only); never from the browser: actor; standard rate limit) | – | { actor: VendorActor, period: Period, format: "json" \| "csv" } | { format: "json", lines: ({ period: Period, salesCents: Cents, commissionCents: Cents, refundsCents: Cents, taxCollectedCents: Cents, paidCents: Cents, status: "pending" \| "held" \| "paid" \| "failed" })[], totalPaidCents: Cents } \| { format: "csv", filename: string, csv: string } | – | mixed |  |
| `getCheckoutUrl` | write | **web-facing** (SecurePagesApi; link: pay_link; never from the browser: userId, refType, refId; strict rate limit; Turnstile) | – | { userId: Uuid, refType: RefType, refId: Uuid, idempotencyKey: IdempotencyKey } | { url: HttpsUrl, expiresAt: IsoUtc } | – | mixed | **Deprecated since 2026-12-05: use `getPaymentSession`.** D-152: kept only for pay links opened in Checkout mode (PAY_LINK_MODE=checkout) until none is open; the page tries getPaymentSession first and falls back to this on NOT_FOUND. The top-up page does not use this: it calls createTopUpLink, which returns the Checkout URL. |
| `getPaymentSession` | read | **web-facing** (SecurePagesApi; link: pay_link; never from the browser: userId, refType, refId; strict rate limit; Turnstile) | – | { userId: Uuid, refType: RefType, refId: Uuid } | { clientSecret: PaymentClientSecret, amountCents: PositiveCents, expiresAt: IsoUtc } | out: clientSecret | designed | D-152. CONFLICT: already paid (authorised or captured); LINK_EXPIRED: past the link's 30 minutes, ask Dovo for a new link; NOT_FOUND: no embedded-mode link for this ref (the page falls back to getCheckoutUrl). The ref has no `part`: the wallet answers for the open link bound to that ref (the order's own or its `delivery_extra`), and session 2 must keep one open link per ref or bind the part into the link. The browser confirms with Stripe's Payment Element; only the webhook confirms the order. |
| `listVendorPayouts` | read | **web-facing** (VendorPortalApi; vendor session: owner, manager, also when paused or closed (read only); never from the browser: actor; standard rate limit) | – | { actor: VendorActor, status?: ("pending" \| "sent" \| "failed")[], period?: Period, page?: { cursor?: string, limit?: int } } | { items: ({ payoutId: Uuid, period: Period, amountCents: Cents, status: "pending" \| "sent" \| "failed", sentAt?: IsoUtc })[], nextCursor?: string } | – | designed |  |
| `getVendorEarnings` | read | **web-facing** (VendorPortalApi; vendor session: owner, manager, also when paused or closed (read only); never from the browser: actor; standard rate limit) | – | { actor: VendorActor, period: Period } | { period: Period, salesCents: Cents, commissionCents: Cents, refundsCents: Cents, taxCollectedCents: Cents, paidCents: Cents, heldCents: Cents, inDisputeCents: Cents, nextPayout?: { amountCents: Cents, expectedOn: string } } | – | designed |  |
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
| `refund.review_required` | admin-service, analytics-service | { userId: Uuid, refType: RefType, refId: Uuid, itemId?: Uuid, amountCents: PositiveCents, countInWindow: int, centsInWindow: PositiveCents } | – | designed |  |
| `payout.sent` | notification-service, admin-service | { payoutId: Uuid, vendorId: Uuid, amountCents: PositiveCents, period: Period } | – | mixed |  |
| `payout.failed` | notification-service, admin-service | { payoutId: Uuid, vendorId: Uuid, amountCents: PositiveCents, period: Period, reasonCode: string } | – | mixed |  |
| `chargeback.opened` | admin-service, reviews-disputes-service | { caseId: Uuid, userId: Uuid, refType: "order" \| "booking" \| "topup", refId: Uuid, amountCents: PositiveCents, evidenceDueAt: IsoUtc } | – | mixed |  |
| `chargeback.closed` | admin-service, reviews-disputes-service | { caseId: Uuid, outcome: "won" \| "lost", amountCents: PositiveCents } | – | documented |  |
| `payout_account.changed` | notification-service, admin-service | { vendorId: Uuid, changedAt: IsoUtc } | – | designed |  |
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

French copy reviewed by a native speaker: **no**. Words to confirm: RAMASSAGE, PLUS, REPRENDRE, PRÊT, REMIS, AIDE, PAS MOI.

| Key | For | Variables | Buttons | WhatsApp UTILITY | Masked in the stored copy |
|---|---|---|---|---|---|
| `summary.product` | customer | { vendorName: string, items: ({ name: string, qty: int, unitPriceCents: Cents })[], fulfilment: { kind: "delivery", feeCents: Cents, eta: string } \| { kind: "pickup", address: string, ready: string }, serviceFeeCents: Cents, taxCents: Cents, totalCents: PositiveCents, payment: { kind: "card", brand: string, last4: string } \| { kind: "link" }, pointsCents?: PositiveCents } | confirm, change, cancel | – | – |
| `summary.booking` | customer | { vendorName: string, service: string, slot: string, calloutFeeCents: Cents, serviceFeeCents: Cents, taxCents: Cents, totalCents: PositiveCents, payment: { kind: "card", brand: string, last4: string } \| { kind: "link" }, pointsCents?: PositiveCents } | confirm, change, cancel | – | – |
| `confirm.pin_link` | customer | { url: HttpsUrl, amountCents: PositiveCents, expiresMinutes: int } | open_link | – | – |
| `confirm.pay_link` | customer | { url: HttpsUrl, amountCents: PositiveCents, expiresMinutes: int } | open_link | – | – |
| `order.confirmed` | customer | { ref: OrderRef, vendorName: string, fulfilment: "delivery" \| "pickup" } | – | yes | – |
| `order.accepted` | customer | { ref: OrderRef, vendorName: string, fulfilment: "delivery" \| "pickup", ready: string } | – | yes | – |
| `order.ready_pickup` | customer | { ref: OrderRef, vendorName: string, address: string, openUntil?: string, holdUntil: string, pickupCode: PickupCode, mapUrl?: HttpsUrl } | – | yes | pickupCode |
| `delivery.picked_up` | customer | { ref: OrderRef, eta: string, trackUrl: HttpsUrl } | – | yes | – |
| `delivery.arriving` | customer | { ref: OrderRef, minutes: int } | – | yes | – |
| `order.delivered` | customer | { ref: OrderRef } | – | yes | – |
| `booking.confirmed` | customer | { ref: OrderRef, vendorName: string, service: string, slot: string } | – | yes | – |
| `booking.on_the_way` | customer | { ref: OrderRef, vendorName: string, eta: string } | – | yes | – |
| `booking.final_quote` | customer | { ref: OrderRef, vendorName: string, work: string, priceCents: PositiveCents, taxCents: Cents, totalCents: PositiveCents, payment: { kind: "card", brand: string, last4: string } \| { kind: "link" }, pointsCents?: PositiveCents } | confirm, decline | yes | – |
| `order.cancelled` | customer | { ref: OrderRef, reason: "customer" \| "vendor_declined" \| "not_accepted" \| "vendor_cancelled" \| "delivery_failed" \| "unclaimed" \| "support", refundCents: Cents, refundTo: "wallet" \| "card" } | – | yes | – |
| `refund.issued` | customer | { ref: OrderRef, amountCents: PositiveCents, refundTo: "wallet" \| "card" } | – | yes | – |
| `wallet.low_balance` | customer | { balanceCents: Cents } | – | yes | – |
| `pin.locked` | customer | { resetUrl: HttpsUrl, expiresMinutes: int } | open_link | yes | – |
| `pin.reset_hold` | customer | { capCents: PositiveCents, until: string } | – | – | – |
| `cancel.confirm` | customer | { ref: OrderRef, refundCents: Cents, paidCents: PositiveCents, refundTo: "wallet" \| "card", cancelUrl?: HttpsUrl } | confirm, keep | – | – |
| `secret.exposed_warning` | customer | { kind: "pin" \| "card", resetUrl?: HttpsUrl, onCall?: boolean } | – | – | – |
| `secret.otp_in_chat` | customer | {} | – | – | – |
| `secret.reminder` | customer | { setupUrl?: HttpsUrl, changePinUrl?: HttpsUrl, changePinLater?: boolean } | – | – | – |
| `secret.number_hidden` | customer | { changePinUrl?: HttpsUrl, changePinLater?: boolean } | – | – | – |
| `emergency.safety_first` | customer | { hazard: "gas" \| "fire" \| "electrical" \| "carbon_monoxide" } | – | – | – |
| `handoff.started` | customer | { wait?: string } | – | – | – |
| `handoff.ended` | customer | {} | – | – | – |
| `error.generic` | customer | {} | – | – | – |
| `security.was_this_you` | customer | { event: "pin_reset" \| "new_device" \| "number_change" \| "unusual_payment", at: string, notMeUrl: HttpsUrl } | was_me, not_me | yes | – |
| `security.frozen` | customer | { unfreezeUrl: HttpsUrl } | open_link | yes | – |
| `security.unfrozen` | customer | { notMeUrl: HttpsUrl } | was_me, not_me | yes | – |
| `security.not_me_link` | customer | { notMeUrl: HttpsUrl } | not_me | – | – |
| `muse.linked` | customer | { clientName: string, capCents: PositiveCents, until: string, notMeUrl: HttpsUrl } | was_me, not_me | yes | – |
| `muse.link_sent` | customer | { clientName: string, purpose: "link" \| "order" \| "booking" \| "topup" \| "cancel", ref?: OrderRef, url: HttpsUrl, expiresMinutes: int } | open_link | yes | – |
| `delivery.short_delay` | customer | { ref: OrderRef } | – | yes | – |
| `marketing.footer_stop` | customer | {} | – | – | – |
| `onboarding.welcome` | customer | {} | – | – | – |
| `onboarding.ask_name` | customer | { forDelivery: boolean } | – | – | – |
| `onboarding.not_served` | customer | {} | – | – | – |
| `onboarding.setup_link` | customer | { url: HttpsUrl } | – | – | – |
| `messaging.help` | customer | {} | – | – | – |
| `messaging.start_confirmed` | customer | {} | – | – | – |
| `vendor.new_order` | vendor | { ref: OrderRef, items: string, subtotalCents: PositiveCents, fulfilment: "delivery" \| "pickup", acceptMinutes: int } | accept, decline | yes | – |
| `vendor.new_booking` | vendor | { ref: OrderRef, service: string, slot: string, area: string, calloutCents: Cents, acceptMinutes: int } | accept, decline | yes | – |
| `vendor.order_reminder` | vendor | { ref: OrderRef, minutesLeft: int } | accept, decline | yes | – |
| `vendor.accepted_ready_prompt` | vendor | { ref: OrderRef, readyBy?: string, readyUrl?: HttpsUrl } | mark_ready | yes | readyUrl |
| `vendor.already_done` | vendor | { ref: OrderRef, action: "accepted" \| "declined" \| "marked_ready" \| "picked_up" \| "cancelled", by?: string, at: string } | open_dashboard | – | – |
| `vendor.late_reply` | vendor | { ref: OrderRef, reason: "not_accepted" \| "customer_cancelled" \| "support", at: string } | open_dashboard | – | – |
| `vendor.order_cancelled` | vendor | { ref: OrderRef, reason: "customer" \| "not_accepted" \| "delivery_failed" \| "support" } | open_dashboard | yes | – |
| `vendor.pause_confirm` | vendor | { storeName: string, pauseUrl: HttpsUrl } | confirm_pause | – | pauseUrl |
| `vendor.paused` | vendor | { storeName: string, by?: string, at: string, notMeUrl: HttpsUrl } | resume, not_me | yes | – |
| `vendor.resumed` | vendor | { storeName: string, by?: string, at: string, notMeUrl: HttpsUrl } | pause, not_me | yes | – |
| `vendor.stepup_code_required` | vendor | { until: string, notMeUrl: HttpsUrl } | open_dashboard, not_me | yes | – |
| `vendor.help` | vendor | {} | open_dashboard | – | – |
| `vendor.which_do_you_mean` | vendor | { word: "yes" \| "no", vendorRef: OrderRef } | as_vendor | – | – |
| `vendor.payout_sent` | vendor | { amountCents: PositiveCents, period: string, arrivesBy?: string } | open_dashboard | yes | – |
| `vendor.document_expiring` | vendor | { documentKind: "id" \| "business_reg" \| "licence_electrical" \| "licence_gas" \| "licence_plumbing" \| "insurance_liability" \| "other", expiresOn: string } | open_dashboard | yes | – |

### Templates still to write

| Key | For | Written at step | Why |
|---|---|---|---|
| `otp.code` | customer | 6 | auth-security texts the one-time code (§9); also used for vendor staff phones and Muse linking. |
| `onboarding.ask_address` | customer | 16 | Onboarding ADDRESS step, with the WhatsApp location request (§10, CONVERSATION 'Channel rendering'). |
| `onboarding.reminder` | customer | 16 | The single reminder after 24 h of unfinished onboarding (§10). |
| `onboarding.wallet_offer` | customer | 16 | WALLET_OFFERED step with a top-up link (§10). |
| `wallet.topup_link` | customer | 16 | create_topup_link sends a secure top-up link; wallet.low_balance tells the user to ask for one. |
| `wallet.balance` | customer | 16 | Answer to the BALANCE / SOLDE shortcut (CONVERSATION core rule 4). |
| `booking.started` | customer | 13 | Trades proactive update 'started' (CONVERSATION core rule 5). |
| `booking.done` | customer | 13 | Trades proactive update 'done' (CONVERSATION §8). |
| `booking.reminder` | customer | 17 | messaging-gateway lists the UTILITY template booking_reminder; no key sends it yet. |
| `order.substitution_offer` | customer | 13 | Out of stock after confirmation: the vendor's substitute, asked naturally (CONVERSATION §1.8, order.substitution_proposed). |
| `order.vendor_declined` | customer | 13 | Vendor declined or did not accept in time: apology, automatic refund and the next-best vendor as a new summary (CONVERSATION §1.8, §8). |
| `task.working_on_it` | customer | 16 | Background task acknowledgement: what Dovo is doing and that it will come back on its own (CONVERSATION §1.4). |
| `order.unclaimed_reminder` | customer | 13 | The one reminder before READY_FOR_PICKUP becomes UNCLAIMED (§5). |
| `delivery.failed` | customer | 13 | Courier failure: apologise, then rebook or refund per policy (CONVERSATION 'Edge cases', DELIVERY_FAILED). |
| `delivery.over_cap_offer` | customer | 13 | The courier now costs more than the cap: ask naturally, no command words (D-022). The customer pays only the part above the cap (under $1 the platform absorbs it instead). Choices: pay the extra (a new summary), pick it up instead, or cancel, with a reply time. WhatsApp UTILITY. |
| `delivery.pickup_offer` | customer | 13 | No courier available at booking (Uber Direct down or no coverage): offer pickup with the delivery fee refunded (ARCHITECTURE, Failure handling). |
| `review.request` | customer | 15 | messaging-gateway lists the UTILITY template review_request; leave_review needs a prompt. |
| `dispute.update` | customer | 15 | open_dispute and dispute.* events need customer updates. |
| `muse.unlinked` | customer | 22 | Confirmation after the owner texts UNLINK or unlinks a client on the clients page (§24). |
| `vendor.block_lifted` | vendor | 19 | §18: the owner is told by text when staff lift a block; security.unfrozen covers customers, staff-phone and command-lock lifts have no key. |
| `messaging.stop_confirmed` | customer | 8 | Reply to STOP / ARRÊT (opt-out) handled in messaging-gateway. |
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

Defaults still to confirm: simChangeHoldHours, wallet.maxBalanceCents, wallet.maxTopUpPerDayCents, wallet.firstWeekOrderCapPerDayCents.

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
    "unfreezeMin": 30,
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
  "pinResetCooldownHours": 24,
  "pinResetCooldownCents": 5000,
  "simChangeHoldHours": 72,
  "deliveryEtaToleranceMin": 15,
  "deliveryFeeAdjustmentBps": 0,
  "deliveryAbsorbCapCents": 500,
  "deliveryAskMinCents": 100,
  "deliveryAbsorbMaxCents": 1500,
  "overCapRequoteWaitMinutes": 3,
  "overCapReplyMinutes": 10,
  "payoutDisputeBufferDays": 7,
  "refundTwoPersonThresholdCents": 10000,
  "refundStaffDailyCapCents": 50000,
  "photoRefunds": {
    "maxCount": 2,
    "maxCents": 7500,
    "windowDays": 30
  },
  "codeMaxTries": {
    "vendorStepUp": 3,
    "notMe": 3
  },
  "closeWalletStepUpMinutes": 10,
  "wallet": {
    "maxBalanceCents": 100000,
    "maxTopUpPerDayCents": 50000,
    "firstWeekOrderCapPerDayCents": 30000
  }
}
```
