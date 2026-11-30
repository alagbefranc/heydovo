# packages/sdk

## Purpose
Typed clients for calling services: Workers RPC over service bindings (internal) and REST (web apps via api-gateway). Adds correlationId, idempotency keys, timeouts, retries (only for safe/idempotent calls) and standard error mapping. Also a typed Queue publisher that wraps the event envelope, and a typed fake for every client so a step can be built and tested before the service it calls exists (docs/BUILD_PLAN.md, "Building against things that do not exist yet").

## Rules
- Generated or hand-written strictly from `packages/contracts`; validate responses in dev/test.
- Retries only for idempotent methods; never auto-retry a money command without the same idempotency key.
- The client for `auth.checkSecretExposure` never retries and never attaches its arguments to errors, logs or traces.
- Includes a shared `guards` module (confirmation guard, YES matcher, cancel guard with the SMS reply code) used by agent-orchestrator and mcp-connector-service so rules are never duplicated.
- Fakes validate their inputs and outputs against `packages/contracts`, so a fake cannot drift from the real contract. Fakes are for tests only and are never bundled into a deployed Worker.
- Tests for every client, every fake and the guards.

## Added scope (designed 2026-11-27)
- `guards`: forgiving vendor command matching and reply-code handling (docs/ALGORITHMS.md §17): case, accents, spaces and punctuation ignored; code before or after the word; a live code alone is enough; English and French words. Exhaustive allow and deny tables.
- Codes (D-048): a token is a code candidate only if it matches packages/contracts `ActionCode` (or `PickupCode`); anything else is never sent for verification and never counts as a wrong code: the caller re-prompts. Two or more different candidates: re-prompt.
- Consent (D-041): the fast path (a `confirm:<summaryHash>` button, or a whole message that is exactly an obvious approval word in EN/FR, never "yes but…"), the preconditions, and the verdict schema for agent-orchestrator's isolated classifier. Cancellations and over-cap choices use only the fast path.
- `masking`: the detection rules and decision table of docs/ALGORITHMS.md §15, as one module used by messaging-gateway (text, captions, voice) and mcp-connector-service (tool arguments). Includes spoken-digit normalisation in English and French (§23). No service keeps its own copy.
- Fakes for the methods under "Added contracts" in docs/CONTRACTS.md.
