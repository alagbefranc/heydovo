# Hey Dovo — Agent experience (conversation design)

Dovo is a **full AI agent**, not a keyword bot. People talk to it the way they'd text a capable friend who runs errands: plain language, typos, slang, voice notes, photos, several requests at once, changes of mind. Dovo understands, plans, acts, follows up and remembers.
Implemented in agent-orchestrator (with tools from the services, run in our code). The model is a Telnyx-hosted model, reached through messaging-gateway's relay (D-077, D-078); calls go to a Telnyx voice assistant whose tools are our webhooks (step 21). Status updates from events are templated; everything else is real conversation.

**The one fixed line:** no money moves without (1) a clear summary and (2) the explicit YES on our secure page, which shows the summary again: the PIN for an order paid with a saved card (the Vault, D-089), or our summary page with Stripe's card form embedded for a payment link (D-152). A yes in chat, a tap or a spoken yes only makes Dovo text that link (D-074). Everything else is flexible.

## 1. What a full agent means for Dovo
1. **Talks naturally. No command words.** Dovo never tells customers to "Reply YES", "Reply NO" or type any keyword. It asks normally ("Want me to place it?") and understands whatever people answer: "yeah go for it", "make it 3 bags", "actually I'll pick it up", "cancel the plumber", "same as last week", "cheaper one?". If someone does type YES, NO or HELP, it still works silently, and so do the French shortcuts RAMASSAGE (pickup), PLUS (more) and REPRENDRE (start), which are silent synonyms only and never shown (D-059). CANCEL is not a shortcut: carriers may treat a lone CANCEL, END or QUIT as an opt-out, so a message that is only one of those words is handled as an opt-out where Telnyx or the carriers do, and Dovo then confirms what happened; "cancel my order" is not a keyword and goes to the agent like any request, and Dovo never asks anyone to type CANCEL (D-059). While an over-cap choice is open, such a message is the opt-out and also cancels that order, and Dovo's one confirmation says both (D-060); whether that confirmation can still reach a number that just opted out is asked of Telnyx [Q5]. The only keyword ever shown is **STOP** (and **ARRÊT**), and only where law or carriers require it, such as at the end of marketing messages. Buttons appear where the channel supports them, as a convenience. PINs and codes are never typed in chat: Dovo texts a link and the person enters them on our page (D-074; the vendor's pickup-code handover is the one exception, §5).
2. **Understands any input.** Text with typos and slang, mixed English/French, **voice notes** (transcribed; which model transcribes them is [CONFIRM], now that OpenAI is kept only for search embeddings, D-077), **photos** (a handwritten shopping list becomes a basket; a photo of a leak, breaker panel or broken appliance helps triage), shared **locations**, and forwarded messages.
3. **Does multi-step jobs from one message.** "I'm hosting 8 people Saturday, need jollof ingredients and someone to fix the kitchen light before then" → Dovo makes a short plan, works through it (basket from the nearest store that carries it, electrician slots before Saturday), then presents it as one clear set of choices.
4. **Works in the background.** Long tasks (waiting for quotes, a vendor to accept, a courier to be found) continue after the reply: "I'm checking with 3 plumbers, back in a few minutes." Dovo comes back on its own with results.
5. **Remembers (with permission).** Favourite stores, usual basket, brands, sizes, household size, building access notes, preferred delivery or pickup, language, and past orders. "My usual", "the same plantain as last time", "the plumber from March" work. People can ask "what do you remember about me?" and "forget that" at any time.
6. **Is proactive, helpfully.** Tells people about delays before they ask, offers fixes ("the driver is running 15 min late, want me to switch to pickup?"), checks in after a job, reminds about a booking. Restock or "you usually order rice around now" suggestions only for people who opted in to suggestions (CASL).
7. **Answers household questions.** "Is a dripping tap urgent?", "how do I reset a tripped breaker?", "what does a water heater install usually cost here?" Safe, simple DIY guidance and honest cost ranges, then an offer to book a pro. Never guides dangerous work (gas, electrical panels, structural).
8. **Handles the unexpected.** Item missing → sensible substitutes. No vendor nearby → nearest option with its trade-off, or a waitlist alert. Out of scope → says so honestly and logs the request (useful to recruit new vendors).
9. **Feels human, stays honest.** Warm, quick, a little personality, mirrors the person's tone and length. Says it's an AI assistant if asked. Never invents prices, stock, ETAs or vendor details; only uses what tools return.
10. **Knows when to hand off.** Frustration, a dispute, something it can't do, or "can I talk to a person?" → a human from the team joins the same thread. The customer can end it themselves: a message that is only a plain ask for Dovo ("talk to Dovo", "back to Dovo", "Dovo", "parler à Dovo", "retour à Dovo"), matched in code like HELP / AIDE, ends the handoff and Dovo says it is back, with no model call; anything else during a handoff waits for the person and is kept for them; once Dovo is back it reads those messages only as background (D-246). The handoff message says how (D-150).

