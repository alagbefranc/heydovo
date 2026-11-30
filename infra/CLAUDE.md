# infra

## Purpose
Everything needed to create and deploy environments (staging, prod) as code. There is no hosted dev environment; local development runs on each machine (D-053).

## Contents
- Terraform for **Cloudflare**: Workers (one per service + apps), service bindings, Queues + dead-letter queues, Durable Object namespaces, Workflows, KV, R2 buckets (private), Hyperdrive configs (one per service role, query caching disabled; a separate cache-enabled config only for a named public read path; created and updated by the role-password job, not Terraform, D-054), AI Gateway, Secrets Store entries (names only), WAF + rate-limit rules, Turnstile widgets, Zero Trust Access app for the admin portal, DNS for heydovo.com (incl. SPF/DKIM/DMARC), hostnames and routes (`heydovo.com/l/*` → secure-pages; `www.heydovo.com/*` → website; every other apex path that is not an API route → a redirect rule to `www`, no Worker; vendor-portal and admin-portal on `vendors-staging.heydovo.com` and `admin-staging.heydovo.com` in staging (D-054); Web Analytics automatic injection off for the zone), Email Routing rules (support@, privacy@, vendors@, and ops@ for alerts, D-054), spend limits/alerts.
- Terraform for **Supabase**: project in a Canadian region [CONFIRM availability], schemas + one role per service with grants only to its schema, extensions (postgis, vector, pg_trgm), RLS enabled, Auth settings (2FA required for vendor/staff, email via Cloudflare Email Service).
- `wrangler.jsonc` per Worker (bindings least-privilege).
- GitHub Actions: pipeline in docs/TESTING.md, environment protection rules, manual approval for prod and for wallet/auth changes.
- Service-binding allow-list: one file listing which Worker may bind which entrypoint of wallet-payments-service and auth-security-service (from the wallet's allowed-caller table; `checkSecretExposure` only for messaging-gateway and mcp-connector-service). A CI job reads every Worker's `wrangler.jsonc` and fails on any binding to those services that is not on the list. Changing the list needs the wallet/auth manual approval. The list also names `redeemApproval` (wallet only), `lookupNumber` on messaging-gateway (auth-security only) and the action-code methods (notification-service and agent-orchestrator), and it covers Queue producer bindings for sensitive events: `pin.*` and `auth.*` only from auth-security; `payment.*`, `hold.*`, `refund.*` and `payout.*` only from wallet-payments-service.

## Rules
- No secrets in Terraform state or code; reference secrets by name.
- Checkov must pass. Plan output reviewed before apply. Prod changes only through CI.
- Domain heydovo.com is registered at Cloudflare (nameservers already on Cloudflare).
- Seed the KV settings cache with the defaults from docs/ALGORITHMS.md and the root CLAUDE.md ("Business constants") until admin-service owns settings (docs/BUILD_PLAN.md step 19).

## Added scope (designed 2026-11-27)
- The allow-list and its CI check cover service bindings and Queue producers for both wallet-payments-service and auth-security-service, entrypoint by entrypoint (their allowed-caller tables).
- No secrets in Terraform state, plan output or CI logs (docs/SECURITY.md, Infrastructure): role passwords and Hyperdrive credentials are set by a rotation job outside Terraform (D-054); remote, encrypted, locked state in the R2 bucket `heydovo-tfstate` (S3 backend with a lock file); a CI scan of plan output for secret-shaped values.
- Tools (D-054): Terraform 1.14, `cloudflare/cloudflare` 5.x, `supabase/supabase` 1.x, Checkov; database tests with pgTAP; migrations as plain SQL. GitHub environment `staging-infra` holds the Terraform token and the Supabase secrets; `staging` only deploys Workers.
- Monitoring baseline for staging: the alerts listed in docs/SECURITY.md, uptime checks on every `/health`, log retention of 90 days at most.
- Backups: point-in-time recovery where the plan allows, R2 versioning for documents and evidence, and one rehearsed restore in staging.
- Rotation job and runbooks for database role passwords and provider tokens.
- Terraform is written as modules with per-environment variables, so production (docs/BUILD_PLAN.md step 23, docs/LAUNCH.md) is a new workspace, not new code. GitHub environments staging and prod with their own secrets and required reviewers.
- AI Gateway and log retention settings match docs/ALGORITHMS.md §22.

## Terraform (step 3, D-054)
- Layout: `terraform/modules/platform` (one environment's Cloudflare platform) and `terraform/envs/staging` (backend, pinned versions, lock file). Production is `envs/prod` at step 23, a new workspace, not new code.
- Versions: Terraform 1.17.2, `cloudflare/cloudflare` 5.29.0, `supabase/supabase` 1.11.1, Checkov 3.4.6 (each at least 7 days old when pinned; the lock file holds the provider hashes).
- CI: `.github/workflows/infra.yml` (shared setup in `scripts/infra-ci.sh`). Every change is checked without secrets (fmt, validate, Checkov, the plan-scan self-test). Staging is planned, then applied in a second job, only when started by hand from the default branch with "apply"; both jobs run in `staging-infra` and each needs the owner's approval, so the apply is approved after the plan has been read, and it refuses to run unless its plan matches the one shown. Nothing Terraform prints reaches the log before `scripts/scan-plan-output.sh` has passed it. In GitHub, set `staging-infra`'s deployment branches to the default branch only.
- **The Terraform token** (`CLOUDFLARE_API_TOKEN` in `staging-infra`): an account API token for the Hey Dovo account, with these permissions and nothing more. Account: Account Settings Read; Workers R2 Storage Edit (the state bucket and the app buckets); Workers KV Storage Edit; Queues Edit; AI Gateway Edit; Turnstile Edit; Access: Apps and Policies Edit; Email Routing Addresses Edit; Notifications Edit. Zone, `heydovo.com` only: Zone Read; DNS Edit; Zone Settings Edit (Web Analytics injection off, HSTS; Contents above); Zone WAF Edit; Email Routing Rules Edit; Single Redirect Edit (the apex-to-www redirect rule; Contents above). State access: an R2 key scoped to the `heydovo-tfstate` bucket as `TF_STATE_ACCESS_KEY_ID` / `TF_STATE_SECRET_ACCESS_KEY`, or, if the owner opts in by setting the `staging-infra` variable `TF_STATE_FROM_TOKEN=true`, keys derived from this token (its id and the SHA-256 of its value; D-054, proposed). Derived keys carry the token's R2 access, which covers every bucket in the account (the vendor documents and evidence included), so the bucket-scoped key is the narrower choice. Rotate every 90 days (docs/SECURITY.md).
- The plan scan is a backstop: the main control is that no secret ever enters Terraform (D-054). It knows gitleaks' formats and the shapes in its self-test; a secret under a neutral name and shorter than 40 characters can pass it. Checkov is installed by exact version in the job that holds no secrets.

