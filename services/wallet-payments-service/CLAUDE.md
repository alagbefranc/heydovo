# wallet-payments-service

## Purpose
The ONLY service that moves money. Double-entry ledger, wallet top-ups, holds, captures with fee/commission splits, payment links, refunds, chargebacks, vendor payouts (Stripe Connect), reconciliation. Read docs/ALGORITHMS.md §3, 6, 12, 13 and docs/SECURITY.md first. Write tests first for everything here.

## Owns (schema `wallet`)
- `ledger_accounts` (id, type, owner_type, owner_id, currency)
- `ledger_transactions` (id, kind, ref_type, ref_id, entry_key UNIQUE, idempotency_key UNIQUE, memo, created_at)
- `ledger_entries` (id, transaction_id, account_id, amount_cents signed) — deferred trigger: entries per transaction sum to 0; no UPDATE/DELETE (append-only)
- `holds` (id, user_id, ref_type, ref_id, amount_cents, approval_id, status held|captured|released|partially_released, expires_at)
- `payment_intents` (id, purpose topup|order_link, user_id, ref, amount_cents, stripe_checkout_session_id, stripe_payment_intent_id, status, expires_at)
- `stripe_events` (event_id UNIQUE, type, processed_at)
- `payouts` (id, vendor_id, period, amount_cents, stripe_transfer_id, status)
- `limits` and `fraud_signals`

## Entrypoints (docs/AUTH.md §6)
One named `WorkerEntrypoint` per caller group, each exposing only the methods below (packages/contracts `WALLET_ENTRYPOINTS`, checked by its tests). No entrypoint the agent or the MCP connector binds holds a method that moves money.

| Entrypoint | Bound by | Methods |
|------------|----------|---------|
| `OrderBookingApi` | order-booking-service | hold, capture, release, createPaymentLink, refund (system reasons and `dispute_outcome`), compensateVendor, getBalance |
| `AdminApi` | admin-service | getLedger, runPayouts, refund (`goodwill`, `other`, with staff approvals), closeWallet (with staff approvals), getChargebackCase, submitChargebackEvidence, getBalance |
| `AgentReadApi` | agent-orchestrator, mcp-connector-service | getBalance, createTopUpLink |
| `UserServiceApi` | user-service | getBalance, closeWallet |
| `SecurePagesApi` | api-gateway (secure pages) | createTopUpLink, getCheckoutUrl, closeWallet |
| `VendorPortalApi` | api-gateway (vendor portal) | getVendorStatement, listVendorPayouts, getVendorEarnings, createConnectOnboardingLink |

The top-up page reaches `createTopUpLink` through `SecurePagesApi`, not `AgentReadApi`, so api-gateway cannot read any customer's balance. Each `refund` entrypoint refuses the other's reason kinds.

