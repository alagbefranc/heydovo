# Step 16 plan: agent-orchestrator

Working folder: `services/agent-orchestrator` (plus, as a proposal only, `packages/contracts/proposed/`).
Written 2026-12-04 before any code, from root CLAUDE.md, docs/ARCHITECTURE.md, CONTRACTS.md, SECURITY.md,
DECISIONS.md (D-047, D-074 to D-078, D-116, D-117, D-126), CONVERSATION.md, ALGORITHMS.md §4, §10, §15,
§17, §18, §23, TESTING.md, BUILD_PLAN.md step 16 and this folder's CLAUDE.md.

## Goal

The owner texts Dovo and runs a whole journey as a new customer: sign up, save a test card, order from a
sample grocer, book a sample plumber. That needs this service plus steps 11 to 15 and 17 merged, and
the allow-list rows below. This step is cut into phases; **phase 1** is the smallest end-to-end slice
behind a feature flag that is off by default (`AGENT_ENABLED`, a var, `"false"` everywhere; since 2026-12-04 `"true"` on staging, D-139 item 2).

## Phase 1 (this session)

1. **Worker skeleton** from messaging-gateway's pattern (lib, config, lint, Workers-runtime Vitest).
   `GET /health`; the `message.received` consumer on this service's inbox (`heydovo-<env>-agent-orchestrator`,
   with its DLQ); `message.send` produced to messaging-gateway's inbox. With the flag off every message is
   acked and nothing is sent.
2. **ConversationDO** (key = the sender's E.164; BSUID senders are phase 2): recent history (30 messages), language,
   a message sequence number, `pendingConfirmation {refType, handle, summaryHash, shownAt, seq, summaryText}`,
   the handle table, handoff mode. No security state (§17).
3. **Pre-checks in code, before any model call**, in the design's order: emergency words
   (`emergency.safety_first`), redactions (`secret.*` from packages/sdk `templateFor`), handoff mode
   (nothing sent, logged), then the summary button fast path (`confirm:<hash>`), and only then the model.
4. **Kill switch and fallback**: learned from `relayModel`'s refusal (`kill_switch`, `global_ceiling`,
   `number_budget`) → the fixed reply (`error.generic` until a key is decided [CONFIRM], CONTRACTS.md);
   `model_failed` or `UNAVAILABLE` → `error.generic` (the relay already did the retry and the fallback
   model, D-078 rule 8); the handoff that should follow waits for item 9 and step 19.
5. **Prompt assembly** (src/prompt.ts): fixed versioned system prompt, recent turns, every tool result and
   any non-customer text wrapped `<untrusted source="…">…</untrusted>`. No phone number, internal id,
   link token, code or secret ever enters it: ids are replaced by per-conversation handles (`store_1`,
   `item_3`, `draft_1`) that only the DO can map back; links never leave our code; a scrub step replaces any
   UUID, long hex string, URL, email or phone number that still slipped into a turn or a tool result.
6. **Tool registry** (src/tools.ts): per tool its contract (`AGENT_TOOLS`), guard and runner. The model's
   arguments are mapped from handles, then parsed with the contract's zod schema, then the guard runs in
   code; at most 12 tool calls and 4 model calls per turn.
   Phase 1 tools as built: `search_products`, `search_services`, `track`, `confirm_order`,
   `confirm_booking`, `handoff_to_human` (it answers that no person can take over yet: admin-service is
   step 19, and `handoff.requested` needs a userId, missing item 9).
   Stopped and listed instead of built: `create_order_draft` and the summary it sends (missing items 3, 4,
   5), `create_booking_draft` (item 6), `send_setup_link` and `save_onboarding_field` (items 1, 2).
7. **Confirmation guard** (golden rule 8): packages/sdk `decideConsent` with this conversation's
   pending summary; the classifier (`approve | change | decline | question | unclear`) is a separate relay
   call that sees only the summary text and the message. Approval only calls `requestConfirmation`, and
   our code texts the PIN or pay link from its output (`confirm.pin_link` / `confirm.pay_link`); the model
   is told only "link sent". Summaries are templates sent by our code when a draft comes back.
