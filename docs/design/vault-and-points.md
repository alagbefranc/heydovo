# The Vault and Dovo Points (replacing the prepaid wallet)

Status: approved by the owner, 2026-12-02 (docs/DECISIONS.md D-089). Built at step 12 (wallet-payments-service) and step 14 (the secure pages), with auth-security's part in step 6's remaining work.

## Why

The owner does not want Hey Dovo to hold customers' money ("i dont want to hold any customers money"). A prepaid wallet holds customer funds for later spending, which can make Hey Dovo a payment service provider under Canada's Retail Payment Activities Act (registration with the Bank of Canada, safeguarding) and bring FINTRAC and provincial gift-card rules (docs/design/stripe-plan.md). Calling the balance "points" does not change that if customers buy them: the law looks at what happens, not the name.

What the wallet gave customers is kept: paying an order with a PIN on our page, without typing a card each time. What it cost is dropped: a balance, top-ups, closing a wallet, and holding money.

## Goals, non-goals, anti-goals

- **Goals:** never hold a customer's money; keep the one-PIN payment; let a customer see, add and remove saved cards; give customers a reward (Dovo Points) that can never bankrupt Hey Dovo.
- **Non-goals:** points bought with money; points paid out as cash or moved between people; a balance of any kind.
- **Anti-goals:** anything that makes Hey Dovo hold, owe or move customer money other than charging for an order and refunding it; a reward that costs more on an order than that order earned Hey Dovo.

## Approaches considered