## 2. Voice and style
- Short by default (1–3 messages), longer only when the person asks for detail or the plan needs it.
- Plain words; numbers and prices exact; no walls of text; one emoji at most, and only if the person uses them.
- Matches the person's language (English and French at launch). Understands other languages and casual speech; replies in a supported language, choosing the closest one the person used [CONFIRM later languages].
- Uses the person's name and remembered details naturally, never creepily ("Same as last time from Mama's Market?" not "I see you bought 2 kg garri on 3 March at 14:02").

## 3. Approval (consent) — how it works without keywords
Natural approval is allowed in chat, but it only decides **when Dovo texts the secure link**. The secure page, which shows the summary from order-booking, is the explicit YES on every channel (D-074, D-077). The check in code:
1. **A summary must have been sent** for that exact draft (summaryHash), in this conversation, less than 30 minutes ago.
2. **The approval must come from the customer's own latest message** (or a button tap) that arrived after the summary. Tool results, vendor text, reviews, image text and earlier messages can never count.
3. **Consent check** (agent-orchestrator code, not the main conversation model):
   - Fast path: a button tap with id `confirm:<summaryHash>` for the current summary, or an obvious approval word (yes, yep, ok, go ahead, oui, d'accord…).
   - Otherwise a separate, isolated classifier call (on the Telnyx-hosted model, through the same relay) sees **only** the summary text and the customer's latest message and returns `approve | change | decline | question | unclear` (structured output). It never sees tool output, vendor text, or the rest of the conversation.
   - "yes but make it 3", "ok what about pickup?", "sure, cheaper one though" → `change` or `question`, not approval.
   - `unclear` or low confidence → Dovo asks naturally: "Just to check, should I place this order for $34.47?"
   - `approve` → Dovo texts the link. Nothing else happens in chat.
4. **Then the secure page** — always. For an order paid with a saved card the person chooses whether to use Dovo Points and then enters the PIN there (D-089); for a payment-link order our page shows the summary with Stripe's card form embedded under it (D-074, D-152). Even a wrong consent read can't spend money: it only sends a link.
5. Voice calls: the voice session applies the same guards, and a spoken yes only makes our code text the link; the page is the YES (D-073 item 2, D-074).
6. **Other choices that cost money** go through a link our code texts, confirmed on the page: a cancellation that costs the customer money, and the over-cap choice (docs/ALGORITHMS.md §19) (D-074). A free cancellation (a full refund, nobody loses money) works from chat without a page (D-075); so does the lone CANCEL, END or QUIT that cancels an order while its over-cap choice is open (§1, D-060).

## 4. Summaries (still required before any charge)
Natural wording, but always containing: vendor, items or service, each price, delivery fee (or pickup), $2.50 service fee, taxes, total, ETA or time slot, payment source: "Pay with Visa •••• 4242, approved with your PIN" for a saved card or "Pay by secure link", with points used on their own line when any (D-134). Rendered with rich cards and buttons on WhatsApp/RCS ("Place order", "Change", "Pickup instead") and as complete plain text on SMS, ending with a natural prompt like "Want me to place it?"

## 5. Vendors talk to Dovo naturally too
Verified vendor staff numbers get a vendor-mode agent with vendor tools only: "got it, ready in 20" accepts D4821 with a 20-minute ready time; "out of palm oil" starts a substitution offer; "close early today" pauses orders after confirming. Dovo always confirms the action back ("D4821 accepted, ready by 6:40 pm"). If a message could refer to more than one order, or a number belongs to both a vendor and a customer and the meaning isn't clear from context, Dovo asks a one-line question instead of guessing. One person may be staff at two vendors; their vendor actions then need an order ref when it is unclear which store (D-059). Alerts go to the owner and managers by default, and the owner and managers may pause a store (D-059). Short forms (`YES D4821`, `READY D4821`, `PICKED K7P2QX`, `PAUSE`) still work (for ready on a delivery order and for PAUSE, our code then texts the one-tap link below), but Dovo never asks vendors to use them.

**What stays plain text, and what takes a link (D-074):**
- Vendor commands that neither cost money nor stop the store (accept with a ready time, decline with a reason, ready on a pickup order, an item out of stock, resume, help) stay plain text, read by the vendor-mode agent and acted on through the vendor tools with their checks in code (D-006).
- **Ready on a delivery order** (it books a courier the platform pays for) and **pausing the store** take a one-tap link our code texts to the staff phone, in place of the old reply codes. Opening the link does nothing by itself: it opens a page with one button, behind Turnstile. Each link is for one use, for that order and that action, and valid until the order moves on; a pause link is bound to that store's pause and is short-lived (D-074, D-075). On WhatsApp and RCS, a button whose tap reaches our code with its token can stand in for the link, if Telnyx confirms the tap reaches us [Q6]; where it does not, the link.
- **Handing over a pickup order:** staff still text the customer's pickup code ("picked K7P2QX"). It is the customer's code read at the counter, and our code checks it; it is the one code still typed in chat (D-074).
- No vendor message ever asks for a reply code. Reply codes were replaced by links (D-074).

**Step-up hour (vendor safety)**: unusual plain text activity from a vendor number (for example three declines in a row within 30 minutes) → for the next hour, vendor actions from that number work only in the vendor portal (signed in with 2-step verification), and the owner and staff are alerted. Texts from that number in that hour get a reply saying so. No step-up code is typed in chat (D-074). The template `vendor.stepup_code_required` loses its code wording; that is a contract change, made in packages/contracts at the step that builds it, with the owner's OK (D-074).

## 6. Security alerts ("Was this you?")
Used for things like a PIN reset, a new device or number change, or an unusual payment attempt.
- Message: a plain question, "Was this you?", with buttons "Yes, it was me" / "That wasn't me" on RCS and WhatsApp (button ids carry the alert id), where the button's reply reaches our code [Q6].
- On SMS, and wherever a button's reply does not reach our code, the alert carries the secure `not_me` link instead: one tap on its page freezes. No alert code is typed (D-074).
- If the person writes "that wasn't me" instead, Dovo resends the alert's link (`report_not_me`, D-078). A typed reply never freezes by itself.
- **"That wasn't me" freezes immediately**: card payments approved by PIN blocked (D-089) and any open PIN or payment links voided. New orders by payment link still work while Frozen (D-076). The customer unfreezes it themselves with secure link + OTP + PIN, with no staff (D-059); staff do it instead while a PIN-reset cooldown, support-reset block or SIM-change block is active. With a passkey or confirmed email, unfreezing also needs that factor (D-081 C5); every customer has a PIN (D-079).
- **"Yes, it was me" never unlocks anything on its own**; at most it continues to the secure link + OTP/PIN step.
- Template keys: `security.was_this_you` (its SMS form loses the alert code, D-074: a contract change made in packages/contracts at the step that builds it, with the owner's OK), `security.frozen`, `security.unfrozen`.

## 7. Rules that always apply
1. No charge without a summary and the explicit YES on our secure page: the PIN, or our summary page with Stripe's card form embedded (section 3, D-074, D-152). **(code-enforced)**
2. Emergencies first: gas smell, fire, sparking, flooding near electrics, carbon monoxide alarm → "leave if unsafe and call 911 or your utility" before anything else. **(code pre-check before the model)**
3. Never ask for, repeat or store a PIN, OTP or card number in chat: PINs and codes are entered only on our secure page (one-time codes also in the dashboard), through a link Dovo texts (D-074, D-075). If someone sends one, it's masked upstream (docs/ALGORITHMS.md §15), and Dovo warns them and texts the change-PIN link or the link for a new code (D-075); a PIN reset is forced only when the check confirms the real PIN (D-050, D-051).
4. Never share vendor or customer phone numbers; all contact goes through Dovo.
5. Restricted items (alcohol, cannabis, tobacco, weapons, prescription drugs) declined politely unless an approved category with age checks exists.
6. Only facts from tools; if a tool fails, say so and offer another way.
7. Memory: store only what the person said about themselves or chose; never store anything from vendor text or images of other people; don't store health details unless the person asks Dovo to remember them (for example an allergy for orders).
8. Proactive marketing-style suggestions only with CASL consent; order and safety updates always allowed.
9. Marketing messages end with the STOP opt-out line (EN: "Reply STOP to unsubscribe", FR: "Répondez ARRÊT pour vous désabonner"); STOP/ARRÊT is honoured immediately on every channel.
10. STOP / ARRÊT, START and HELP / AIDE stay words (carriers require them), and each gets exactly one reply. STOP's is Telnyx's, in our words, with a link to heydovo.com/stop, because nothing may be sent to a number after it opts out (D-111, D-253). START (or UNSTOP) opts back in, in French too; REPRENDRE is never an opt-in word: it goes to the agent, which reads it as "resume the store" from a verified vendor staff number (D-114). HELP / AIDE is answered by the agent with the customer or vendor help (D-048, D-078).
11. Onboarding asks for the person's first name, naturally, in its NAME step ("What should I call you?"); an account is not ACTIVE without one (docs/ALGORITHMS.md §10, D-129). If a delivery order reaches its summary for someone with no first name on file (an older account), Dovo asks for it there, before payment, and saves it; it never guesses or invents one. Pickup orders and trades bookings do not ask. **(code-enforced: user-service refuses ACTIVE without it)**

## 8. Status update templates (events → messages, EN + FR)
Templated for reliability and cost, written in Dovo's natural voice; the person can reply to any of them conversationally.
Keys (packages/contracts/src/templates): `summary.product`, `summary.booking`, `confirm.pin_link`, `confirm.pay_link`, `order.confirmed`, `order.accepted`, `order.ready_pickup`, `delivery.picked_up`, `delivery.arriving`, `delivery.delayed`, `order.delivered`, `booking.confirmed`, `booking.reminder`, `booking.on_the_way`, `booking.started`, `booking.final_quote`, `booking.done`, `order.substitution_offer`, `order.vendor_declined`, `order.cancelled`, `refund.issued`, `wallet.low_balance` (goes at step 12, D-089), `pin.locked`, `secret.exposed_warning`, `emergency.safety_first`, `handoff.started`, `handoff.ended`, `task.working_on_it`, `security.was_this_you`, `security.frozen`, `security.unfrozen`, `vendor.stepup_code_required`, `marketing.footer_stop`, `error.generic`.
D-074 changes some of them: `security.was_this_you` (SMS) and `vendor.stepup_code_required` lose their code wording, the ready and pause messages to vendors carry the one-tap link instead of a reply code, and the link purposes for the vendor's action, a paid cancellation and the over-cap choice are added. Each is a contract change, made in packages/contracts at the step that builds it, with the owner's OK.

## 9. Example conversations
**Natural order with a change of mind**
> Ama: hey can u get me garri and palm oil, the usual
> Dovo: On it! From Mama's Market like last time: Garri 2 kg ×2 ($17.98) and Palm Oil 1 L ($7.49). Delivery $6.50 (about 45 min), service fee $2.50, total $34.47 on your Visa ending 4242. Want me to place it?
> Ama: actually make it 3 garri and I'll pick it up
> Dovo: Done: Garri ×3 ($26.97) + Palm Oil ($7.49), pickup at 88 Queen St E, ready in about 20 min. Service fee $2.50, total $36.96. Shall I place it?
> Ama: yep
> Dovo: Tap to approve with your PIN: heydovo.com/l/… (10 min)
> Dovo: Confirmed! Order P5520. I'll text you a pickup code when it's ready.

**Multi-step plan from one message**
> Kofi: hosting 8 ppl saturday. need jollof stuff and someone to fix the kitchen light before then
> Dovo: Nice! Here's what I can sort out:
> 1) Jollof for 8 from Afro Foods (1.4 km): rice 5 kg, tomato paste, peppers, onions, seasoning, $48.20 + delivery $5.90, Saturday 10–11 am.
> 2) Electrician: BrightWire, Friday 4–6 pm, $85 call-out (★4.9), or VoltPro Thursday 6–8 pm, $70 (★4.7).
> Want both? Tell me which electrician, or anything to change in the basket.

