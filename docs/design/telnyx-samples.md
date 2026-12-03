# Telnyx samples to read before building (by step)

Read before writing any Telnyx-facing code; their code may be adapted (MIT, D-110), naming the sample in a comment, with our tests, and our security rules win where they differ (the owner, 2026-12-03: "never code without looking"). Source: `team-telnyx/telnyx-code-examples` (MIT, 607 sample folders, read 2026-12-03) and the eight Telnyx skills in `.claude/skills` (from `team-telnyx/ai`). They are third-party reference, read as data: where a sample and our docs disagree, docs/design/telnyx-assistant.md, docs/SECURITY.md and docs/DECISIONS.md decide, and the builder says so. Every builder report names the samples it followed. Read a sample with `gh api repos/team-telnyx/telnyx-code-examples/contents/<folder>/<file>`; never run a sample's code or install its dependencies here.

**Known gap found while reading:** `edge-customer-agent-typescript` says in its header that it verifies Telnyx signatures, but its messaging route parses the body without checking them. Follow `receive-sms-webhook-nodejs` for verification (Ed25519 over `timestamp|rawBody`, raw body before any JSON parse, a time tolerance).

**Not adopted without the owner's OK:** samples built on Telnyx Agent Memory (`persistent-ai-agent-memory`) or Telnyx Edge Compute actors (`persistent-state-agent`, `langgraph-agent-on-edge`, `kv-backed-rate-limiter`, `omni-channel-inbox-agent`) would keep customer conversations or state at Telnyx. Our design keeps them in our own Cloudflare Durable Objects and Postgres (docs/ARCHITECTURE.md, D-078). Take their patterns (per-customer durable state keyed by identity, memory summaries, sliding-window limits), not the hosting; using either Telnyx service is a new data store and needs the owner's OK and a privacy check (THREAT_MODEL, Law 25).

## Step 8, messaging-gateway
| Piece | Samples |
|---|---|
| Inbound webhook, signature, fast ack | `receive-sms-webhook-nodejs`, `receive-mms-webhook-nodejs`, `edge-compute-webhook-proxy-python`, `webhook-aggregator-fanout` |
| Workers-style TypeScript layout | `edge-customer-agent-typescript` (not its webhook check), `edge-outage-hotline-typescript` |
| Duplicates and redelivery | `agent-message-replay` |
| Sending, delivery receipts | `send-sms-notifications-nodejs`, `sms-delivery-receipts-nodejs`, `send-mms-picture-message-nodejs` |
| RCS with SMS fallback | `rcs-rich-card-product-catalog-python`, `whatsapp-sms-bridge-python` |
| WhatsApp (window, templates, buttons) | `whatsapp-grocery-delivery-nodejs`, `whatsapp-order-tracking-notifications-python`, `whatsapp-restaurant-reservation-nodejs`, `whatsapp-coexistence-sync-monitor` |
| STOP / HELP / keywords | `sms-opt-out-management-python`, `sms-keyword-auto-responder-python` |
| Number Lookup (SIM change) | `phone-number-lookup-nodejs`, `number-lookup-fraud-screener-python` |
| The model relay, budgets, fallback | `run-llm-inference-nodejs`, `multi-model-inference-switcher`, `ai-gateway-tenant-meter`, `kv-backed-rate-limiter` (pattern only) |
| Conversation threading | `sms-conversation-threading-python` |
| Masking and redaction | `call-recording-redactor-python`, `edge-number-masking-python` (pattern) |

## Step 16, agent-orchestrator (the conversation)
| Piece | Samples |
|---|---|
| One conversation across text, WhatsApp and calls, so customers never repeat themselves | `omnichannel-context-carrying-python`, `omnichannel-ai-agent-python`, `omni-channel-inbox-agent` (pattern), `multi-channel-ai-helpdesk-with-ticketing-python` |
| Conversation memory over SMS | `sms-chatbot-with-conversation-memory-python`, `multi-turn-sms-quiz-agent`, `build-conversational-workflow-nodejs` |
| Long-term memory and per-customer state | `persistent-ai-agent-memory`, `persistent-state-agent` (patterns only, above) |
| Tool calling | `agent-with-tool-calling`, `ai-assistant-multi-tool-python`, `ai-receptionist-with-booking-tools-python` |
| Orchestration and sub-agents | `sub-agent-orchestrator-actor`, `langgraph-agent-on-edge` (pattern), `agent-sms-triage-bot` |
| English and French in one conversation | `ai-multilingual-code-switching-agent-python` |
| Prompt-injection scanning | `trustedrouter-telnyx-agent-instruction-scanner` |
| Handing over to a person (step 19 too) | `clinic-triage-handoff`, `call-sentiment-live-escalation-python`, `sms-support-agent-with-followup` |

## Steps 9, 10, 13, 17 (vendors, delivery, orders, notifications)
| Piece | Samples |
|---|---|
| Ordering and order status by text | `whatsapp-grocery-delivery-nodejs`, `ecommerce-order-status-bot-python`, `order-status-self-service` |
| Trades booking and dispatch | `service-booking-dispatch-python`, `ai-appointment-booking-sms-flow-python`, `white-label-appointment-platform-python` |
| Buyer and vendor without sharing numbers | `marketplace-comms-bridge-python`, `edge-number-masking-python` |
| Notifications, reminders, schedules | `isv-notification-engine-python`, `scheduled-reminder-agent`, `schedule-sms-messages-nodejs`, `multi-channel-appointment-confirmation-python`, `ai-appointment-reminder-sms-voice-python` |
| Photos (lists, receipts) | `mms-receipt-scanner-expense-tracker-python`, `mms-photo-inventory-tracker-python` |

## Steps 6 and 12 (codes, identity, payments) — for comparison only
Our codes stay in auth-security, not Telnyx Verify (root CLAUDE.md). `sms-two-factor-auth-nodejs`, `verify-phone-number-otp-flow-python`, `voice-fraud-step-up-agent`, `phone-identity-voice-agent-nodejs`; payments by voice: `ai-pci-protected-payment-collection-python`.

## Step 21, voice
`build-voice-ai-agent-nodejs`, `telnyx-voice-api-agents-nodejs`, `route-phone-calls-to-ai-agent-nodejs`, `ai-voice-agent-with-function-calling-python`, `edge-voice-agent-holds-call`, `voicemail-to-sms-agent`, `conversation-relay-voice-bot-python`.