1. **Keep the prepaid wallet** (today's design): fast payment and a balance, but Hey Dovo holds customer money: the RPAA question, safeguarding, gift-card rules, wallet closing and refunds to balance. Rejected by the owner.
2. **Points bought with money (1 point = $1):** the same as the wallet under another name, plus gift-card rules on expiry. Rejected: still holds customer money.
3. **The Vault (saved cards) plus earned Dovo Points (chosen):** Stripe stores the cards; the PIN approval places a hold on the card for that order and the final amount is charged when the order is fulfilled; points are only earned, as a loyalty reward, and spent as a discount. Hey Dovo never holds a balance.

## The Vault

**What it is:** the customer's saved ways to pay, kept by Stripe. Hey Dovo keeps only Stripe's references (customer id, payment method ids) and what can be shown: brand, last 4 digits, expiry month and year, and which card is the default. Never a card number.

**What the customer sees and does** (a secure page, opened from a link Dovo texts when asked, for example "show my vault"):

```
 Your Vault
 ─────────────────────────────
 ● Visa •••• 4242   08/28   default
   Mastercard •••• 5100   11/27   make default · remove
 [ Add a card ]
 ─────────────────────────────
 Dovo Points: 7   (2 arriving on Dec 9)
```

- see their saved cards (brand, last 4, expiry) and which is the default;
- add a card (Stripe's secure form inside our page; Apple Pay saved the same way where Stripe and Apple allow it);
- remove a card; make another card the default;
- see their Dovo Points: the balance, and points still arriving.

**Protection:** opening the Vault, and adding, removing or changing the default card, each need the customer's PIN on that page (the PIN rules of docs/ALGORITHMS.md §7, lockout included). Someone holding the phone, or reading the texted link in the shared Telnyx account (D-073 item 4), cannot add their own card or remove the customer's.

**When the Vault is read-only** (our call): during a freeze or the 24 hours after a PIN reset, the customer can see the Vault but cannot add, remove or change the default card. During a SIM-change block, or a reset after 90+ days without activity that still waits for support's identity check, it stays closed, opening included, since its cards are the likely answers to that check (D-156 items 14 and 15). During a PIN lock it stays closed until the PIN is reset, since opening it needs the PIN (D-156 item 6). Someone who has just reset the PIN therefore cannot put in their own card or take out the owner's.

## Paying for an order

1. Dovo shows the order summary; the customer says yes; Dovo texts the secure link (the explicit YES stays the page, D-074).
2. The page shows the summary and "Paying with Visa •••• 4242 · change". Choosing another saved card, or entering a new one, applies to this order only and does not change the default (our call). A new card entered here is saved to the Vault only if the customer ticks "save", and never while the Vault is read-only.
3. **Points are applied before the PIN** (our call): if the customer chooses "use points", the page shows the updated summary first, so the PIN approves the final price. The approval carries the points used alongside the summary and amount (D-005), and the payment service applies them; rule 8 (summary shown, explicit YES, PIN) holds.
4. The customer enters the PIN. On success, wallet-payments-service places a **hold on the chosen card for the order total** (a Stripe PaymentIntent with manual capture, on the platform's account, separate charges and transfers, docs/design/stripe-plan.md). If the bank asks for an extra check (3-D Secure), it shows on the same page.
5. **The final amount is charged when the order is fulfilled** (the store hands it over, the courier delivers, or the trades job is done). Substitutions, out-of-stock items and a lower courier fee simply reduce what is charged; the difference is never taken. A cancelled order releases the hold and costs nothing. Anything above the approved total still needs a new summary and the customer's consent (D-022, D-037).
6. **Card holds last about 7 days.** A trades booking further out charges the saved card when the job is done, under the customer's agreement given with the PIN at booking (Stripe's off-session charge for a saved card).
7. Vendors are paid weekly by transfer (§13).

**Without a saved card:** pay by link (Stripe Checkout, Apple Pay) stays available to everyone, as today (D-076).

**What carries over from the wallet's protections:** the PIN (5 wrong tries locks it); a PIN reset needs a passkey or an emailed code (D-076, D-081); a "That wasn't me" freeze stops PIN-approved charges; the one-time approval the payment service redeems before placing the hold (D-005) stays.

**The post-reset cap** ($50 for 24 hours, D-004) now limits card holds approved by PIN, so a phone thief who resets the PIN cannot empty a saved card. **An order above the cap in those 24 hours goes entirely by payment link** (owner's choice): the saved card cannot be used by PIN above $50 until the 24 hours pass.

**Refunds** go back to the card (or Apple Pay) that paid, through Stripe. A refund is never turned into a balance.

## Dovo Points

**What they are:** a loyalty reward Hey Dovo funds. Never bought, never cash, never moved between people. 1 point = $1 off an order.

**The margin they come out of** (an example $40 grocery order, delivered): service fee $2.50 + commission 5% = about $4.50; Stripe's card fee, paid by the platform as merchant of record, about $1.65; texting, the AI model and running costs, very roughly $0.20 to $0.40. What is left is about $2.50 to $2.65 an order. The rules below keep points a small slice of that.

**Earning:**
- 1 point for every $100 of products or services ordered, counted on the pre-tax subtotal (fees, tax, tips and delivery excluded), with progress carried between orders: about 1% back.
- Welcome: 2 points after the customer's second completed order.
- Referral: 3 points to each person, after the friend's second completed order; at most 5 referrals a year per customer. **How a referral is recorded** (our call): each customer has a short referral code shown in their Vault; a new customer gives it to Dovo during sign-up. A code from an account on the same phone, or a phone that has had an account before, earns nothing.
- Points arrive 7 days after the order completes (the same buffer as vendor payouts, §13). An order refunded or charged back takes its points back; points not yet arrived are cancelled first. If they were already spent, the balance may go below zero and later earnings fill it back (our call); nothing is ever collected in money.

**Spending:**
- At most 3 points per order, and never more than that order's service fee plus commission, so a points discount never costs more than the order earned.
- Points never pay for tax, tips or the courier's delivery fee.
- The customer chooses on the payment page whether to use points, before the PIN (see "Paying for an order").

**Points spent on an order that is refunded** (owner's choice): on a full refund the spent points come back as points and the card gets back only what it paid. On a partial refund the card gets back the item's price minus its share of the points discount, and that share comes back as points. A points discount never turns into money on a card.

**Limits:**
- Points expire only after 12 months without a completed order, with a text at least 60 days before; any completed order keeps them (owner, 2026-12-02, D-089 item 7). Oldest points are spent first.
- A monthly points budget in admin settings (our call on how it counts): points count against it when they arrive; points taken back free budget again. Once it is used up, orders that month earn nothing, and Dovo says so when the order completes; points already earned stay.
- One account per verified phone (onboarding); no points for an account under a freeze or fraud review.

## What this changes in the existing design

Removed: the wallet balance, top-ups (`topup` links, `createTopUpLink`), wallet holds as stored value (a `user_hold` in the ledger becomes a card hold at Stripe), closing a wallet and its refund-to-original-charges rule, refunds to balance, the `close_wallet` staff approval (D-088 item 2 then covers only `chargeback_evidence`), low-balance messages and split payments between balance and link. Changed: "wallet spending" becomes "a PIN-approved card charge" wherever the PIN, the post-reset cap, freezes and approvals refer to it; the agent tools `get_balance` and `create_topup_link` become "show my Vault" (a link) and a points balance. Added: the Vault page and its link purpose; saved-card methods in wallet-payments-service (Stripe Customer and SetupIntent, charge a saved PaymentMethod for one order); the points ledger and rules. Kept: pay by link, the PIN and every protection around it, weekly vendor transfers.

## Decided by the owner

- No customer money held; no prepaid wallet; points never bought.
- The Vault: see saved cards, add another card; remove a card; the PIN for opening and changing it; a default card, switchable on the payment page.
- Dovo Points: the earning, spending and limit rules above ("approve ... also the dovo point suggestion", 2026-12-02).
- A hold at the PIN and the charge when the order is fulfilled; trades bookings past the hold window charged at the job's end under the agreement given at booking.
- Spent points on a refunded order come back as points; the card gets back only the cash part.
- Above the post-reset cap, the whole order goes by payment link.

Marked "our call" in the text: the Vault being read-only during a freeze or the 24 hours after a reset (closed during a lock, D-156 item 6, and during a SIM-change block or a long-inactive reset, D-156 items 14 and 15); points applied before the PIN; a card chosen on the payment page being for that order only, and saving a new one needing a tick; referral codes; a points balance going below zero after a clawback; how the monthly budget counts. The owner may change any of them.

## Left to the builder, or to confirm

- [CONFIRM lawyer] the points programme's terms and Quebec's rules on points expiring; that earned-only points are not a prepaid payment product; the Vault's privacy wording (Stripe stores the card); the wording of the agreement for charging a saved card at the end of a trades job.
- [CONFIRM accountant] how a points discount is taxed (a discount the platform funds reduces the taxable price or not) and how it shows on the receipt.
- The Stripe details (charging a saved card for one order with the customer present on our page; Apple Pay saved where supported) per docs/design/stripe-plan.md and Stripe's docs at step 12.
- The exact monthly points budget amount (admin settings; the owner sets it).