## Stripe
- Top-ups and pay-by-link: Stripe Checkout Sessions (card, Apple Pay, Google Pay) with metadata {purpose, userId, refType, refId}; link expiry aligned with our TTL (Checkout's minimum expiry applies [CONFIRM]).
- Webhooks: verify `Stripe-Signature`, dedupe by event id; handle checkout.session.completed/expired, payment_intent.succeeded/payment_failed, charge.refunded, charge.dispute.created/closed, account.updated, transfer.*, payout.*.
- Vendors: Stripe Connect accounts [CONFIRM Express vs Standard]; onboarding link from the vendor portal; weekly transfers.

## Key logic
- `hold` / `capture(splits)` / `release` / `refund` exactly as docs/ALGORITHMS.md §6; every call idempotent; every ledger post has a unique entry_key. Capture splits include the tax lines and, when the booked courier fee differs from the fee shown, the delivery subsidy line (a debit when higher, a credit when lower; §3, §6).
- `hold` from a user's wallet needs a PIN approval: call `auth.redeemApproval(approvalId, {userId, refType, refId, amountCents}, idempotencyKey)` first and hold only on a yes (docs/ALGORITHMS.md §8). Funds that arrive by payment link are placed in hold by this service itself on the verified Stripe event and need no approval.
- Balance = Σ entries for user_wallet (cache allowed, rebuilt in reconciliation).
- Limits, velocity and fraud checks before holds and top-ups; refunds above threshold need two staff approvals (admin-service supplies approvals).
- Daily reconciliation vs Stripe balance transactions; alert on mismatch.
- Payout Workflow (§13) with dispute buffer and reserves.

## Allowed callers
| Method | Allowed callers |
|--------|-----------------|
| `hold`, `capture`, `release`, `createPaymentLink`, `compensateVendor` | order-booking-service |
| `refund` | order-booking-service (system refunds by policy, no approvals; a dispute outcome carries staff approval ids); admin-service (goodwill and other, always with staff approval ids). docs/ALGORITHMS.md §20, docs/DECISIONS.md D-026 |
| `runPayouts`, `getLedger`, `getChargebackCase`, `submitChargebackEvidence` | admin-service (payouts also run on this service's own weekly schedule) |
| `getBalance` | agent-orchestrator, mcp-connector-service, order-booking-service, user-service (account closing), admin-service |
| `createTopUpLink` | agent-orchestrator, mcp-connector-service, api-gateway for secure-pages (top-up page) |
| `closeWallet` | user-service, admin-service (with staff approvals), api-gateway for secure-pages (privacy page, link confirmed by OTP) |
| `getCheckoutUrl` | api-gateway for secure-pages (pay page) |
| `getVendorStatement`, `listVendorPayouts`, `getVendorEarnings` | api-gateway for vendor-portal (owner and manager) |
| `createConnectOnboardingLink` | api-gateway for vendor-portal (owner) |

The table is enforced in two places. On Workers the calling Worker's own config decides which entrypoint it binds, and this service cannot see who is calling, so a check inside this service alone is not enough.
1. **Here**: the entrypoints above, built by composition; never extend a class that holds other callers' methods, because RPC exposes inherited methods. The default export has only `fetch`, for the Stripe webhook, and no RPC methods.
2. **In `infra/`**: one list of which Worker may bind which entrypoint of this service. CI reads every Worker's `wrangler.jsonc` and fails on any binding that is not on the list. Changing the list needs the same manual approval as a wallet change.

Rules for callers:
- **Link tokens never reach this service** (docs/DECISIONS.md D-021). api-gateway resolves a page's link through auth-security (purpose and expiry checked) and passes the verified `userId` and the ref bound to the link: `createTopUpLink({userId, amountCents})` for a `topup` link, `getCheckoutUrl({userId, refType, refId})` for a `pay_link` link (this service checks the payment belongs to that user), `closeWallet({userId})` only for a `privacy` link confirmed with an OTP; before closing, this service confirms the OTP step itself with `auth.verifyStepUp({userId, purpose: "close_wallet"})` (D-038).
- Vendor-portal methods take the verified vendor `actor` built by api-gateway; the vendor scope comes from it, never from a field in the request. No exception (D-036): `createConnectOnboardingLink({actor, twoFactorAt, idempotencyKey})` refuses unless the actor's role is `owner` and `twoFactorAt` is within the last 10 minutes; api-gateway checks AAL2 and the same 10 minutes before it routes the call. Every payout account change publishes `payout_account.changed`, and the owner is emailed.
- From the agent and the MCP connector, `userId` always comes from the verified sender or the OAuth token, never from model output or tool arguments.
- The agent, the MCP connector and the web apps never reach `hold`, `capture`, `release`, `refund`, `compensateVendor` or payouts. Staff reach refunds and payouts only through admin-service, with its role checks, approvals and audit log.
- Stripe webhooks arrive on this service's own public webhook route and are trusted only after signature verification.
- Never widen a row to unblock a flow. If a flow has no method, add a narrow one to `packages/contracts` first (ask, as for any contract change).
- `closeWallet` refunds only to the original top-up charges, so it cannot send money anywhere new; what cannot go back to a card becomes a `wallet_close_remainder` review item.

## Events
Publishes: payment.succeeded, payment.failed, wallet.topped_up, hold.created, hold.captured, hold.released, refund.issued, refund.review_required, payout.sent, payout.failed, payout_account.changed, chargeback.opened, chargeback.closed, wallet.closed.
Consumes: none for money movement (money-moving commands come by RPC, only from the callers in the table above); dispute.resolved for reserves.

## Must never
- Expose a method on an entrypoint whose caller is not in the allowed-caller table. Take a link token as input, or a user or vendor id from api-gateway except as the rules for callers above describe. Store card data. Update or delete ledger rows. Post unbalanced transactions.

## Tests
Property-based tests: ledger always balances; no double post under retries/concurrency; holds never exceed balance; no wallet hold without a redeemed approval (missing, expired, reused, wrong amount, wrong user); capture splits add up to the hold (with the delivery subsidy line in both directions, so `delivery_payable` always equals the booked fee); each entrypoint exposes only its listed methods and nothing inherited; the default export has no RPC methods; gateway-facing methods reject a missing, expired or wrong-purpose token and a non-owner vendor actor; refunds never exceed captured; webhook replay/forgery; reconciliation mismatch detection; payout reserves; limits.
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).

## Added scope (designed 2026-11-27)
- Refund proof (docs/ALGORITHMS.md §20): rule-based refunds from order-booking need a reason kind and are bounded by the held or captured amount; any refund decided by a person needs staff approval ids, redeemed with auth-security before anything moves.
- `closeWallet`, `getVendorStatement` and `getCheckoutUrl` as in the allowed-caller notes above and docs/CONTRACTS.md.
- Refunds (docs/DECISIONS.md D-026): system refunds by policy (`customer_cancelled`, `vendor_declined`, `auto_cancelled`, `delivery_failed`, `substitution_refused`, `item_issue` with the item and a photo, `over_cap_cancel`, `over_cap_pickup`) carry no staff approvals; `goodwill`, `other` and `dispute_outcome` always do: one approver up to `refundTwoPersonThresholdCents` ($100), two above, and a second approver once a staff member passes `refundStaffDailyCapCents` ($500) in 24 hours (counted by auth-security when it redeems them).
- Courier over the cap (D-022, D-037): a second hold or payment link with `part: "delivery_extra"` when the customer agrees to pay the extra (only the part above the cap). `part` is optional and additive, and it is part of the idempotency key and of the ledger's unique key, so the extra never collides with the order's own hold. `compensateVendor` pays the vendor for prepared items when the customer cancels, or when the order is cancelled because the rise passed `deliveryAbsorbMaxCents` with no reply: the items subtotal minus the normal commission, tax [CONFIRM with the accountant], no customer tax (refund_expense → vendor_payable, bounded by the items subtotal). The customer's full refund is a system refund with reason `over_cap_cancel`.
- Photo refunds (D-038): `item_issue` refunds are automatic up to `photoRefunds` per customer in a rolling window (default 2 refunds and $75 in 30 days, counting the new one). Above it nothing moves: refuse with `REVIEW_REQUIRED` and publish `refund.review_required`; staff decide (never an automatic denial).
- Frozen accounts (D-035): `hold` and `createTopUpLink` refuse with `ACCOUNT_FROZEN` while auth-security has the account frozen.
- Vendor portal (D-028): `listVendorPayouts`, `getVendorEarnings`, and `getVendorStatement` on the actor, at most 50 per page. They also serve a paused or closed vendor, read only, so it still sees the money owed to it (D-047).
- Chargebacks (docs/ALGORITHMS.md §21): record the case, reserve the disputed amount, `getChargebackCase`, `submitChargebackEvidence` with one staff approval, outcomes and ledger postings. Account policy (D-059): the first chargeback pauses top-ups and ordering pending a support review, so `createTopUpLink` refuses while it lasts (how the pause is held and signalled is a contract change, to build); a chargeback confirmed as fraudulent closes the account, and the remaining balance goes back to the original payment method minus amounts owed (as `closeWallet`: original top-up charges only). [CONFIRM: the disputed charge and its reserve are not paid back, so nothing is paid twice, and the closing needs `closeWallet`'s staff approval (D-021).]
- Amounts paid and fees per vendor per quarter for the yearly seller report (docs/LAUNCH.md) [CONFIRM with the accountant].
- Erasure: answer `privacy.erasure_completed`; ledger and payment records stay (financial records).
- Added tests: a person-decided refund with no, one, two, repeated, expired or mismatched approvals; photo refunds at, just under and just over the count and amount limits, and a retried refund counted once; a `delivery_extra` hold beside the order's hold with the same idempotency key otherwise; `closeWallet` refused without a fresh step-up; payout setup refused for a manager and for a stale 2FA; a rule-based refund above the captured amount; wallet closing (refunds only to original top-up charges, remainder becomes a review item, refused with open holds); statements only for the vendor's own owner; a Checkout URL only for a live `pay_link` or `topup` token; chargeback reserve, evidence submission and both outcomes.
