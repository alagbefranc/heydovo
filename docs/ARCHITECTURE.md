# Hey Dovo — Architecture

## Big picture
```
Customer (RCS / SMS / WhatsApp / iMessage / phone call / Meta Muse)
   │                                   │
Telnyx — one Hey Dovo number           Meta Muse
(RCS + SMS/MMS fallback,               (MCP client)
 WhatsApp, voice assistant)            │
Blooio — iMessage line (D-162,         │
 customers, a second number)           │
   │                                   │
   ▼                                   ▼
messaging-gateway ───────────────  mcp-connector-service
   │  Queue: message.received          │
   ▼                                   ▼
agent-orchestrator (Durable Object per user, tool calling in our code)
   │  model calls → messaging-gateway's relay → Telnyx inference (D-077, D-078)
   │  tools = typed RPC calls over service bindings
   ▼
user · auth-security · vendor · catalogue-quotes · order-booking ·
wallet-payments · delivery · reviews-disputes
   │  events on Cloudflare Queues
   ▼
notification-service · analytics-service · agent-orchestrator (status updates)

Web apps → api-gateway Worker (behind Cloudflare WAF) → services
  secure-pages  (customers, opened from chat links: onboarding, PIN, pay, track)
  vendor-portal (vendors; Supabase Auth + 2FA)
  admin-portal  (staff; Cloudflare Zero Trust Access + Supabase Auth + 2FA) → admin-service

Public website (no API calls; Next.js on Workers through OpenNext, pages rendered per request, D-066)
  website       (www.heydovo.com: landing page, /start entry link, legal pages, security.txt;
                 the apex heydovo.com serves only /l/* and redirects everything else to www)

Every service → Supabase Postgres (Canada), its own schema + role, via Hyperdrive
```

**Providers.** Telnyx carries every SMS, RCS and WhatsApp message and every call on the one number, and runs the conversation's model (D-077); customers' iMessages go through Blooio on a second number (D-162, below):
- Texts: a Telnyx-hosted model (`owned_by: telnyx`) through Telnyx's OpenAI-compatible inference API (`/v2/ai/openai/chat/completions`), reached only through one relay method in messaging-gateway, the only service that holds the Telnyx key; only agent-orchestrator may call it (D-078). Telnyx lists inference regions in the USA, the EU, Australia and the UAE, none in Canada [Q2]. Whether Cloudflare AI Gateway can sit in front of Telnyx inference is [CONFIRM Cloudflare] (D-077); if not, the limits in our code stand alone. No model is approved for production yet (D-073 item 3).
- Calls: a Telnyx voice assistant whose tools are our webhooks (step 21, D-078).
- iMessage (D-162): customers only, on a Blooio iMessage line, a second number beside Telnyx's, behind messaging-gateway's `IMESSAGE_ENABLED`. messaging-gateway is the only service that talks to Blooio, with its own key, through the same `ChannelAdapter`; Blooio's signed webhook brings the line's messages in. Blooio keeps every message on the line, as typed, in the United States, and Apple can ban a line for good (accepted, D-162).
- OpenAI stays only for search embeddings (catalogue-quotes-service).
- The design behind this: docs/design/telnyx-assistant.md (approved, D-078); its questions for Telnyx are Q1 to Q12.

## Services
Each service = one Worker + one Postgres schema + one DB role + its own tests, migrations and Wrangler config.

