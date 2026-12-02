# apps/secure-pages

## Purpose
The short web pages customers (and, for the one-tap action page, vendor staff) open from links Dovo texts. PINs and one-time codes are entered here (or in the dashboard), never in chat, and a page here is the explicit YES for every charge (D-074, D-075). Mobile-first, fast, branded, accessible, English/French. Next.js on Cloudflare Workers, Astryx components themed via `packages/ui`.

## Routes
`/l/[token]` resolves the link (auth-security `resolveLink`) and renders by purpose:
- **Setup** (onboarding): OTP → accept Terms + Privacy (links to legal pages) → marketing choice (unticked) → create PIN (twice) → offer a passkey (Face ID or fingerprint, one tap; optional, D-076) → optional email → done → return to chat. The passkey is offered right after the PIN is chosen; the email counts as a reset factor only once the person confirms it from that mailbox. With the wallet optional, whether the PIN (and so the passkey) belongs here or only to people who choose a wallet is open [CONFIRM, D-076].
- **PIN approve**: order summary from order-booking + amount → PinPad → Next → success → return to chat; wrong PIN shows attempts left; locked shows reset path. This page is the explicit YES for a wallet order on every channel (D-074): a "yes" in chat or on a call only makes Dovo text the link.
- **PIN reset** (D-076): the SIM-change check runs first (auth-security) → OTP and a second factor that never goes through Telnyx: the passkey saved at setup, checked here (WebAuthn), or without one a code emailed to the confirmed email → new PIN twice → notice that wallet spending is limited for 24 hours (pay-by-link still works). With neither factor, the page says support will check the person's identity first; no new PIN is set until then and the old PIN stays. Whether the texted OTP is still asked when a passkey passes is open (proposed: no; with an email code it stays) [CONFIRM, D-076].
- **Top-up**: amount chips ($25/$50/$100/custom) → Stripe Checkout.
- **Pay link**: our summary page (the summary from order-booking; this page and then Stripe's checkout are the YES for a payment-link order, D-074) → Stripe Checkout (card, Apple Pay, Google Pay [CONFIRM Stripe settings]). The wallet is optional, so this always works: a locked wallet never stops it, and while Frozen, new link orders still work (a freeze voids links already open); the chargeback pause blocks ordering (D-076, docs/ALGORITHMS.md §18).
- **Track**: read-only order status timeline and courier ETA. Never the pickup code (it is sent only in the chat message) or anything else that would let someone collect the order.
- **Privacy request**: access/correct/delete/portability form.
- Legal pages (`/terms`, `/privacy`, `/refunds`, `/vendor-terms`, EN/FR) live in `apps/website` at `www.heydovo.com`. Link to them; do not copy them here.

## Components
BrandHeader, OrderSummaryCard, AmountDisplay, PinPad, OtpInput, ConsentCheckbox, ProgressSteps, AddressConfirm, StatusTimeline, SuccessReturnToChat, ErrorState, ExpiredLinkState, LockedState, LanguageToggle.

## Rules
- This app owns `heydovo.com/l/*` and is the only thing that serves HTML on the apex host; the public website is on `www.heydovo.com`, a separate browser origin. Keep pages and assets under `/l/` (for example Next.js `basePath: '/l'`).
- No cookies and no web storage: the link token is the only credential. Responses send `Cache-Control: no-store, no-transform`. The CSP is set by this Worker, never by a hostname-wide rule. Never register a service worker.
- Token only in the path; never put PII in URLs or analytics. Referrer-Policy no-referrer.
- PinPad: `type="password"` + `inputmode="numeric"`, no autofill/autocomplete, no keystroke logging, masked, 44px+ touch targets, screen-reader labels.
- Turnstile on every POST. Strict CSP (self, Stripe, Turnstile only). No third-party analytics scripts.
- Opening a vendor action link changes nothing: the action is a POST from the page's one button, behind Turnstile (D-075).
- Passkeys (D-076): created and checked with the browser's WebAuthn API on these pages; only the public key is sent, to auth-security through api-gateway. The WebAuthn library is a new dependency, asked first at step 14 (with auth-security at step 6).
- Return-to-chat deep links back to the channel recorded on the link: RCS/SMS (`sms:` with our number or the RCS agent deep link) or WhatsApp (`https://wa.me/<number>`).
- All calls through api-gateway.

## Tests
Playwright for every route on mobile + desktop (WebKit, Chromium, Firefox), EN/FR, axe AA, expired/used/tampered tokens, PIN errors/lockout, Stripe test-mode flows, CSP violations = test failure.

## Added scope (designed 2026-11-27)
- New link purposes (docs/ALGORITHMS.md §18, §24): **Not me** (one button that freezes the account or the staff phone, then what happens next), **Muse link** (OTP → wallet PIN → what the client may do → done), **Clients** (list linked clients, unlink).
- PIN approve for an order started from Meta Muse shows the full summary and an explicit Approve step before the PinPad: this page is where the YES happens.
- A Frozen account sees a clear state on every page, with how to reach support.
- Added tests: the PIN reset page shows the 24-hour notice; the tracking page never shows a pickup code, for any order type or state; the not-me link works once and expires; Muse linking is refused under each block; unlinking revokes at once.

## Decisions of 2026-12-02 (docs/DECISIONS.md, D-074 to D-076; built at step 14)
New pages, each with its own link purpose from auth-security (a contract change, asked first: docs/CONTRACTS.md, "Changes for D-074 to D-078"):
- **Vendor one-tap action** (D-074, D-075): for ready on a delivery order (it books a courier) and pausing a store. The page names the store, the order ref and the action ("Mark D4821 ready") and has one button behind Turnstile; opening the link does nothing. One use, only that order and action, valid until the order moves on; a pause link is bound to that store's pause and is short-lived. It shows no customer phone number. After the tap: what happened, or why nothing did (already done, expired, the order moved on).
- **Paid cancellation** (D-074): a cancellation that costs the customer money (the refund is less than they paid). Shows the order, what is refunded and what is not, and one confirm button. A free cancellation (full refund) stays in chat (D-075).
- **Over-cap choice** (D-074, docs/ALGORITHMS.md §19): shows the delivery fee shown before, the extra (only the part above the cap) and the three choices: pay the extra (then the PIN or checkout), switch to pickup, or cancel with a full refund.
- **Passkey registration and check** (D-076): one tap on the setup page after the PIN; the check on the PIN reset page (above).
- The pages for paid cancellation and the over-cap choice reach order-booking through api-gateway with the link's verified user and ref; the vendor action page reaches order-booking (`markReady`) or vendor-service (`pauseLocation`) with a vendor actor built from the link (which `actor.via` it records is [CONFIRM]). The amounts and summary these pages show come from order-booking, never from the conversation; which service asks for each link is [CONFIRM] (services/auth-security-service/CLAUDE.md). These web-facing routes are new contract changes [CONFIRM at step 14: the design's step table lists none for order-booking].
- Added tests: each new page works once, expires, refuses a tampered or reused token and a missing Turnstile; opening a vendor action link does nothing until the button is tapped; a vendor action link for an order that has moved on is refused; the pay-link page shows the summary before Stripe; the PIN reset page with a passkey, with an emailed code, and with neither (no PIN set, support message); passkey registration sends only the public key.
