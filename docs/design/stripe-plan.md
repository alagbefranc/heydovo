# Stripe plan for Hey Dovo (Payments, Connect, Tax)

Status: planning reference, 2026-12-02. Not an owner decision: each choice below marked **Owner** is decided in docs/DECISIONS.md before step 12 (wallet-payments-service) builds it. Made with Stripe's own `stripe_implementation_planner` (guide `iguide_61VrfbDDJxYe885aG41Q5p27sUryK`, accepted, on the test account "heydovo"), plus Stripe's documentation where the planner did not cover a topic (marked "from the docs, not the planner").

## What the planner recommends (from the planner)

| Question | Answer for Hey Dovo | Why |
|---|---|---|
| Is Connect the right tool? | Yes: a two-sided marketplace (customers and stores or trades), money flows through the platform, revenue is a commission per transaction | Matches docs/ARCHITECTURE.md and the business constants in root CLAUDE.md |
| Where are vendors? | Canada, the platform's country | No cross-border payouts |
| Charge type | **Separate charges and transfers**: the platform charges the customer on its own account, holds the funds, and later transfers each vendor's share | The platform holds funds before paying vendors (weekly, after a 7-day dispute buffer, docs/ALGORITHMS.md §13), (the wallet top-ups this also covered are gone, D-089) |
| Who owns pricing (Stripe fees) | The platform | Required for separate charges and transfers |
| Who owns risk and losses | The platform: merchant of record, liable for fraud, refunds, disputes and connected accounts' negative balances | Required for separate charges and transfers; Radar for Platforms recommended |
| Connected account setup | Accounts v2 with the **recipient** configuration (do not use the legacy `type: express/standard/custom`) | A recipient account only receives transfers; it never charges customers |
| Vendor dashboard | **Express** dashboard, reached through an Express login link, plus Stripe's **embedded components** in the vendor portal (payouts, balances, account management) | A light view of earnings and payouts; the vendor portal stays the main place |
| Onboarding | Stripe's **embedded onboarding** inside the vendor portal (not API onboarding) | Stripe collects identity and bank details and keeps up with requirements; Hey Dovo never holds them |
| Before each transfer | Check the account's `configuration.recipient` capability is active | A transfer to an account that cannot receive one fails |
| How the platform earns | **Transfer less** to the vendor (the service fee and commission stay with the platform); never `application_fee_amount`, which does not work with separate charges and transfers | Matches the ledger split in §6 |

## How it maps to Hey Dovo's flows (our reading, to confirm at step 12)

- **Pay by link** (D-076): a Stripe Checkout Session on the platform account, with `payment_intent_data[transfer_group]` set to the order, Apple Pay where Stripe offers it.
- **Wallet top-up**: gone (D-089: no prepaid wallet). In its place, **the Vault** (docs/design/vault-and-points.md): a Stripe Customer per customer, cards saved with a SetupIntent; the PIN approval places a hold on the chosen saved card for the order total (a PaymentIntent with manual capture on the platform account, separate charges and transfers), captured for the final amount when the order is fulfilled; a trades booking beyond the hold window (about 7 days) is charged off-session when the job is done, under the agreement given at booking. The details are checked against Stripe's docs at step 12.
- **Vendor payout** (§13): a Transfer to the vendor's connected account for the vendor's payable, with `source_transaction` set to the charge when one charge funds it (so the transfer waits for that charge's funds) and `transfer_group` for the order; the platform's own payouts schedule must not drain funds owed to vendors (Stripe warns that automatic payouts can interfere with transfers that have no `source_transaction`).
- **Refunds and disputes** come from the platform balance; a transfer reversal claws back a vendor's share where docs/ALGORITHMS.md §12 and §21 say the vendor bears it.
- Webhooks: `checkout.session.completed`, `checkout.session.async_payment_succeeded` / `_failed`, `charge.dispute.*`, `transfer.*`, `account.updated` (v2 account events), each verified (STRIPE_WEBHOOK_SECRET, STRIPE_CONNECT_WEBHOOK_SECRET, docs/ENV.md).

## Tax (from the docs, not the planner)

- With separate charges and transfers the **platform** is liable for tax: Checkout Sessions use `automatic_tax[enabled]` with `automatic_tax[liability][type] = self`; transfers carry `source_transaction` and `destination`.
- Stripe Tax calculates GST/HST and the provincial taxes (BC PST, Manitoba RST, Quebec QST, Saskatchewan PST) by the customer's location and each product's tax code (groceries are often zero-rated; prepared food, many goods and most services are taxable).
- Hey Dovo is established in Canada, so it needs a **normal** GST/HST registration (Stripe's registration service handles only the simplified regime for non-residents; Taxually is Stripe's partner for the normal one), and provincial registrations where it sells (QST over 30,000 CAD a year into Quebec, and so on).
- Canada's "digital platform operator" rules can make the platform collect tax on sales by **unregistered** small vendors; whether that applies to each vendor (registered or a small supplier) changes what we collect. Needs the accountant.

## The prepaid wallet (from the docs and Canadian law, not the planner)
**Superseded by D-089** (the owner, 2026-12-02): the prepaid wallet is replaced by the Vault (saved cards kept by Stripe) and earned-only Dovo Points, so Hey Dovo holds no customer money (docs/design/vault-and-points.md, docs/ALGORITHMS.md §6). The paragraph below is kept as the reason. What remains for the lawyer is in D-089's [CONFIRM]: that earned-only points are not a prepaid payment product, the points terms, the Vault's privacy wording and the end-of-job agreement.


Stripe charges, refunds and transfers money; it does not hold a customer's stored value for us. Hey Dovo's wallet balance lives in our own ledger, backed by funds in the platform's Stripe balance. Holding customers' funds for later spending can make Hey Dovo a payment service provider under Canada's **Retail Payment Activities Act** (registration with the Bank of Canada, safeguarding of end-user funds) and touch FINTRAC rules. **This needs the lawyer before the wallet launches**; pay-by-link alone does not hold customer funds. Stripe's "funds segregation" (holding funds only for transfer to connected accounts) is a private preview and not available in Canada today.

## Owner decisions before step 12

1. **Account type:** confirm Accounts v2 **recipient** accounts with the Express dashboard and embedded onboarding (the planner's recommendation), replacing "Express / Standard / Custom" in docs/LAUNCH.md and docs/OPEN_ITEMS.md.
2. **Which Stripe test account** the code uses: the stored test key belongs to "heydovo sandbox" (`acct_1UiDqELPeZc9Td8x`, CA); the Stripe MCP sign-in is to "heydovo" (`acct_1UiGkaQ5p27sUryK`). One should be chosen and the other left unused.
3. **Accept loss liability** for connected accounts in the Stripe Dashboard (Settings → Connect → platform profile), which the recipient setup requires.
4. **Radar for Platforms** (fraud screening on the platform's charges).
5. **Tax:** the normal GST/HST registration and which provinces, product tax codes (groceries, prepared food, trades services, our service fee), and the digital-platform-operator question, with the accountant.
6. ~~The wallet under the Retail Payment Activities Act~~: answered by D-089 (no prepaid wallet). Instead, the lawyer's points in D-089's [CONFIRM].
7. **Payout day** (docs/ALGORITHMS.md §13 says weekly, the day is [CONFIRM]) and the platform's own payout schedule (manual or delayed, so vendor funds stay available).
8. A **restricted key** for wallet-payments-service with only the permissions it needs (docs/ENV.md rule 6), and rolling the full test secret key that was pasted in chat on 2026-12-02.