| # | Service | Owns (data) | Main job |
|---|---------|-------------|----------|
| 0 | api-gateway | none (routing config) | Single entry for web apps: auth checks, rate limits, routing |
| 1 | messaging-gateway | channel config, inbound/outbound message log | Telnyx adapters (RCS/SMS, WhatsApp, voice tool endpoints), webhook verification, secret masking, STOP/START, the model relay (the only Telnyx key), Telnyx settings from the repository, drift check, kill switch (D-075, D-078) |
| 2 | agent-orchestrator | conversation state (DO), prompts, tool registry, agent logs | AI conversation (the model through messaging-gateway's relay), tool calling, confirmation guard, handoff, vendor text commands |
| 3 | user-service | users, addresses, consents, onboarding progress, preferences | Customer accounts, geocoding, consent, privacy requests |
| 4 | auth-security-service | OTP challenges, PIN hashes, secure links, staff roles | OTP, PIN, secure links, staff/vendor auth checks, re-verification |
| 5 | vendor-service | vendors, locations, hours, documents, staff, calendars | Vendor onboarding, verification, availability, candidate lookup (PostGIS) |
| 6 | catalogue-quotes-service | products, services, quotes, ranking weights, synonyms | Search, quotes, vendor ranking |
| 7 | order-booking-service | orders, items, bookings, status history | Order/booking lifecycles; orchestrates payment + delivery |
| 8 | wallet-payments-service | ledger, wallets, holds, payment intents, payouts | The ONLY service that moves money |
| 9 | delivery-service | deliveries, quotes, provider config | Uber Direct (in-house drivers later) behind one interface |
| 10 | notification-service | notification log, preferences, push subscriptions, the email address's sends (alerts, receipts, and the emailed reset code once confirmed, D-076; the address itself is user-service's, D-094 item 1, and required at setup, D-105) | Alerts outside the chat: vendor SMS, email, web push, admin alerts |
| 11 | reviews-disputes-service | reviews, disputes, dispute messages | Ratings, vendor replies, dispute cases and outcomes |
| 12 | mcp-connector-service | linked MCP accounts | Public MCP endpoint for Meta Muse |
| 13 | admin-service | settings, flags, launch regions, audit log, refund approvals | Admin portal backend; never writes other schemas |
| 14 | analytics-service | pseudonymised event warehouse | Metrics and funnels; no personal data in reports |

## Communication rules
- **Sync** (needs an answer now): Workers RPC over service bindings, using typed clients from `packages/sdk`. Schemas from `packages/contracts`.
- **Async** (something happened): publish an event to Cloudflare Queues. Names and payloads are in `packages/contracts` and `docs/CONTRACTS.md`.
- **Envelope** for every event: `{ id, type, version, occurredAt, correlationId, idempotencyKey, actor, data }`. `actor` is `{ kind, id?, via? }`; `via` names the door the action came through (portal, admin_portal, sms, rcs, whatsapp, voice, mcp, system).
- Consumers are idempotent: store processed event ids; repeats are no-ops. Failures retry, then go to a dead-letter queue with an alert.
- Every request and event carries a `correlationId` so one customer action can be traced across services.
- Long, multi-step, retryable processes (order and booking lifecycles, payouts) run in Cloudflare Workflows owned by the responsible service.
- No service reads or writes another service's schema. Each DB role can only reach its own schema.

## Key flows
### Inbound message
Texts follow Telnyx's omnichannel pattern with our code in front (D-077); no assistant is attached to the number for Dovo's conversations.
1. Every text (SMS, RCS, WhatsApp) reaches the messaging profile's webhook. (An iMessage reaches messaging-gateway on Blooio's own webhook instead, checked with Blooio's HMAC signature, not Ed25519; only iMessages from an E.164 sender are taken, D-162.) For a Telnyx text, messaging-gateway verifies the Ed25519 signature, drops stale and duplicate events (Telnyx redelivers; our own outbound receipts are ignored), reads the channel from `data.payload.type`, acks fast and processes the rest async.
2. It masks secrets (PIN/OTP candidates are checked with auth-security, docs/ALGORITHMS.md §15), handles STOP/ARRÊT, START/REPRENDRE and a message that is only CANCEL, END or QUIT where Telnyx or the carriers treat it as an opt-out itself (Dovo, not Telnyx, sends the one reply; HELP/AIDE go to the agent; D-048, D-059, D-078; [Q5]) and stores only the redacted message.
3. Publishes `message.received` → agent-orchestrator routes to the Durable Object for that phone number.
4. The checks that need no model run first, in code, in the design's order (docs/design/telnyx-assistant.md §1): whether the sender is a verified vendor staff number (a routing check only: vendor mode then parses short forms in code and gives other messages to a vendor-mode agent, a model with vendor tools only, docs/CONVERSATION.md §5, D-042), emergency words, the `secret.*` templates, blocks, human takeover.
5. Only where a model would be called, the kill switch is checked: while it is on, no model call and a fixed reply (D-075); what step 4 does still happens.
6. Otherwise the agent builds the prompt from the masked text (instructions, rolling summary, recent turns, untrusted text wrapped as data; never a phone number, internal id, link token, code or secret) and asks the model through messaging-gateway's relay, which fixes the allowed models, the token ceiling and the region in code, enforces the budgets and never logs a prompt or reply in full (D-078). Each tool call the model proposes is validated and run in our code behind its guard, with a cap per turn.
7. Model-written text passes the reply filter (docs/ALGORITHMS.md §23); replies go out as `message.send`.

