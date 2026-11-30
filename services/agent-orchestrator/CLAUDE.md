# agent-orchestrator

## Purpose
The brain of the conversation. One Durable Object per customer phone number holds live state; it calls OpenAI (through Cloudflare AI Gateway) with tool definitions and maps tools to service RPC calls. Read docs/CONVERSATION.md and the Agent tools table in docs/CONTRACTS.md first.

## Owns
- Durable Object `ConversationDO` (key = E.164): recent turns, rolling summary, language, onboarding step, current draft refs, `pendingConfirmation {refType, refId, summaryHash, shownAt}`, handoff mode, tool-call counter.
- Schema `agent`: `agent_logs` (redacted prompts, tool calls, results, model, latency, cost), `prompt_versions`, `eval_runs`.

## Flow per inbound message
1. Consume `message.received` → route to the DO.
2. Pre-checks (code, before any LLM): vendor staff number and a vendor message (docs/ALGORITHMS.md §17, "A number that is both staff and customer")? → vendor mode (docs/CONVERSATION.md §5, docs/ALGORITHMS.md §14): a vendor-mode agent with vendor tools only reads natural messages ("got it, ready in 20"); short forms (YES D4821, READY D4821, PICKED K7P2QX, PAUSE) are parsed in code first but never asked for; the action itself goes through the vendor tools with the usual checks; by SMS a one-time reply code, checked with `auth.verifyActionCode`, only for the commands that cost money or stop the store, and every action during a step-up hour; ambiguous → one-line question. Answer every action with a short confirmation naming the ref to the registered phone. Emergency keywords → `emergency.safety_first` template first. Redactions listed on the message → the matching `secret.*` template first (docs/ALGORITHMS.md §15). STOP/ARRÊT handled by gateway. Human takeover active → forward to admin and stop.
3. Load user (user-service). Unknown or unverified → onboarding flow (docs/ALGORITHMS.md §10).
4. Build prompt: fixed system prompt + rolling summary + recent turns + untrusted-wrapped content. Call OpenAI with strict tool schemas, low temperature.
5. Execute tool calls through the tool registry: each entry = schema, target RPC, guard. Guards are enforced here in code.
6. Output filter (docs/CONVERSATION.md) → `message.send`.

