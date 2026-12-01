# Hey Dovo — build pack for Claude Code

This is the Hey Dovo monorepo. Step 0 of `docs/BUILD_PLAN.md` (the repo foundation) is in place; every
app, service and package folder is still an empty placeholder with the instructions Claude Code needs to
build it correctly and keep the services separate.

## How to use
1. Create an empty Git repo and copy everything in this folder into its root.
2. Open `docs/BUILD_PLAN.md`. Build in that order.
3. For each step, open Claude Code inside the folder named in the step and paste the step's prompt. In a cloud session, which opens at the repo root, name the folder in your first message instead.
4. Search for `[CONFIRM]` and fill in or verify those items before the related step.

## What's inside
- `CLAUDE.md` — project-wide rules (loaded every session)
- `docs/ARCHITECTURE.md` — how all services and apps connect
- `docs/CONTRACTS.md` — every API, event and agent tool
- `docs/ALGORITHMS.md` — ranking, fees, ledger, state machines, PIN, links, refunds, payouts
- `docs/CONVERSATION.md` — how Dovo talks, rules, samples, prompt rules
- `docs/SECURITY.md` — rules the agent must never break, OWASP 2025 and LLM mappings, security requirements
- `docs/AUTH.md` — sign-up, login, sessions, resets, service access, access matrix
- `docs/RLS_POLICIES.md` — Postgres row-level security for every table, with SQL templates and tests
- `docs/ENV.md` — every key and binding, where it lives, browser vs server rules
- `docs/THREAT_MODEL.md` — assets, attackers, trust boundaries, STRIDE analysis, abuse cases
- `.gitignore`, `services/*/.dev.vars.example`, `apps/*/.env.example` — safe local env setup
- `docs/TESTING.md` — testing and CVE/CVSS gates
- `docs/DECISIONS.md` — every owner decision, dated, with the files it affects
- `docs/SYSTEM_DESIGN.md` — the 19-point checklist every build step is held to
- `docs/BUILD_PLAN.md` — build order with a ready-to-paste prompt per step
- `services/*/CLAUDE.md` — one per service
- `apps/*/CLAUDE.md` — one per web app
- `packages/*/CLAUDE.md`, `infra/CLAUDE.md`

The full product requirements live in the "Hey Dovo – PRD" doc. These files are the build-facing version of it.

## Working in the repo
Needs Node 22.12 or newer and pnpm 10 (`corepack enable` picks the pinned version).

`pnpm install` also switches on the Git pre-commit hook in `.githooks/`, which scans staged changes for secrets with gitleaks (docs/ENV.md, rule 9). Install gitleaks 8.30.1 first (the version CI uses), or point `GITLEAKS_BIN` at it; without it the hook refuses to commit.

```bash
pnpm install
```

```bash
pnpm check
```

`pnpm check` runs what CI runs on every push: formatting, typecheck, lint and unit tests.
`sh scripts/db-test.sh` (needs Docker and `psql`) migrates a throwaway Supabase Postgres and runs the
database tests (pgTAP). CI also runs a
secret scan (gitleaks), static analysis (Semgrep) and a dependency CVE scan with an SBOM (Trivy); Critical
and High findings block the merge (`docs/TESTING.md`).

- `packages/config` holds the shared TypeScript, ESLint, Prettier, Vitest and Playwright settings.
- `templates/worker` is the Worker every service starts from: health route, RPC entrypoint, structured
  logging with a correlationId, zod validation and the standard error shape.
- New dependencies are pinned to an exact version that is at least 7 days old (`pnpm-workspace.yaml`).
- The "Deploy staging" workflow deploys the Worker template, the website (`www-staging.heydovo.com`) and the platform Workers (ops-monitor, r2-backup), and checks `/health`. It needs
  `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as secrets on the GitHub environment named `dev`,
  which deploys to staging (D-055; staging and production are the only hosted environments, D-053).