Until step 8, a greeting-only assistant with no tools is attached to the staging number and reads staging texts unmasked (a staging-only exception, D-075); step 8 detaches and deletes it and the profile's webhook moves to messaging-gateway (D-077).

### Product order (delivery, a saved card)
1. Agent: `catalogue.searchProducts` (ranked, nearest first) → `delivery.quote` → `order.createDraft` (returns summary, totals, summaryHash).
2. Agent sends the summary. The customer agrees in chat; the consent check in code (docs/CONVERSATION.md §3) decides that the yes is for this summary → `order.requestConfirmation`. A chat yes only makes our code text the link (D-074).
3. order-booking asks auth-security for a PIN link bound to orderId + amount + summaryHash → agent texts the link.
4. The secure page shows order-booking's summary again and is the explicit YES (D-074): the user chooses whether to use Dovo Points (the summary updates first), then enters the PIN on secure-pages → `pin.verified` with a one-time approval → order-booking calls `wallet.hold` with that approval, which wallet-payments redeems with auth-security before placing a hold on the chosen saved card (D-089) → order CONFIRMED → `order.confirmed`.
5. Vendor accepts (portal, button or plain text) → `order.accepted` → prepares → `order.ready`. Ready on a delivery order books the courier, so by text it goes through a one-tap link our code texts to the staff phone (D-074).
6. order-booking calls `delivery.book` → `delivery.assigned` → `delivery.picked_up` → `delivery.delivered`. (At launch the courier is booked here, at `order.ready` (D-060); booking at vendor acceptance is a post-launch change, docs/ALGORITHMS.md §11.)
7. The order is fulfilled → order-booking calls `wallet.capture`, which charges the final amount from the card hold (never more than approved; the rest is released, D-089) → ledger splits fee, commission, delivery cost, tax, vendor payable.
8. Agent texts updates at each step (templated, EN/FR).

### Pay-by-link and split payment
Saving a card is optional (D-076, D-089): a customer can always pay by link. No saved card, the PIN blocked, or an order above the post-reset cap → order-booking calls `wallet.createPaymentLink` (with `PAY_LINK_MODE=embedded`, a PaymentIntent with manual capture and our `pay_link` link, D-152) → agent texts the link → our page shows order-booking's summary with Stripe's card form embedded (together the explicit YES, D-074) → Stripe's signed webhook → `payment.succeeded` → order confirmed; captured at fulfilment. Links opened in Checkout mode still go to Stripe Checkout. There is no split payment: above the post-reset cap the whole order goes by link (D-089 item 4). A PIN block never stops paying by link; while Frozen, new link orders still work, though the freeze voids links already open; the chargeback pause blocks ordering itself (D-076, docs/ALGORITHMS.md §18).

### Pickup
Same as delivery up to `order.ready` (no delivery quote). User gets address, map link and a one-time pickup code. Vendor enters the code (portal, or by text: "picked K7P2QX", the one code still typed in chat, checked in code, D-074) → `order.collected` → `order.completed`.

