# Runbook: rotating credentials

When: every 90 days, and at once after any suspected leak (docs/SECURITY.md, Infrastructure). Webhook secrets yearly. Record each rotation (date, what, who) in the team password manager's notes.

Never paste a new value into a chat, an issue or a commit. Values go straight from the provider's page into GitHub (Settings → Environments → the environment → secrets) or into Cloudflare (Worker secrets, Secrets Store).

## Where each credential lives

| Credential | Lives in | Used by |
|---|---|---|
| Cloudflare deploy token | GitHub environment `dev`, `CLOUDFLARE_API_TOKEN` | `.github/workflows/deploy-staging.yml` |
| Cloudflare Terraform token | GitHub environment `staging-infra`, `CLOUDFLARE_API_TOKEN` | `.github/workflows/infra.yml`, `db-roles.yml` (Hyperdrive) |
| R2 key for the Terraform state | `staging-infra`, `TF_STATE_ACCESS_KEY_ID` / `TF_STATE_SECRET_ACCESS_KEY` | `infra.yml` (state in `heydovo-tfstate`) |
| Supabase access token | `staging-infra`, `SUPABASE_ACCESS_TOKEN` | `infra.yml`, `db-staging.yml`, `db-roles.yml` (pooler host, network restrictions) |
| Database owner password (`postgres`) | `staging-infra`, `SUPABASE_DB_OWNER_PASSWORD`; the password manager | `db-staging.yml` (migrations and tests), `db-roles.yml` |
| Database runtime role passwords (`svc_<name>_app`) | Only in each service's Hyperdrive config | the role-password job (D-054) |

## Rotating a Cloudflare API token (deploy or Terraform)

1. Cloudflare dashboard → the token's page (My Profile → API Tokens, or the account's API Tokens for an account-owned token) → **Roll**. The old value stops working at once.
2. Put the new value in the GitHub environment named in the table, under the same secret name.
3. Run the workflow that uses it (Actions → "Deploy staging", or "Infra (Terraform)" with apply off) and check it passes.

## Rotating the R2 key for the Terraform state

1. Cloudflare → R2 → Manage R2 API Tokens → **Create API token**: Object Read & Write, only the bucket `heydovo-tfstate`.
2. Replace `TF_STATE_ACCESS_KEY_ID` and `TF_STATE_SECRET_ACCESS_KEY` in `staging-infra`.
3. Run "Infra (Terraform)" with apply off; it must show "No changes".
4. Delete the old R2 token.

## Rotating the Supabase access token

1. Supabase → Account → Access Tokens → generate a new token.
2. Replace `SUPABASE_ACCESS_TOKEN` in `staging-infra`; run "Database (staging)" to check it.
3. Revoke the old token.

## Rotating the database owner password

1. Supabase → the project → Database settings → reset the database password. Keep it in the password manager.
2. Replace `SUPABASE_DB_OWNER_PASSWORD` in `staging-infra`; run "Database (staging)" to check it.

## Rotating the runtime role passwords

The role-password job (D-054), Actions → "Database roles and Hyperdrive (staging)", generates a new password for each `svc_<name>_app`, sets it as a SCRAM verifier (a plain `ALTER ROLE ... PASSWORD` would be logged under `log_statement = ddl`), resets the role's settings (`ALTER ROLE ... RESET ALL`, role-wide and for the database), writes it into that service's Hyperdrive config, and then ends the role's open sessions, so a session opened with the old password does not outlive the rotation (Hyperdrive reconnects with the new one; expect a few seconds of retried queries). No person sees the password. Run it every 90 days and after any suspected leak.

If the job fails part-way, it names what was not done. A service whose password changed but whose Hyperdrive config was not updated keeps working only on its open connections and cannot open new ones: run the job again at once.

## After a suspected leak

1. Rotate the leaked credential first, then every credential that could have been read with it (for example, the Terraform token can reach the state bucket, so also rotate the state key).
2. Check what it was used for: Cloudflare audit log, Supabase logs (`postgres` logs and the API logs), GitHub Actions run history.
3. If a database credential leaked: run "Database (staging)" (its tests catch changed roles, grants, extensions and the public schema), and rotate the runtime role passwords.
4. Write down what happened, when, and what was rotated.
