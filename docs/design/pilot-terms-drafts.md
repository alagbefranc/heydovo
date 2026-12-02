# Pilot drafts: Dovo Points terms, the saved-card agreement, tax, the points budget, the Stripe test account

Status: **drafts for the Winnipeg pilot**, written 2026-12-02 from public sources (listed at the end). Not legal or tax advice: the owner's lawyer and accountant review them during the pilot and change what they need. Everything here follows D-089 (docs/design/vault-and-points.md); one change to it, now approved, is in §1 ("Expiry").

The pilot is in Winnipeg, Manitoba, so Manitoba and federal rules apply first. Quebec and Ontario have the strictest rules on points in Canada, so the drafts follow them too: a later launch there should need no rewrite.

## 1. Dovo Points terms (draft, customer-facing)

> **Dovo Points: how they work**
>
> 1. **What they are.** Dovo Points are a thank-you from Hey Dovo. You earn them by ordering; you can't buy them, sell them, give them to someone else or swap them for cash. 1 point takes $1 off an order.
> 2. **Earning.** You earn 1 point for every $100 you spend on products and services (before tax, fees, tips and delivery); what you spend toward the next point carries over between orders. After your second completed order you get 2 welcome points. If a friend joins with your referral code, you each get 3 points after their second completed order, up to 5 friends a year.
> 3. **When they arrive.** Points show up 7 days after an order is completed. If an order is refunded or charged back, the points it earned are taken back. If you've already used them, your balance can go below zero, and your next points fill it back; we never ask you for money.
> 4. **Using them.** On the payment page, choose "use points" before you enter your PIN. You can use up to 3 points on an order. Points don't cover tax, tips or the delivery fee. If an order you used points on is refunded, those points come back to you; your card gets back the part you paid with it.
> 5. **Expiry.** Your points don't expire while you use Hey Dovo. If you go 12 months without completing an order, your points expire; we'll text you at least 60 days before, and ordering anything keeps them.
> 6. **Changes.** We may change how points are earned or what they're worth for future orders. We'll text you at least 30 days before any change, and points you already have keep their value. If we end the programme, we'll give at least 60 days' notice to use your points.
> 7. **Fairness.** One account per person and phone. Points earned through fake accounts, fake referrals or abuse can be removed. Points are paused while your account is frozen for security.
> 8. **Budget.** Earning can pause for a month if the programme reaches its monthly limit; we'll tell you when an order didn't earn points. Points you already have aren't affected.

**Change to D-089 (expiry), approved by the owner 2026-12-02 (D-089 item 7):** D-089 first had points expiring 12 months after they're earned. Quebec forbids points expiring just because time has passed, and Ontario has a similar rule. Both allow expiry after a period of account inactivity of at least 12 months, with notice. Expiring after **12 months with no completed order** (point 5) works in every province and is simpler for customers. Manitoba sets no specific expiry rule for earned points; its gift-card rules cover cards customers buy, not free rewards.

**Why these terms should stay a reward, not a "prepaid" product:** points are never bought, never cashed out, never moved between people, and only ever reduce an order's price. Those four lines (1, 4, 6, 7) are what keep the programme outside gift-card and payment-service rules. The lawyer should check that reading.

## 2. Saving a card and charging it later (draft, shown on the Vault and payment pages)

Card networks (Visa's stored-credential framework, Mastercard's credential-on-file rules) require the customer to be told how a saved card will be used, and to agree, before it's saved. Stripe then marks the first charge as the customer's and later ones as merchant-initiated.

**When saving a card** (the "save" tickbox on the Vault or payment page):

> ☐ **Save this card to my Vault.** Hey Dovo will keep this card with our payment provider, Stripe (we only see the brand, last 4 digits and expiry). We'll only charge it for orders and bookings you approve with your PIN. You can remove it from your Vault at any time.

**On the PIN page, for every order:**

> When you enter your PIN, we place a hold of **$47.20** on **Visa •••• 4242**. When your order is handed over, we charge the final amount, which is never more than $47.20 without asking you first. If items are unavailable, you pay less. If the order is cancelled, the hold is released.

**On the PIN page, for a trades booking more than 6 days away:**

> When you enter your PIN, you agree that we charge **Visa •••• 4242** for this booking once the job is marked done: **$180.00** as quoted, and never more without asking you first. We'll text you the receipt. If the booking is cancelled under our cancellation rules, you won't be charged.

**Receipt text (after the charge):**

> Hey Dovo charged $45.10 to Visa •••• 4242 for order D4821. Reply "help" if something looks wrong.

The amounts in bold come from the order summary the customer approved. The lawyer should check these against Manitoba's internet-agreement rules (disclosure before the agreement, a copy afterwards) and the cancellation rules in docs/ALGORITHMS.md §12.

## 3. How a points discount is taxed (memo for the accountant)

