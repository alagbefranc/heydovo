# packages/contracts

## Purpose
Single source of truth for every shape that crosses a boundary: RPC inputs/outputs, events, agent tool schemas, message templates, platform settings, shared types. docs/CONTRACTS.md is the human-readable map; `REVIEW.md` in this folder is the full generated reference.

## Layout
- `src/common/` primitives (Money, Uuid, E164, Address, Point, Locale, codes, tokens), shared enums and value shapes, error codes, the list of services
- `src/events/` the envelope, `defineEvents`, and one file per producing service
- `src/rpc/` `defineMethods` and one file per service: input and output schema per method
- `MCP_DOORS` (`src/rpc/index.ts`): Meta Muse's own narrower shapes of a service's methods, for mcp-connector-service alone on that service's `McpApi` entrypoint, built with `atMcpDoor` in the service's own file (`orderBookingMcpMethods`, `userServiceMcpMethods`). Outside `RPC` and its count, with their own fixtures (`test/fixtures/rpc/mcp-doors.ts`), REVIEW.md section and `mcp:` lock keys. A method narrowed there never lists the connector among its plain `callers`, and every shape there requires `userId` (test/muse.test.ts).
- `src/agent-tools/` `defineTools`, the 23 tools, and `toOpenAiFunction` (strict JSON Schema)
- `src/templates/` `defineTemplates`, customer and vendor templates in EN + FR, and `todo.ts` (keys still to write)
- `src/settings/` platform settings with defaults and safe ranges
- `test/fixtures/` valid and invalid examples of everything (also exported as `@heydovo/contracts/fixtures` for fakes in `packages/sdk`)
- `@heydovo/contracts/tracking` exports only `src/common/tracking.ts` (`COURIER_TRACKING_HOSTS`, `isCourierTrackingUrl`), which imports nothing, so a browser page (apps/secure-pages' tracking forward, D-153) can use the check without bundling zod and every schema. Keep that file free of imports; anything shared with a page gets the same kind of narrow export.
- `REVIEW.md` and `contract.lock.json` generated; never edited by hand

## Rules
- zod for runtime validation; export inferred TS types. No runtime dependency besides zod.
- Every contract is `status: "draft"` (v1 draft) until its owning service is built and the owner has reviewed its table in `REVIEW.md`. Then it becomes `"stable"`: a stable contract never changes; add a new version alongside it and deprecate the old one with a date. The lock test enforces this. An RPC method kept only for callers in flight carries `deprecated: { since, use }` (shown in REVIEW.md; first: `getCheckoutUrl`, D-152).
- RPC: one input object (`z.strictObject`, unknown fields rejected) and one output object per method. `correlationId` travels beside the input (`RpcMeta`), never inside it. Every write carries `idempotencyKey`, unless a single-use token, code or approval already makes a repeat safe (`idempotency: "token"`), or it is a PIN check on a link that is not single-use whose every repeat is a new, counted try (`idempotency: "counted"`: `verifyVaultPin`, D-156 item 9).
- Every RPC method is `internal` (the default) or `web-facing`. A web-facing method names its proof (link purpose, vendor session, staff session), its rate-limit class, and the fields a browser can never send (`supplied`): identity always comes from the verified proof. api-gateway routes only web-facing methods and validates bodies with `webInput`.
- Events: `data` is `z.object` (unknown fields dropped, so an added field never breaks an old consumer). `producers` is the allow-list for Queue producer bindings.
- Secrets: a field that carries a PIN, code, token, approval id or pickup code is listed in `sensitive` (or `sensitiveOutput`). No event carries a PIN, an OTP, a link token or raw inbound text. test/security.test.ts enforces this for every contract.
- Agent tools: every field required (`.nullable()`, never `.optional()`); never a user id, phone, actor, approval id or idempotency key; no tool sets a price.
- Templates: typed variables, the same text in English and French, money formatted from cents. Every vendor template has a rich form (buttons) and a complete plain-text form that asks naturally and names the ref. No template tells anyone to type a keyword (docs/CONVERSATION.md §1.1, §5); the only keyword shown is STOP / ARRÊT in `marketing.footer_stop` and the opt-in reply `messaging.start_confirmed` (D-113). No template carries a typed code (D-074, D-081 A2): a step that costs money or stops a store carries a one-tap link in the plain form (`readyUrl`, `pauseUrl`, `cancelUrl`), "That wasn't me" is the `not_me` link, and during a step-up hour store actions work only in the vendor dashboard. French copy is not yet reviewed by a native speaker (`FRENCH_COPY`).
- 100% of schemas have valid and invalid fixtures: the fixture types make a missing one a compile error.
- test/docs-coverage.test.ts lists every event, method, tool and template the docs name. Adding or removing a contract means changing docs/CONTRACTS.md and that list in the same commit, and listing the affected producers and consumers in the PR.

## Commands
- `pnpm --filter @heydovo/contracts test` runs everything.
- `pnpm --filter @heydovo/contracts review` regenerates `REVIEW.md` and `contract.lock.json` after a deliberate change. Commit both. In CI a difference fails the build.

## Added scope (designed 2026-11-27)
- Everything under "Added contracts" in docs/CONTRACTS.md: the new RPC methods, events and templates, each method marked `internal` or `web-facing`.
- Every vendor template has two forms with the same variables: rich (buttons) and complete plain text that asks naturally and names the ref, in English and French.
- `actor` on vendor actions carries `via` (portal, sms, rcs, whatsapp).