8. **Reply filter** (§23, src/reply-filter.ts): the allow-set from the customer's own masked words and the
   tool results; allowed shapes (money, times, dates, refs, quantities with units, our number); 4–8 digit
   runs blocked otherwise; digits after a secret word always blocked; phone numbers, emails and URLs off
   blocked; every link in model text blocked, ours and Stripe's included (D-128; ALGORITHMS §23 to follow). On a block: regenerate once telling the model what was removed; again → `error.generic`.
9. **Real tests (D-126)**: the pure modules (reply filter, pre-checks, prompt, guards, handles) as unit
   tests with no stand-ins; the DO and the queue consumer on real workerd (vitest-pool-workers) with
   messaging-gateway's real Worker (Wrangler dry-run bundle) behind the real `MESSAGING_GATEWAY` binding
   and a real Postgres in Docker (all migrations, `svc_messaging_app`): the kill switch flipped in its real
   `relay_flags` table, and a small EN/FR eval set through the real relay to real Telnyx inference when
   the key file is present (skipped with the reason otherwise).

What phase 1 cannot do (below): every tool that ends in user-service, auth-security, catalogue-quotes or
order-booking answers `unavailable` to the model, because no binding to them can exist yet. The flows are
built and their guards tested; they light up when the bindings do.

## Later phases

Done at step 16's second session (CLAUDE.md, "Built"): the `agent` schema, erasure and retention, HELP / AIDE, handoff events as far as a user id allows, the catalogue-quotes and order-booking bindings, the cancel tool's full-refund chat path, and the status updates listed there. Still open below: anything that needs user-service's or auth-security's entrypoints, vendor-service's pickup address and slots, or order-booking's markSummaryShown.

- **Phase 2**: bindings to user-service and auth-security once their agent entrypoints and allow-list rows
  exist (onboarding §10, `get_profile`, the verified guard, setup and `pin_reset` links in the `secret.*`
  replies, `report_not_me`, `secret_typed`); the `agent` schema (`agent_logs`, `prompt_versions`,
  `eval_runs`) with its migration, pgTAP and RLS; erasure (`user.closed`) and the 12-month retention job for
  DO state and logs; BSUID senders; handoff events and human mode with admin-service; HELP / AIDE.
- **Phase 3**: catalogue-quotes and order-booking bindings once merged (search, drafts, confirm, track,
  cancel with the full-refund chat path and the paid-cancellation link, switch fulfilment, over-cap);
  templated status updates from `order.*`, `booking.*`, `delivery.*`, `payment.*`, `refund.*`, `pin.*`;
  `messaging.opted_out` closing an open over-cap choice; Frozen and chargeback-pause behaviour (§18).
- **Phase 4**: vendor mode (after the owner reviews the proposal below), the dual-role routing table,
  step-up hour replies, one-tap links, the pickup code.
- **Phase 5**: the AI evaluation suite at scale (hundreds of cases, 100% safety, ≥95% task) on two or three
  Telnyx-hosted models, the proposed staging model and fallback for the owner, Meta Muse `UNLINK`, photos
  to a person without a vision model, the reply-filter block reports for the kill switch.

## What each slice needs from other services (existing contracts only)

| Tool / step | Contract method | Status |
|---|---|---|
| model, classifier | messaging-gateway `relayModel` on `AgentOrchestratorRelayApi` | merged, allow-listed: **used** |
| sender lookup, verified flag | user-service `getByPhone` | built, **on no entrypoint** (needs an allow-list row) |
| onboarding | user-service `createPending`, `getOnboarding`, `setOnboardingStep`, `addAddress`, `updateProfile` | built, **on no entrypoint** |
| setup link | auth-security `createSecureLink({purpose: setup})` | callers lists us; **no entrypoint** for us |
| `secret.*` links | auth-security `createSecureLink({purpose: pin_reset})` | same |
| search | catalogue `searchProducts`, `searchServices` | contract only; service not merged |
| drafts and confirm | order-booking `createDraft`, `createBookingDraft`, `requestConfirmation`, `requestBookingConfirmation` | contract only; service not merged |
| track | order-booking `getStatus({ref, userId})` | contract only |
| delivery quote | delivery-service `quote` | merged, but see missing list |
| dual-role routing | vendor-service `getStaffByPhone` (`AgentApi`) | merged; vendor mode is phase 4, so not bound now |