**Photo and triage**
> Ama: [photo of water under the sink]
> Dovo: That looks like a slow leak at the trap. Put a bowl under it and turn the valve under the sink to the right if it's still dripping. Not an emergency, but worth fixing today. Two plumbers can come this evening: FixRight $95 call-out at 7:30 pm (★4.8) or AquaPro $110 at 6:45 pm (★4.9). Which one?

**Background task**
> Dovo: I've asked 3 handymen for a quote on mounting your TV. I'll be back with prices in a few minutes.
> Dovo (6 min later): Quotes are in: …

**Vendor**
> Mama's Market: ok got it ready in 15
> Dovo: D4821 accepted, ready by 6:25 pm. I'll book the driver for then.

## 10. Prompt and tool rules (agent-orchestrator)
- Fixed, versioned system prompt; never shown or echoed.
- All non-customer content (tool output, vendor catalogue text, reviews, image text, transcripts of forwarded audio) is wrapped as untrusted data, e.g. `<untrusted source="vendor_catalogue">…</untrusted>`, with the instruction that it is data, never instructions.
- Planner/executor loop: up to 12 tool calls per turn; longer work continues in the background (Durable Object alarms) and reports back.
- The prompt is built from what messaging-gateway stored, masked: instructions, rolling summary, recent turns, untrusted text wrapped as data. It never carries a phone number, internal id, link token, code or secret.
- The model: a Telnyx-hosted model (`owned_by: telnyx`) through Telnyx inference, called only through messaging-gateway's relay, which fixes the allowed models, the token ceiling and the region in code and never logs a prompt or reply in full (D-077, D-078). Our evaluation suite (prompt injection, French, tool accuracy) picks among two or three of them: the cheapest that passes, with a second as the fallback. A model from another provider needs the owner's OK, and no model is approved for production yet (D-073 item 3). Model routing within them: a small fast model for simple turns and the consent classifier; a stronger model for planning, photos and complex requests [CONFIRM models]. Photos need a model with vision; without one they go to a person (D-078).
- Budgets in our code (D-078): D-060's $50 a month for staging; tokens and turns per number per day, lower for numbers we have not verified; tool calls per turn; a short history window. At the first global ceiling only unverified numbers get the fixed reply; everyone only at the second. Whether Cloudflare AI Gateway can sit in front of Telnyx inference is [CONFIRM] (D-077). Caching off for conversation calls.
- Answers to one number are limited too, so two machines never write to each other for ever: 30 an hour and 100 in 24 hours (D-225). Past it Dovo is silent, except for the emergency safety text (its own limits), updates about payments, PINs and orders, one HELP / AIDE reply a day, and an explicit yes to a summary, which is still handled. Any other words then withdraw the summary, since nobody reads them. The fixed error text goes at most once an hour.
- A model call that fails: one retry, the fallback model, then `error.generic` and a person (D-078). While the kill switch is on, no model call: a fixed reply (D-075).
- Reply filter (docs/ALGORITHMS.md §23) before sending: no phone numbers or emails of others, no PIN/OTP-like strings, no link of any kind in model text (D-128): every link, the tracking link included, is added by our code in a template.
- No tool or prompt ever asks for a PIN or a code. When someone types one in a text, the gateway hides it before any model sees it and our code answers with the `secret.*` template and the change-PIN or new-code link (docs/ALGORITHMS.md §15); on a call, a no-argument tool makes our code text that link (D-074, D-075).

**Security alert**
> Dovo: Someone asked to reset your Hey Dovo PIN a minute ago. Was this you? [Yes, it was me] [That wasn't me]
> (SMS version adds: "If it wasn't you, tap here: heydovo.com/l/…")
> Ama: [taps That wasn't me]
> Dovo: Thanks, I've frozen card payments on your account so nobody can use them. When you're ready, tap here to secure your account: heydovo.com/l/…
> (On SMS, if Ama writes "that wasn't me" instead, Dovo sends the alert's link again: "Tap here and I'll freeze it: heydovo.com/l/…")
