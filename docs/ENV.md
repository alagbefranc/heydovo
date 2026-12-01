# Hey Dovo — Environment variables, secrets and bindings

Every key the system needs, what kind it is, and where it lives.

## Rules
1. **Secrets live in Cloudflare** for Workers (`wrangler secret put` or Cloudflare Secrets Store), in **GitHub Actions environment secrets** for CI, and as sensitive Terraform variables fed from CI. Never in code, Git, logs, test fixtures, screenshots, or chat messages (including to an AI agent).
2. **Local development**: each Worker reads `.dev.vars` (Wrangler) and each Next.js app reads `.env.local`. Both are in `.gitignore`. Commit only the `*.example` files, with fake values.
3. **Browser = public only.** Only `NEXT_PUBLIC_*` variables reach the browser, and only values that are safe to publish: URLs, Supabase publishable key, Turnstile site key, Stripe publishable key, Sentry DSN. Never a secret key, a Supabase secret/service-role key, the Stripe secret key, Telnyx, OpenAI, courier or maps keys.
4. **No database passwords in Workers.** Each service gets a Hyperdrive binding; the connection string (with that service's own role) is stored in the Hyperdrive config by a CI job outside Terraform, which generates the role's password and sets it through the Supabase Management API, so no password is ever in Terraform state or a log (D-054). Each run also resets the role's settings, and Supabase network restrictions accept database connections only from Cloudflare's IP ranges (Hyperdrive connects from them; other Cloudflare customers share them) and the running CI job's own address (D-059).
5. **Separate values per environment** (staging, prod; D-053). Production secrets never go on laptops.
6. **Least privilege**: Stripe restricted keys (only needed permissions), Cloudflare API tokens scoped per CI job and environment, one Telnyx API key per environment.
7. **Rotation**: every 90 days and immediately on any suspicion. Peppers are versioned (`PIN_PEPPER_V1`, `_V2`): verify with the version stored next to the hash, re-hash with the newest on the next successful PIN.
8. **Fail closed**: each Worker validates its env with zod at start-up and refuses to serve if anything is missing or malformed. Error messages name the variable, never its value.
9. **Leak prevention**: gitleaks in pre-commit and CI; Wrangler's `.dev.vars` and Next's `.env*` ignored; logs redact any value that looks like a key.

Kinds: **secret** (encrypted Worker secret / Secrets Store), **var** (plain Wrangler var, not sensitive), **binding** (Cloudflare resource binding, no value to leak).

## All Workers
| Name | Kind | Notes |
|------|------|-------|
| ENVIRONMENT | var | local / staging / prod (D-053) |
| LOG_LEVEL | var | info by default |
| SENTRY_DSN | var | |
| HYPERDRIVE | binding | Service's own DB role (not on api-gateway, mcp-connector) |
| EVENTS (+ named queues) | binding | Its own inbox and lanes (consumer); producer bindings to the inboxes of the services that consume its events, and for auth-security and the wallet to their private lanes; never to a dead-letter queue (docs/CONTRACTS.md "Queues", D-057, D-058) |
| CONFIG_KV | binding | Settings and feature-flag cache (read-only except admin-service); settings under `settings:v1` (D-057) |

## Per service
| Service | Name | Kind | Notes |
|---------|------|------|-------|
| api-gateway | SUPABASE_JWKS_URL | var | Verify vendor/staff JWTs |
| | ACCESS_TEAM_DOMAIN, ACCESS_AUD | var | Verify Zero Trust Access JWT on admin routes |
| | ALLOWED_ORIGINS | var | The three app origins |
| | RATE_LIMITER | binding | Workers rate limiting |
| | Service bindings to each service's web-facing entrypoint | binding | |
| messaging-gateway | TELNYX_API_KEY | secret | |
| | TELNYX_PUBLIC_KEY | var | Webhook signature verification (public key) |
| | TELNYX_MESSAGING_PROFILE_ID | var | |
| | TELNYX_RCS_AGENT_ID | var | |
| | HEYDOVO_NUMBER_E164 | var | Main number (RCS/SMS, WhatsApp, voice) |
| | MEDIA_BUCKET | binding | R2, private |
| | AGENT_VOICE | binding | agent-orchestrator voice entrypoint |
| agent-orchestrator | AI_GATEWAY_URL | var | Cloudflare AI Gateway endpoint |
| | CF_AIG_TOKEN | secret | Authenticated gateway token |
| | OPENAI_API_KEY | secret | Or stored in AI Gateway as a provider key [CONFIRM] |
| | OPENAI_MODEL, OPENAI_FALLBACK_MODEL | var | |
| | CONVERSATION | binding | Durable Object namespace |
| | Bindings to user, auth, vendor, catalogue, order-booking, delivery, reviews, wallet `AgentReadApi` | binding | Never wallet money entrypoints |
| user-service | MAPS_API_KEY | secret | Geocoding [CONFIRM provider] |
| auth-security-service | PIN_PEPPER_V1 | secret | Secrets Store; versioned |
| | OTP_PEPPER | secret | |
| | TURNSTILE_SECRET_KEY | secret | |
| | SECURE_LINK_BASE_URL | var | https://heydovo.com/l/ |
| | SUPABASE_JWKS_URL | var | |
| vendor-service | SUPABASE_URL | var | |
| | SUPABASE_SECRET_KEY | secret | Server-only: invite staff, write `app_metadata` |
| | DOCS_BUCKET | binding | R2, private |
| | GOOGLE_CALENDAR_CLIENT_ID / _SECRET | var / secret | Calendar sync |
| | MICROSOFT_CALENDAR_CLIENT_ID / _SECRET | var / secret | Calendar sync |
| | CALENDAR_TOKEN_KEY | secret | Encrypts stored calendar refresh tokens |
| catalogue-quotes-service | AI_GATEWAY_URL, CF_AIG_TOKEN, OPENAI_API_KEY | var / secret / secret | Embeddings |
| | EMBEDDING_MODEL | var | |
| | MAPS_API_KEY | secret | Travel times |
| | PRODUCT_IMAGES, IMAGES | binding | R2 + Cloudflare Images |
| order-booking-service | ORDER_WORKFLOW, BOOKING_WORKFLOW | binding | Cloudflare Workflows |
| | Bindings to wallet `OrderBookingApi`, delivery, catalogue, auth, vendor | binding | |
| wallet-payments-service | STRIPE_SECRET_KEY | secret | Restricted key |
| | STRIPE_WEBHOOK_SECRET | secret | Platform webhooks |
| | STRIPE_CONNECT_WEBHOOK_SECRET | secret | Connect webhooks |
| | PAYOUT_WORKFLOW | binding | |
| delivery-service | UBER_DIRECT_CLIENT_ID, UBER_DIRECT_CLIENT_SECRET, UBER_DIRECT_CUSTOMER_ID | secret | |
| | UBER_DIRECT_WEBHOOK_SIGNING_KEY | secret | [CONFIRM method] |
| notification-service | EMAIL | binding | Cloudflare Email Service |
| | EMAIL_FROM_ADDRESSES | var | receipts@, vendors@, security@, no-reply@heydovo.com |
| | VAPID_PUBLIC_KEY | var | Web Push |
| | VAPID_PRIVATE_KEY | secret | Web Push |
| reviews-disputes-service | EVIDENCE_BUCKET | binding | R2, private |
| mcp-connector-service | OAUTH_KV | binding | OAuth provider storage |
| | OAUTH_COOKIE_KEY | secret | [CONFIRM per OAuth library] |
| admin-service | ACCESS_TEAM_DOMAIN, ACCESS_AUD | var | |
| | Bindings to each service's `AdminApi` entrypoint | binding | |
| analytics-service | PSEUDONYM_KEY | secret | HMAC for pseudonymised ids |
| | ANALYTICS | binding | Analytics Engine |
| ops-monitor (infra/workers, D-061) | HEALTH_URLS | var | JSON list of the `https://<host>.heydovo.com/health` URLs to check |
| | ALERT_FROM | var | `monitor@heydovo.com` |
| | ALERT_TO | secret | The owner's verified Email Routing destination; never written in the repository (D-061) |
| | OPS_KV | binding | Its own state (KV `heydovo-<env>-ops`) |
| | HYPERDRIVE | binding | `heydovo-<env>-monitor`, the read-only login `svc_monitor_app` (D-061) |
| | EMAIL | binding | Email Routing `send_email`, no address in the config |
| r2-backup (infra/workers, D-061) | DOCS, EVIDENCE | binding | R2 originals, read only by its code |
| | DOCS_BACKUP, EVIDENCE_BACKUP | binding | R2 backup buckets, bound by no other Worker |
| | OPS_KV | binding | Where each pass's result goes, for ops-monitor (D-061) |

## Web apps (Next.js on Workers)
| App | Browser (`NEXT_PUBLIC_*`) | Server-only |
|-----|---------------------------|-------------|
| secure-pages | NEXT_PUBLIC_APP_URL, NEXT_PUBLIC_TURNSTILE_SITE_KEY, NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY (only if Stripe Elements is used), NEXT_PUBLIC_SENTRY_DSN | API_GATEWAY binding. **No Supabase keys at all.** |
| vendor-portal | NEXT_PUBLIC_APP_URL, NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, NEXT_PUBLIC_TURNSTILE_SITE_KEY, NEXT_PUBLIC_VAPID_PUBLIC_KEY, NEXT_PUBLIC_SENTRY_DSN | API_GATEWAY binding |
| admin-portal | NEXT_PUBLIC_APP_URL, NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, NEXT_PUBLIC_SENTRY_DSN | API_GATEWAY binding |
| website (D-066, D-067) | None. The Cloudflare Web Analytics site tag is public and is a constant in `src/config/site.ts`, unset (beacon off) until production | `ENVIRONMENT` var (`local`, `staging` or `production`; the Worker refuses to serve when it differs from the environment the build was made for, `HEYDOVO_BUILD_ENVIRONMENT`, set at build time); `START_EVENTS` Analytics Engine binding (dataset `heydovo_start_events`: `/start` opens by device type, with the campaign tag as a value; tags never name a person, and a phone-like tag is stored as none). No secrets. |

## CI / infrastructure (GitHub Actions environment secrets, per environment)
Two GitHub environments for staging (D-054): `dev` deploys Workers to staging (its own Cloudflare token, Workers only; the name is the owner's choice, D-055); `staging-infra` runs Terraform, migrations and the role-password job. Production's are set up at step 23.
| Name | Notes |
|------|-------|
| CLOUDFLARE_API_TOKEN | Scoped per job + environment: in `dev` (staging deploys), Workers deploys only; in `staging-infra`, the Terraform token |
| CLOUDFLARE_ACCOUNT_ID | Not secret, kept with the others |
| SUPABASE_ACCESS_TOKEN | `-infra` only: Terraform, migrations, role passwords |
| SUPABASE_DB_OWNER_PASSWORD | `-infra` only: migration owner role |
| TF_STATE_ACCESS_KEY_ID / _SECRET | `-infra` only: Terraform state backend (R2 bucket `heydovo-tfstate`), encrypted at rest; an R2 key scoped to that bucket (D-057) |
| OWNER_INBOX | `-infra` only: the owner's own inbox, where Email Routing forwards `ops@heydovo.com` (alerts, D-060), `support@`, `privacy@` and `vendors@heydovo.com` (D-062), and `admin@heydovo.com` (D-063); set by the owner, never written in the repository; it must be a verified destination address in Email Routing |
| ADMIN_EMAILS | `-infra` only: the Google addresses of the staff allowed through Zero Trust Access to the admin portal, comma-separated; staff addresses are usually personal data, so a secret (D-060, D-063): never written in the repository, masked in CI logs (D-060) |
| SENTRY_AUTH_TOKEN | Release uploads |
| SNYK_TOKEN | If Snyk is used |

## Not in any app
Telnyx, Stripe, Meta Business, Cloudflare, Supabase and Uber dashboard logins: in the team password manager, each with 2FA, owner-only where possible. The Supabase dashboard login is owner-only, since Supabase's platform roles read every schema (D-059). The Google login method for the admin portal's Zero Trust Access is added by the owner in the Zero Trust dashboard, so its client secret is never in Terraform state or the repository; Terraform refers to it by id (D-060).