**Short version, the cautious pilot rule:** charge tax on the price **before** points. The customer may pay slightly more tax, but Hey Dovo never under-collects. Revisit with the accountant before scaling.

- **Groceries:** most basic groceries are zero-rated for GST and exempt from Manitoba RST, so for most grocery orders the question doesn't arise.
- **GST (5% in Manitoba):** the CRA treats redeemed points like a coupon. When the seller funds its own coupon, the taxable price goes down. When someone else reimburses the seller for it, the rules in Excise Tax Act s.181 apply.
- **Manitoba RST (7%):** Bulletin 028 says a coupon that a third party reimburses (a "manufacturer's coupon") doesn't reduce the taxable price; the seller's own discount does.
- **Why it's a question for Hey Dovo:** Hey Dovo funds the points, but who is the "seller" of a store's goods depends on how the platform is set up (Hey Dovo is the merchant of record at Stripe; the store sells the goods). If the store is the seller, a Hey Dovo-funded point looks like a manufacturer's coupon: taxed on the full price. If Hey Dovo is the seller, the taxable price goes down. Taxing on the full price is the safe choice until the accountant decides, and the digital-platform-operator rules in docs/design/stripe-plan.md may also settle who the seller is.
- **Receipt:** show "Dovo Points −$3.00" as its own line after the subtotal, with tax worked out on the subtotal before points.

## 4. The monthly points budget (proposal)

What points cost: about 1% of products and services ordered, plus $2 per new customer who completes 2 orders, plus $6 per referral pair.

- **Pilot (Winnipeg): $250 a month.** That covers, for example, 50 new customers ($100), 10 referral pairs ($60) and about $9,000 of orders earning 1% ($90). Admins can change it at any time.
- **After the pilot:** set it each month to 15% of the previous month's margin (fees plus commission, minus Stripe fees), with a $100 floor. An admin report shows points earned, spent, outstanding, and the budget used.
- **Outstanding points are a liability:** points earned but not yet spent are money Hey Dovo may give away later. The accountant decides how to book them; the admin report shows the total.

## 5. Which Stripe test account (recommendation)

**Use "heydovo sandbox" (`acct_1UiDqELPeZc9Td8x`) for all development and staging.** The stored test key already belongs to it. A sandbox is Stripe's isolated test environment: it can be reset and shared with the team, and no test data ever mixes with live.

Keep **"heydovo" (`acct_1UiGkaQ5p27sUryK`)** for going live: real Connect settings, Tax registrations, payouts and the restricted live key. The Stripe connector in Claude Code is signed in to "heydovo"; signing it in to the sandbox instead (or as well) keeps test work out of the live account.

## Sources

- Quebec: [Consumer Protection Act P-40.1 (LégisQuébec)](https://legisquebec.gouv.qc.ca/en/showdoc/cs/P-40.1); [BLG, Ontario and Québec loyalty program rules](https://www.blg.com/en/insights/2017/11/ontario-and-quebec-set-to-update-legal-requirements-on-loyalty-programs); [Legal500, new rules for Quebec merchants](https://www.legal500.com/intelligence/canada/consumer-protection/loyalty-programs-consumer-credit-and-advertising-to-consumers-new-rules-for-quebec-merchants); [CMA guide, loyalty program rules](https://thecma.ca/docs/default-source/default-document-library/CMA-Guide-Loyalty-Program-Rules-for-Marketers.pdf).
- Manitoba: [The Consumer Protection Act (archived text)](https://web2.gov.mb.ca/laws/statutes/archive/c200(2013-12-04)ei.php); [RST Bulletin 028, Discounts, Coupons and Cash Rebates](https://www.gov.mb.ca/finance/taxation/pubs/bulletins/028.pdf); [gift cards by province (secondary)](https://www.trybree.com/post/can-gift-cards-expire-in-canada).
- GST/HST: [CRA interpretation 114083, exchange of rewards points for goods](https://taxinterpretations.com/content/636128); [CRA interpretation 136624, s.181(5)](https://taxinterpretations.com/content/636393); [CRA ruling 182006, rewards program](https://taxinterpretations.com/content/678717); [BLG on the Amex rewards decision](https://www.blg.com/en/insights/2023/08/tax-court-of-canada-denial-of-itcs-on-costs-to-administer-cardholder-rewards-program).
- Saved cards: [Visa stored credential framework](https://www.commerce.uwo.ca/pdf/stored-credential-transaction-framework-vbs-10-may-17.pdf); [Visa Acceptance, credentialed transactions](https://developer.visaacceptance.com/docs/vas/en-us/credentials/developer/vantivcnp/rest/credentials.html); [Mastercard gateway, cardholder- and merchant-initiated payments](https://na-gateway.mastercard.com/api/documentation/integrationGuidelines/gettingStarted/cardHolderMerchantinitiatedPayment.html).
