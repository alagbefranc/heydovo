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

## Built so far (step 2a, 2026-11-30)
- `createRpcClient(methods, binding, { caller, methods: [...] })`: a typed client for one service binding, built from the packages/contracts registry. It refuses at build time any method whose caller table does not list the caller (api-gateway may bind web-facing methods). Every input is validated before it leaves, every output when it comes back; `correlationId` travels as `RpcMeta` beside the input.
- Timeouts on every call (reads 3 s, writes 10 s by default). Retries (`retryPolicy`): reads up to 2 more on a timeout, a broken connection or UNAVAILABLE; keyed writes 1 more with the same input; wallet writes none unless the call opts in to one same-key retry; single-use token writes (PIN, OTP, codes, freeze, `checkSecretExposure`) never.
- Errors: `RpcError` (a definite refusal: method id, code, status, failing field paths) and `RpcOutcomeUnknownError` (a write that timed out or lost its connection: it may have happened; re-send with the same idempotency key from a durable place). Neither ever carries input values or a `cause`. Remote codes are read from the error's `code` property (Workers RPC keeps own properties, not classes).
- `@heydovo/sdk/testing`: `createFake(methods, handlers)` for tests, validated against the contracts, with idempotency replay, IDEMPOTENCY_KEY_REUSED, declared error codes only, Workers-RPC-shaped errors, no invented data and `failNext` injection. A lint rule in packages/config forbids importing it (or `@heydovo/contracts/fixtures`) outside tests.
- A write is "outcome unknown", never "failed", when a try timed out or lost its connection and the last answer is UNAVAILABLE, when the service answers INTERNAL_ERROR or a code its contract does not declare, or when it succeeded but its answer breaks the contract. Only a declared refusal is final.
- Tests: every contract method (124) runs through a client and a fake with its contract fixtures; the retry table; the never-retry and no-leak rules; and, in the real Workers runtime (`vitest.workers.config.ts`, a probe Worker in test/workers), a call through a real RPC stub and an error code read across RPC. A real binding's properties are remote paths, not Functions: always call `binding[method](input, meta)`, never `.call` or `.apply` (the first independent review caught this).
- Not yet: the REST client for the web apps (api-gateway trims some outputs for the browser, for example `resolveLink`, and the route verb is not fixed yet, so it is built with api-gateway); the outbox, Queue publisher, consumer dedupe and circuit breaker (2b); `guards` (2c); `masking` (2d).