## Contract additions found missing (approved by the owner 2026-12-04; built in their owning services in separate changes, not here)

1. **user-service entrypoint for agent-orchestrator** (e.g. `AgentApi`): `getByPhone`, `getByBsuid`,
   `createPending`, `updateProfile`, `addAddress`, `listAddresses`, `setDefaultAddress`, `getOnboarding`,
   `setOnboardingStep` exist in packages/contracts but are on no entrypoint; needs an allow-list row
   (user-service is guarded) and user-service's session.
2. **auth-security entrypoint for agent-orchestrator**: `createSecureLink` (setup, pin_reset, not_me,
   unfreeze, factor), `getCommandPolicy`, `recordCommandSignal`, `issueActionCode`, `verifyActionCode`
   list us as callers but no entrypoint exposes them to us; needs an allow-list row.
3. **Marking a summary shown**: §4 says the draft stores `summaryShownAt` when the agent sends the summary,
   but order-booking has no method for it, so `requestConfirmation`'s "shown < 30 min ago" can only be
   checked by us. Proposed: `markSummaryShown({draftId, summaryHash, idempotencyKey})`.
4. **Summary template vs OrderDraft**: `summary.product` needs the pickup address (not in `OrderDraft`) and a
   payment line; the `Payment` var is wallet-era (`wallet` needs a balance), changing at step 12 (D-089).
   `create_order_draft` and the summary it sends are not built until this, item 3 and item 5 are settled.
5. **Delivery quote inputs**: `get_delivery_quote` gives a `locationId`, but `delivery.quote` needs the
   store's `pickup` Address, and no method callable by us returns a location's address (vendor-service
   `getVendor` does not list us). Proposed: the address in `ProductHit`, or a vendor read for us.
6. **Booking slots**: `create_booking_draft` gives one time `at`; `createBookingDraft` needs `slotStart`,
   `slotEnd`, `emergency` and a required `addressId`; nothing callable by us lists a vendor's slots
   (`vendor.getAvailability` does not list us; `ServiceHit` has only `arrivalAt`). `create_booking_draft`
   is not built until this is settled [CONFIRM: proposed `slots` in `ServiceHit`].
7. **Kill-switch block reports** (D-075): no method or event for our reply-filter blocks yet [CONFIRM step 8].
8. **Fixed reply key** for the kill switch and budget refusals (CONTRACTS.md [CONFIRM]): `error.generic` used.
9. **Handoff without a user id**: `handoff.requested` needs `userId`; an unknown sender has none.
10. **The typed-secret link for an OTP** (D-075): no link purpose yet [CONFIRM].

## Open from the step 16 review (for the owner)

