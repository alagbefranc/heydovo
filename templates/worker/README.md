# Worker template

The starting point for every Hey Dovo service (docs/BUILD_PLAN.md step 0). It holds no business logic.

## What you get
- `GET /health` and the standard error shape `{ error: { code, message, requestId, details? } }` for everything else.
- `InternalApi`, a named `WorkerEntrypoint` with one example RPC method (`ping`).
- `src/lib/logger.ts`: one JSON log line per entry, always with `service` and `correlationId`, with secret-looking fields redacted.
- `src/lib/correlation.ts`: reads `x-correlation-id` (only a well-formed UUID is accepted) or starts a new UUID v7.
- `src/lib/validate.ts`: `parseInput(schema, input)` for zod validation at every boundary; errors say where the input was wrong, never what was sent.
- `src/lib/env.ts`: the start-up environment check (docs/ENV.md, rule 8). `BaseEnv` holds the variables every Worker has; a service extends it with its own. Every request and RPC call goes through `loadEnv`: a missing or malformed variable makes the Worker answer a generic 503, and the log names the variable, never its value. `LOG_LEVEL` sets which log lines are kept.
- Tests that run inside the Workers runtime (`pnpm test`).

## Starting a service from it
1. Copy `src/`, `test/`, `wrangler.jsonc`, `vitest.config.ts` and `tsconfig.json` into the service folder (and delete the staging `routes` entry from `wrangler.jsonc`: internal services get no public hostname), and add the `dev`, `test` and `types` scripts and the dependencies from this `package.json`.
2. Rename the Worker (`name`, `SERVICE_NAME`) in `wrangler.jsonc`, then run `pnpm types`.
   Add the service's own variables and secrets to `Config` in `src/index.ts` (`BaseEnv.extend({...})`), to `.dev.vars.example` with fake values, and to docs/ENV.md.
3. Replace `InternalApi.ping` with the service's real methods. Give each calling Worker its own entrypoint class with only the methods that caller may use. Build them by composition: RPC exposes inherited methods, so never extend another caller's class. Keep the default export HTTP-only.

## Commands
- `pnpm dev`: run locally with Wrangler.
- `pnpm test`: unit and integration tests in the Workers runtime.
- `pnpm types`: regenerate `worker-configuration.d.ts` after changing `wrangler.jsonc` (typecheck fails if it is stale).
- `pnpm deploy:staging`: deploy to the staging environment (CI does this in the "Deploy staging" workflow).