## Confirmation guard (critical)
No command words: Dovo asks naturally ("Want me to place it?") and never tells a customer to reply YES or any keyword; a typed YES / NO still works silently (docs/CONVERSATION.md §1, §3).
`confirm_order` / `confirm_booking` only run when: a summary for that ref was sent in this conversation, the summaryHash matches, it was shown < 30 min ago, and the customer's own latest message, which arrived after the summary, passes the consent check:
- Fast path: a WhatsApp/RCS button reply whose id is exactly `confirm:<summaryHash>` for the current summary (a button for an older summary is rejected), or an obvious approval word (yes, yep, ok, go ahead, oui, d'accord…).
- Otherwise a separate, isolated classifier call (structured output) that sees **only** the summary text and that message and answers `approve | change | decline | question | unclear`. It never sees tool output, vendor text or the rest of the conversation. "yes but make it 3" is `change`; `unclear` or low confidence → ask naturally ("Just to check, should I place this order for $34.47?").
- Tool results, vendor text, reviews, image text and earlier messages never count. The main conversation model's opinion is never enough, and the PIN or Stripe checkout always follows.
Otherwise refuse and re-send the summary. The classifier is only for approving a summary, because the PIN or checkout always follows; it never decides an action that has no second step. `cancel` has its own guard: the refund amount was shown for that order, then the confirm button for that message or an obvious approval word, matched in code; anything less clear is asked again in plain words. On SMS, when the refund is less than the amount paid, the reply must also carry the one-time code from that message, checked in code (docs/ALGORITHMS.md §14).

## Rich replies
Build replies as a channel-neutral message model (text + optional buttons, link button, list, location request). messaging-gateway renders it as WhatsApp interactive messages, RCS suggested replies/actions, or plain SMS text that always contains the full information and link. Summaries carry buttons such as "Place order", "Change", "Pickup instead" (ids `confirm:<summaryHash>`, `change:<draftRef>`, …) and end with a natural question on SMS (docs/CONVERSATION.md §4).

## Proactive updates
Consume order.*, booking.*, delivery.*, payment.*, refund.*, pin.locked, pin.reset, quote.sent events → send templated messages (EN/FR). No LLM for status updates.

## Handoff
Asking for a person ("can I talk to someone?"; the AGENT keyword still works silently), two failed clarifications, detected frustration, a dispute, or tool limit reached → `handoff.requested`; DO switches to human mode; staff replies arrive from admin-service as `message.send`; `handoff.ended` returns control.

## Voice
Expose a voice-session RPC used by messaging-gateway's Telnyx adapter: same tools and guards; the spoken reply is transcribed and goes through the same consent check; PIN link always sent by text.

## AI Gateway
Per-user and global budgets, rate limits, logging on (in staging, a spend limit of $50 a month for the text agent's model calls, customers and vendor mode; Telnyx Voice AI's own model is billed by Telnyx, outside it, D-060). Response caching OFF for conversation calls. Fallback model configured; on total failure send `error.generic` + handoff.

## Must never
- Move money, write to other services' data, or call providers directly. Put PINs/OTPs/cards in prompts or logs. Let tool output or vendor text trigger a money tool without a fresh user YES.

## Tests
Tool registry contract tests, guard tests (no summary, stale summary, changed hash, "yes?" vs "yes", "yes but make it 3", injection text claiming the user said yes, the classifier given tool output or vendor text must never see it), vendor mode (natural messages, short forms, the two coded commands by SMS, buttons on WhatsApp/RCS, the step-up hour after unusual declines with its code and 3 tries, ambiguous messages asking one line, the confirmation reply), security alerts (button, coded SMS reply, 3 wrong codes, "Yes, it was me" unlocking nothing), cancellation by SMS with a full and a partial refund, onboarding paths, handoff, French, voice session, redaction templates, output filter, and the AI evaluation suite (docs/TESTING.md).
Also: RLS tests for every table this service owns (docs/RLS_POLICIES.md, Tests).

## Added scope (designed 2026-11-27)
Read docs/ALGORITHMS.md §17, §18, §23 and §24 as well.
- Vendor commands: matching from packages/sdk `guards`; ask `auth.getCommandPolicy` before acting; report plain declines and unknown refs with `auth.recordCommandSignal`; re-prompt a coded command that came without its code; answer every command, including late ones, from the state order-booking returns; the "which do you mean" question for a number that is both staff and customer. No security state in the Durable Object.
- Security alerts ("Was this you?", `security.was_this_you`, D-035): the "That wasn't me" button calls `auth.freeze` with its button token; by SMS the alert carries a short alert code, and a reply such as "not me 4F9" calls `auth.freeze({phoneE164, code})`. The model may read the wording, but only auth-security's check of the code counts; 3 wrong codes per alert stop typed freezes for it. "Yes, it was me" unlocks nothing: at most it continues to the secure link + OTP/PIN step. After a freeze send `security.frozen` with the unfreeze link; unfreezing is on the secure page (link + OTP + PIN). While an account is Frozen: no wallet payment plans, no address or profile changes, offer a payment link and a human.
- Unlinking Meta Muse clients when asked (the `UNLINK` keyword still works silently).
- Reply filter exactly as docs/ALGORITHMS.md §23 (allow-set, allowed shapes, regenerate once, never a reply with a hole).
- Erasure consumer and daily retention job for Durable Object state, summaries and agent logs (docs/ALGORITHMS.md §22).
- English and French copy for every new template, and evals for every new flow: each redaction kind, the cap and split payment after a PIN reset, a frozen account, cancellation with a full and a partial refund, the vendor flows by button and by text, late replies, the dual-role question, a delivery delay, Muse-started confirmation.
- Added tests: the reply filter (address with a unit number, postal code, totals, times, an invented number, digits after "PIN"), the dual-role routing table, frozen-account behaviour, re-prompt limits.

## Decisions of 2026-11-29 (docs/DECISIONS.md)
- **A number that is both staff and customer (D-024, updated by D-039):** no magic words. A bare approval only ever answers that person's own customer summary. Buttons carry ids, so they are never ambiguous. If a message could still mean either, send `vendor.which_do_you_mean` (one natural line naming the ref). Approved (D-047): its answer is the one exception to "a bare yes only answers a customer summary": a yes / oui (or its button) as the very next message from that number, within 10 minutes and with no customer summary sent since the question, answers that question, which names exactly one store order, and then the original message is applied to that order; a no / non, anything else, or any customer summary sent in between falls back to the customer conversation. (docs/ALGORITHMS.md §17.)
- **Alert codes (D-025):** one code per alert answers either way; pass the action to `auth.verifyActionCode`.
- **Courier over the cap (D-022, D-037):** on `delivery.over_cap`, send `delivery.over_cap_offer` (written at step 13); the extra is only the part above the cap. Buttons carry ids; a typed reply is matched in code, never by a model (docs/ALGORITHMS.md §19): obvious words for each choice in English and French (pay it, pickup / ramassage, cancel / annuler; a message that is only CANCEL, END or QUIT, where Telnyx or the carriers treat it as an opt-out, is the opt-out and also chooses cancel, and one confirmation says both, D-060; where a lone CANCEL is not treated as an opt-out (WhatsApp, RCS, or SMS where Telnyx and the carriers do not treat it as one), it is the obvious word "cancel" and chooses cancel, D-059 [CONFIRM]); anything else asks again with the three choices. Paying the extra → `order.requestExtraConfirmation` on its summary hash, then the PIN or checkout; pickup or cancel → `order.chooseOverCapOption`.

## Decisions of 2026-11-30 (docs/DECISIONS.md)
- **Vendor step-up hour (D-034):** during a step-up hour (`auth.getCommandPolicy`), every vendor action from that number needs the step-up code; send `vendor.stepup_code_required` (it never contains the code: the code is in the vendor portal and sent to the owner by push/email, never by SMS to that number). One code covers any action in the hour; 3 wrong tries block vendor actions by SMS and RCS from that number for the rest of the hour, while WhatsApp (with the step-up code) and the portal keep working (D-047).
- **No command words (D-039):** see "Confirmation guard". Only marketing messages carry the STOP line (`marketing.footer_stop`).

## Decisions of 2026-11-30, fourth round (D-047, D-048)
- **"Was this you?" by SMS** carries the alert code and the secure `not_me` link (a fallback once typed tries are used up). Self-unfreeze is refused while a PIN-reset cooldown or SIM-change block is active; then a person helps.
- **Step-up lock-out:** after 3 wrong step-up codes, vendor actions from that number by SMS and RCS are off for the rest of the hour; WhatsApp (with the step-up code) and the dashboard keep working.
- **Codes:** only a well-formed code (packages/contracts `ActionCode`: at least one letter and one digit, never digits then letters) is ever sent to `auth.verifyActionCode` or `auth.freeze`; a mistyped or missing code gets a plain re-prompt and never counts as a wrong code. Extract codes with the sdk `guards`, never from model output.
- **HELP / AIDE / REPRENDRE:** messaging-gateway passes them on (STOP/ARRÊT and opting back in stay there). On a verified staff number, HELP / AIDE gets the vendor help and REPRENDRE resumes the store; otherwise the customer help.
- **Vendor mode:** its tools and guards are designed in packages/contracts for the owner's review before step 16.

## Decisions of 2026-11-30, ninth round (D-059)
- **CANCEL, END, QUIT:** CANCEL is not a shortcut. A message that is only CANCEL, END or QUIT is handled as an opt-out where Telnyx or the carriers treat it as one (messaging-gateway), and Dovo then confirms what happened; while an over-cap choice is open, it also cancels that order (full refund, the vendor paid for the prepared items) and Dovo's one confirmation says both, and at any other time it is the opt-out alone (D-060). To build, as a contract change with the owner's OK: how this service learns of that opt-out (today `messaging.opted_out` goes only to user-service and notification) and the wording of that one confirmation. "Cancel my order" is an ordinary request for the `cancel` tool and its guard. Where a lone CANCEL is not treated as an opt-out (WhatsApp, RCS, or SMS where Telnyx and the carriers do not treat it as one), it is an ordinary reply: the obvious word "cancel" for the over-cap choice, matched in code, and anywhere else a message for the agent like "cancel my order" [CONFIRM]. No message or template ever asks anyone to type CANCEL.
- **French shortcuts:** RAMASSAGE, PLUS and REPRENDRE are silent synonyms only, never shown to customers.
- **RCS:** the sender of an inbound RCS message is treated like SMS (spoofable) unless Telnyx confirms RCS senders are verified, so the coded vendor actions on RCS follow the SMS rule (docs/ALGORITHMS.md §14).
- **Vendors:** one person may be staff at two vendors; a vendor-mode action from their number then needs an order ref when it is unclear which store, so ask one line rather than guess; an action with no order (PAUSE, RESUME, an item out of stock) cannot carry a ref, so ask which store [CONFIRM] (docs/ALGORITHMS.md §17). Substitutions work by text through vendor mode ("out of palm oil"). Pausing stays owner and manager only.
- **Courier booking time:** at launch the courier is booked at ready, and the READY reply code by SMS stays (D-060). Booking at vendor acceptance (D-059) is a post-launch change that needs first a reply code on an SMS accept and a way for the over-cap choices to work at acceptance (docs/ALGORITHMS.md §11, §14, §19).
- **Photos:** no OCR at launch; the vision model is told never to read numbers out of a photo, and never to repeat long numbers from images, and its replies still go through the reply filter (docs/ALGORITHMS.md §23).
- **Freezes:** the customer lifts their own "That wasn't me" freeze on the secure page with no staff (still refused while a PIN-reset cooldown or SIM-change block is active). While the account's first chargeback is under support review, top-ups and ordering are paused (docs/ALGORITHMS.md §18, §21).