0. **From the onboarding review (second session):** `onboarding.not_served` offers no waitlist yet (D-135 item 1: later, PENDING.md); a closed account that texts again signs up fresh (D-135 item 2: closing frees the number, so `createPending` makes a NEW user); `createPending` runs for any sender who passes messaging-gateway's inbound limits; a typed PIN from someone not yet VERIFIED gets the `setup` link (verified stands in for "has a PIN"); no tool sends a `pin_reset` link on request yet; order-booking's user-service client is offline, so its FIRST_NAME_REQUIRED check cannot be exercised for real yet; the welcome replaces §10's separate LANGUAGE question (language is detected and changeable).
1. **(Fixed at the second session: user ids are now set from user-service.) Erasure finds a conversation only by its user id** (`agent.conversations.user_id`), which is set only once user-service answers for the number (not merged yet). Until then `user.closed` erases nothing here and still answers `privacy.erasure_completed`; the DO's own 12-month alarm is the only cleanup. Finding the DO from the user's phone needs the phone on `user.closed` or a lookup [CONFIRM owner].
2. **(Decided, D-135 item 3, and built.) A number that changes hands** starts fresh; the earlier person's row (with its logs and routes) is deleted on any turn that knows the new person; an update needs `getStatus({refId, userId})` and `getByPhone` to agree. Left: when user-service cannot be reached the owner cannot be compared, so the earlier state is kept for that turn (bounded by the 30-minute summary and cancel windows).
3. **A turn retried after its record committed** (the send failed) writes its log and handoff event again with new ids; and if the record fails on a turn whose handoff timed out, `handoff.ended` is never written.
4. Erasure leaves unsent `handoff.*` outbox rows (they hold the user id); `erasure_completed` waits for the daily cron when its publish fails; `handoff_to_human` (model-started) mutes replies for 24 h with no reminder; two `cancel` calls in one turn share the preview key.
5. **From the vendor-round review:** one idempotency key per turn for `create_order_draft` and the summary mark (a second draft in the same turn fails closed as "unavailable"); handle numbers are reused after the 300-entry eviction (a pending draft's handle could be evicted: fails closed); the points line is a separate sentence, not a separate line, on SMS (D-134 wording).

## Vendor mode (D-047): proposal for the owner, not built

Draft schema: `packages/contracts/proposed/vendor-tools.ts` (marked PROPOSED, not exported, not wired, no
lock or REVIEW change). Summary:

| Tool | Model input | Calls | Guards in code |
|---|---|---|---|
| `vendor_accept` | `ref` (nullable), `readyInMinutes` 5–240 | order-booking `accept` | verified staff number; `auth.getCommandPolicy` not frozen, not in a step-up hour; the ref resolves to one live order at one of the staff's locations; state PENDING; any role |
| `vendor_decline` | `ref`, `reason` (enum), `note` | order-booking `decline` | as accept; a plain decline reported with `recordCommandSignal(plain_decline)` |
| `vendor_ready` | `ref` | pickup: order-booking `markReady`; delivery: our code texts the one-tap link (order-booking asks auth for it) | ACCEPTED; delivery never acted on from a typed word (D-074) |
| `vendor_substitution` | `ref`, `outOfItem`, `suggestion` | order-booking `proposeSubstitution` | ACCEPTED or PREPARING |
| `vendor_pause` | `locationHandle` (nullable) | our code texts the pause link (vendor-service asks auth) | owner or manager; never paused from a typed word |
| `vendor_resume` | `locationHandle` (nullable) | vendor-service `resumeLocation` | owner or manager |
| `vendor_help` | none | template `vendor.help` | always |
| `vendor_picked` | none from the model | order-booking `verifyPickupCode` | the code is extracted from the staff's own message with sdk `findPickupCode`, never from model output; a mistyped one re-prompts and never counts |

Every tool: no staff id, phone, vendor id, code or idempotency key in the schema (the actor is built from the
verified staff number); two stores and no ref → `vendor.which_do_you_mean`-style one-line question; during a
step-up hour every tool answers `vendor.stepup_code_required`; each answer is a short confirmation naming
the ref, from the state order-booking returns (late replies included). Short forms are parsed by sdk
`parseShortForm` before any model call. Open for the owner: whether short forms act while the kill switch
is on [CONFIRM], PAUSE/RESUME for staff at two vendors [CONFIRM], and the button tokens on WhatsApp/RCS [Q6].

## SYSTEM_DESIGN points (phase 1)

Idempotency: every RPC write carries a key derived from the inbound message id; `relayModel` keys are
`<providerMessageId>:<n>` (a redelivery is the same turn). Timeouts: sdk client defaults. Retries: the
relay is a write, never retried by us. Back-pressure: one DO per number serialises a conversation. Logging:
outcomes and kinds only, never text, numbers or links. Secrets: none held (no Telnyx or OpenAI key).
Feature flag: `AGENT_ENABLED`. Privacy: erasure and retention are phase 2 (not shipped while the flag is off).