### Service booking (trades)
Triage questions → `catalogue.searchServices` (emergencies rank by fastest arrival) → user picks → `order.createBookingDraft` → summary → a chat yes texts the link → the secure page (PIN, or our summary page then Stripe) is the YES (D-074) → call-out fee held → `booking.confirmed` → on_the_way → started → vendor submits final quote → new summary → user approves (when more funds are needed, a chat yes texts the link and the page is the YES, D-074; whether a final quote within the amount already held also needs the page is [CONFIRM]) → done → capture → payout → review prompt.

### Onboarding
Unknown number → user-service creates a pending user → agent collects language, name, address (geocoded, served-area check) → auth-security creates a setup link → secure page: OTP, terms + privacy acceptance, CASL choice (unticked), PIN set, then a passkey offered first (optional; Face ID or fingerprint, one tap; WebAuthn checked on the secure page, its public key kept by auth-security), and the email, required (D-105; for alerts and receipts; the account is verified once it is saved, confirmed or not; it counts toward a PIN reset only once confirmed from that mailbox, and its codes are sent by notification-service through Cloudflare, never Telnyx) → user-service emits `user.verified` → optionally a card saved to the Vault (D-076, D-079, D-089).
- Every customer creates an account and sets a PIN here, whether or not they save a card (D-089); the PIN also confirms a paid cancellation, unfreezes an account and links Meta Muse (D-079). The passkey or email is offered right after the PIN at this account setup, and the one added here counts as a reset factor at once (D-079). An email counts only once confirmed: one given here counts at once if confirmed within its confirm link's 24 hours, otherwise with the 72 hours (D-081 C15).
- Saving a card is optional: paying by link always works (D-076, D-089). A PIN reset needs the passkey, or else a code emailed to the confirmed email; with neither, support checks identity before PIN-approved card payments work again, and no new PIN is set until then (D-076). Adding or changing either later needs the existing one; with neither, a first one added later needs the current PIN, passes the SIM-change lookup first when it is available, counts for a reset only after 72 hours, and the person is texted at once with a link to cancel it (D-079, D-081 C19; docs/ALGORITHMS.md §7).
- A setup link opened first by someone else: a used setup link opened again shows "Was this you?" with "Not me", which, within 72 hours of setup completing, freezes the account (staff only) and opens a review; after 72 hours the link is dead, and a review never wipes the PIN or factors without the identity check; when setup completes, Dovo texts "Your account is ready. Not you?", whose freeze only staff lift (D-081 C6; D-082 3.1, 3.3, which answered D-081's open points).
- D-076's points are answered by D-081 (C1 to C5: support's check uses the card that paid the customer's most recent completed order, D-091 item 1; the PIN after a support approval is chosen on the same page, a passkey replaces the texted code, a voluntary change uses the current PIN, unfreezing needs the factor); the WebAuthn library waits for the owner's final OK (D-081 B2).

### Voice
Calls to the Hey Dovo number go to a Telnyx voice assistant, which handles speech with a Telnyx model, with our services as its webhook tools (step 21, D-078; docs/design/telnyx-assistant.md §3). It hears the caller before our code does, so calls are the weaker channel.
- messaging-gateway's voice endpoints verify the Ed25519 signature of the start webhook and of every tool call, fail closed and dedupe by signature. Identity comes only from the signed start webhook (`assistant.initialization`: the caller's number, the STIR/SHAKEN verified flag, the call id, the assistant id; it fails closed without our assistant id), never from tool arguments.
- A per-call encrypted token in the tool headers [Q9]; a tool call is accepted only while that signed call is in progress and names our assistant. No tool schema names a person, amount, hash, link, idempotency key, PIN or code; results are statuses, never a link.
- Tool calls go to agent-orchestrator's voice session, with the same guards as texts.
- Callers without full attestation get general answers and "I'll text you" only; customers only at launch; no pickup code by voice (D-078).
- A spoken yes only makes our code text the link; the secure page is the YES (D-073 item 2, D-074). A spoken PIN is not repeated: a no-argument tool makes our code text the change-PIN link (D-075). Never charge on voice alone.
- Recording off; each call's conversation is deleted at Telnyx once our masked copy is stored, and `user.closed` deletes any left (D-078).

### Telnyx settings, drift and the kill switch
- The voice assistant, the messaging profile and the number are defined in the repository; messaging-gateway applies them with the key (D-078). A drift check compares them every 5 minutes with the forbidden settings and the settings that must hold (docs/design/telnyx-assistant.md §3.2); Telnyx's audit log is not polled, since it does not show API changes (D-121). On drift it alerts and re-applies at once: webhook URLs and profile settings always; only re-attaching an assistant waits while the kill switch is on (D-075). A changed tool, start or profile webhook URL is put back and also flips the kill switch (D-078).
- The kill switch (D-075): for texts, a flag in our code (no model call, a fixed reply); for calls, our code detaches the voice assistant and the tool endpoint refuses everything [Q11]. It flips by hand, at the second budget ceiling, or on reply-filter blocks from several different numbers, never from one number (D-075, D-078).

### Meta Muse
mcp-connector-service exposes MCP tools that call the same service APIs, with the same confirmation and PIN rules. Accounts link through OAuth with phone OTP and the customer's PIN (every customer has one, D-079) on our secure page, and PIN or payment links are texted to the owner's phone, never returned to Muse (docs/ALGORITHMS.md §24).

## Storage
- Supabase Postgres (Canada): schema per service, role per service, RLS as defence in depth. PostGIS, pgvector, full-text search (English + French). Through Hyperdrive, query caching is off unless a read path is named as cacheable, and RLS settings are transaction-local (docs/SECURITY.md, Platform).
- R2: product images, repair photos, vendor documents (private; short-lived signed URLs). Cloudflare Images for resizing.
- KV: config and feature-flag cache. Durable Objects: live conversation state.
- Analytics Engine + Logpush: metrics and logs. Sentry: errors.
- Outside our storage: we hold the conversation, masked, in Canada, for 12 months (docs/ALGORITHMS.md §22). Telnyx keeps a record of every text both ways, links and codes included, and sees each model request, outside Canada [Q1, Q2, Q7]; on calls it holds the transcript and tool calls until our code deletes the conversation (D-078). Anyone with access to the shared Telnyx account can read those records (D-073 item 4); D-076 limits what they gain. Blooio keeps every iMessage on the line both ways, as typed, links included, in the United States, readable by anyone who can use the Blooio account (D-162, docs/SECURITY.md "The Blooio account").

## Failure handling
- RCS unavailable for a recipient → Telnyx automatic SMS/MMS fallback. Telnyx outage → queue outbound messages with retries and alert; optional second SMS provider later behind the same adapter interface. Telnyx both carries the messages and runs the model, so one outage stops both.
- Uber Direct down or no coverage → vendor self-delivery if enabled → offer pickup. Uber Direct is the only courier at launch, so this is the whole fallback.
- Model call fails → one retry, the fallback model, then `error.generic` and a person (D-078). A photo when the model cannot read images → a person (D-078). Inbound texts stop arriving → an alarm (D-078).
- Model budget (D-078): per-number limits come first (lower for numbers we have not verified), so a few numbers cannot use up the global budget; at the first global ceiling only unverified numbers get the fixed reply, everyone only at the second (the kill switch).
- Provider webhook retries → dedupe on provider event id.
- Payment retries can never double-charge (idempotency keys + unique ledger keys per order and entry type).
- Feature flags switch off a channel, city, provider or category without a redeploy.

## Environments
`staging` and `prod` (D-053), each with separate Cloudflare resources, Supabase projects, Stripe accounts (test/live) and provider sandboxes; local development runs on each machine, and there is no hosted dev environment. Never use production data outside production.
