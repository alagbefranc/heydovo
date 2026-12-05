# Hey Dovo — Environment variables, secrets and bindings

Every key the system needs, what kind it is, and where it lives.

## Rules
1. **Secrets live in Cloudflare** for Workers (`wrangler secret put` or Cloudflare Secrets Store), in **GitHub Actions environment secrets** for CI, and as sensitive Terraform variables fed from CI. Never in code, Git, logs, test fixtures, screenshots, or chat messages (including to an AI agent).
   - **Temporary staging exception (D-075 item 4):** until step 8, the staging Telnyx key is a network secret for `api.telnyx.com` on the owner's shared Default cloud environment (the owner chose "use share default for now"), added by the owner in the environment's settings, never in chat. The proxy adds it to requests to that host, so Claude's script can set up, check and detach the greeting-only assistant (D-075) without ever seeing the value. Accepted with D-075: from there the key reaches the whole shared Telnyx account from any Claude session on that environment, for any repository. At step 8 the key moves into messaging-gateway's secrets (`TELNYX_API_KEY`, below) and leaves the Default environment. The key the owner once shared in chat is to be rotated and never used again (D-072).
2. **Local development**: each Worker reads `.dev.vars` (Wrangler) and each Next.js app reads `.env.local`. Both are in `.gitignore`. Commit only the `*.example` files, with fake values.
3. **Browser = public only.** Only `NEXT_PUBLIC_*` variables reach the browser, and only values that are safe to publish: URLs, Supabase publishable key, Turnstile site key, Stripe publishable key, Sentry DSN. Never a secret key, a Supabase secret/service-role key, the Stripe secret key, Telnyx, OpenAI, courier or maps keys.
4. **No database passwords in Workers.** Each service gets a Hyperdrive binding; the connection string (with that service's own role) is stored in the Hyperdrive config by a CI job outside Terraform, which generates the role's password and sets it through the Supabase Management API, so no password is ever in Terraform state or a log (D-054). Each run also resets the role's settings, and Supabase network restrictions accept database connections only from Cloudflare's IP ranges (Hyperdrive connects from them; other Cloudflare customers share them) and the running CI job's own address (D-059).
5. **Separate values per environment** (staging, prod; D-053). Production secrets never go on laptops.
6. **Least privilege**: Stripe restricted keys (only needed permissions), Cloudflare API tokens scoped per CI job and environment, one Telnyx API key per environment, held only by messaging-gateway (D-078 rule 1). A Telnyx key reaches the whole shared Telnyx account, which the owner accepted (D-073 item 4); whether a key can be limited to inference or to Hey Dovo's resources is asked of Telnyx [Q4 in docs/design/telnyx-assistant.md]. A second Telnyx key in agent-orchestrator is not approved (D-078). Exception (D-127): the Stripe **test** key in the GitHub environment `test-providers` is a full test key until a restricted one is made [CONFIRM]. Exception (D-140): wallet-payments-service on **staging** may run on a full test key (`sk_test_`); production still takes only a restricted live key (`rk_live_`), and a live key is refused outside production.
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
| api-gateway | ACCESS_TEAM_DOMAIN, ACCESS_AUD | var | Verify Zero Trust Access JWT on admin routes (a placeholder ACCESS_AUD is refused outside local). On staging only, both may be absent until the Access application exists: every admin route then answers UNAVAILABLE (D-143 item 1). No Supabase variable: auth-security verifies vendor, applicant and staff sessions (D-080) |
| | ALLOWED_ORIGINS | var | The three app origins, each bound to its app: `secure_pages=<origin>,vendor_portal=<origin>,admin_portal=<origin>` (exact `scheme://host[:port]`, https outside local); a browser on one app reaches only that app's routes, and Turnstile tokens must come from that app's host (step 5, D-080) |
| | RATE_LIMIT_STANDARD, RATE_LIMIT_STRICT, RATE_LIMIT_SIGNUP | binding | Workers rate limiting, one binding per route class (packages/contracts `WebRoute.rateLimit`): 60, 10 and 5 a minute (D-080); listed on infra/bindings/allow-list.json `ratelimits`, each namespace id used once across staging and production |
| | TURNSTILE_SECRET_KEY | secret | Turnstile siteverify on every route marked `turnstile` (step 5, D-080); Cloudflare's dummy test secrets are allowed only in local development, refused in staging and prod |
| | Service bindings to each service's web-facing entrypoint | binding | |
| messaging-gateway | TELNYX_API_KEY | secret | The only Telnyx key (D-078 rule 1): messages, the model relay to Telnyx's inference, applying the voice assistant, profile and number settings from the repository (D-078 rule 6), the drift check (D-078 rule 4; every 5 minutes, no audit-log poll, D-121), deleting voice conversations (D-078 rule 5). From step 8; until then the staging key is on the owner's Default cloud environment (rule 1's exception, D-075) |
| | TELNYX_PUBLIC_KEY | var | Webhook signature verification (Ed25519 public key): inbound texts, and the voice assistant's start webhook and tool calls (D-078 rule 3) |
| | OPT_OUT_HASH_KEY | secret | Key of the HMAC-SHA256 that stores an opt-out as a hash of the number, never the number (docs/ALGORITHMS.md §22); at least 32 characters. Changing it orphans every stored opt-out. From step 8 |
| | TELNYX_MESSAGING_PROFILE_ID | var | The messaging profile every SMS and RCS send names (a uuid); required from step 8 slice 2 |
| | TELNYX_RCS_AGENT_ID | var | Our approved RCS agent; optional: empty sends by SMS until the agent is approved (step 8 slice 2) |
| | HEYDOVO_NUMBER_E164 | var | Our one Telnyx number (E.164): the sender of SMS, the RCS SMS fallback and WhatsApp, and the receiving number in WhatsApp's media-by-id path; also the voice number (step 21). Step 8 slice 2 |
| | WHATSAPP_TEMPLATES | var | JSON, optional (default `{}`): our template key → `{en?, fr?: {name, vars[]}}`, the Meta-approved template name and the order of its body variables. A key with no approved template is left out, so outside the 24 h window that message goes by RCS/SMS. Public values. Step 8 slice 2 |
| | RATE_LIMIT_INBOUND | binding | Workers rate limiting, 30 inbound messages a minute per sender, keyed by the keyed hash of the number (D-113; pinned in infra/bindings/allow-list.json) |
| | MEDIA_BUCKET, TO_* queues | binding | R2 bucket for inbound photos (private, keys only) and the queue producers to each consumer's inbox for the outbox publisher (step 8 slice 2; wrangler.jsonc) |
| | OPS_KV | binding | KV `heydovo-<env>-ops` (D-118): alert records for ops-monitor to email (kill switch flipped, a Telnyx setting drifted and was re-applied or could not be), never a number, key, URL or text; and the drift check's counters (write caps, refused reads, the daily failure-email marker; D-121) |
| | Model relay settings | — | None in the env (D-078 rule 1): the allowed models (the chosen one and its fallback, D-078 rule 8), the token ceiling and the region are fixed in code, so a changed variable cannot widen them; the budgets are enforced here (D-078 rule 2), with their values set at step 8 [CONFIRM: code or typed settings]. If Cloudflare AI Gateway can front Telnyx's inference [CONFIRM Cloudflare, D-077], its endpoint and token are added here, not in agent-orchestrator |
| | Voice tool secrets (step 21) | — | Tool calls are verified with TELNYX_PUBLIC_KEY. The per-call token is random for each call, made by our code at the start webhook and checked against that call's record, never an env value and never logged [Q9]. Our voice assistant's id, which start webhooks and tool calls must name (D-078 rule 3), is a var added at step 21, with any further secret that step finds it needs [CONFIRM at step 21] |
| | MEDIA_BUCKET | binding | R2, private |
| | AGENT_VOICE | binding | agent-orchestrator voice entrypoint |
| agent-orchestrator | No model provider variables | — | No Telnyx key and no OpenAI variables for the conversation (D-077, D-078 rule 1): the model, the consent classifier included, is reached only through messaging-gateway's relay. `AI_GATEWAY_URL`, `CF_AIG_TOKEN`, `OPENAI_API_KEY`, `OPENAI_MODEL` and `OPENAI_FALLBACK_MODEL` were removed from this service |
| | Binding to messaging-gateway's relay entrypoint | binding | The model relay (D-078 rule 1); agent-orchestrator is its only caller |
| | AGENT_ENABLED | var | The step 16 feature flag: `"true"` turns the conversation on; anything else acks every `message.received` and sends nothing. `"false"` in wrangler.jsonc for local and staging |
| | HEYDOVO_NUMBER_E164 | var | Hey Dovo's own number (public), the one phone number the reply filter lets through (docs/ALGORITHMS.md §23) |
| | CONVERSATION | binding | Durable Object namespace |
| | Bindings to user, auth, vendor, catalogue, order-booking, delivery, reviews, wallet `AgentReadApi` | binding | Never wallet money entrypoints |
| user-service | MAPS_API_KEY | secret | The Mapbox access token for geocoding `addAddress` (D-103): a Worker secret (`wrangler secret put MAPS_API_KEY --env staging`) on user-service only, the only Worker that calls Mapbox. Geocoding API v6 in permanent mode (results may be stored), `country=ca`, the person's language. A Mapbox token's shape (`pk.` or `sk.` and its body); a malformed value refuses to serve. Without it the Worker serves everything else and only `addAddress` answers UNAVAILABLE. Mapbox takes the token in the query string, so the request URL is never logged or put in an error (services/user-service/src/mapbox.ts). Tests replace a local `.dev.vars` value with an obvious fake and block every outbound fetch. Its scope and the account are the owner's [CONFIRM, D-103] |
| auth-security-service | PIN_PEPPER_V1 (… `_V9`) | secret | A Worker secret (`wrangler secret put PIN_PEPPER_V1 --env staging`), versioned: new hashes use the highest set, each hash keeps its version (`authsec.pins.pepper_version`) and is re-hashed with the newest on its next right PIN. 32 to 512 printable ASCII characters with no space (for example 32 random bytes in base64); a shorter or malformed value refuses to serve. Without any, the Worker still serves everything else and only the PIN methods answer UNAVAILABLE (logged at error). Staging gets its own pepper, separate from production's (D-082 item 4). The argon2id library has the owner's final OK (D-085 item 1), so staging may hash PINs once its pepper is set. Worker secrets, not Secrets Store (D-085 item 2) |
| | OTP_PEPPER | secret | A Worker secret (step 6 slice 3): one-time codes are stored only as HMAC-SHA256 keyed with it, over the challenge id and the code. The same shape as a PIN pepper (32 to 512 printable ASCII characters, no space); a malformed value refuses to serve. Not versioned: a code lives 5 minutes, so a rotation only ends the codes in flight. Without it the Worker serves everything else and only `startOtp` and `verifyOtp` answer UNAVAILABLE (logged at error). Staging gets its own |
| | EMAIL_HASH_KEY_V1 … EMAIL_HASH_KEY_V9 | secret | Worker secrets (step 6 slice 6 parts 2 and 3a, D-094 item 1, D-095 item 2), held only by auth-security and notification-service: the key of the email address's keyed hash, HMAC-SHA256 over the address trimmed, NFC and lowercased (packages/contracts `EmailAddressHash`). auth-security keeps only that hash; notification-service computes it over the address user-service holds and sends a security code only when the two match. The same shape as a pepper (32 to 512 printable ASCII characters, no space); a malformed value refuses to serve. Versioned like the PIN peppers: new hashes use the highest version set, and each stored hash keeps the version that made it (`authsec.email_factors.key_version`, sent to notification-service as `addressKeyVersion`), so a rotation adds a version and keeps the old one while hashes made with it remain; nobody confirms again. Rollout order: set a new version on notification-service first, then on auth-security (which starts hashing with it); never remove a version while any `email_factors` row names it (`select count(*) from authsec.email_factors where key_version = <n> and removed_at is null`). Read when an address is added (part 3). Staging gets its own |
| | NOTIFICATION_SERVICE | binding | notification-service's `AuthSecurityEmailApi` entrypoint (`sendSecurityCode`, the emailed code; D-094 item 4, infra/bindings/allow-list.json): not declared until notification-service exists; until then `startEmailCode` answers UNAVAILABLE |
| | TURNSTILE_SECRET_KEY | secret | |
| | SECURE_LINK_BASE_URL | var | Where a link's token is appended: `https://heydovo.com/l/` in production (step 6 slice 3). https in every environment (the contract's `url` is an HttpsUrl), ending in `/l/`, no query or fragment. Staging's is `https://staging.heydovo.com/l/` (D-107 item 1); without it only `createSecureLink` answers UNAVAILABLE |
| | SUPABASE_URL | var | The Supabase project's base URL (an origin, no path); a session JWT's `iss` must be `<SUPABASE_URL>/auth/v1` (step 6). Plain http only for a local Supabase in local development |
| | SUPABASE_JWKS_URL | var | The project's public signing keys, on SUPABASE_URL's origin (`/auth/v1/.well-known/jwks.json`) |
| | SUPABASE_PUBLISHABLE_KEY | var | The project's publishable key (`sb_publishable_…`; a public value, never the secret key, which the start-up check refuses by its shape). Sent as `apikey`, with the person's own session token, on the live-session check `GET <SUPABASE_URL>/auth/v1/user` (D-083 item 3, D-084 item 1 and readings). Without it the Worker still serves `resolveLink`, and only the session checks answer UNAVAILABLE (logged at error); a value of another shape refuses to serve at all. Staging's value is in staging's block of wrangler.jsonc (given by the owner, checked on 2026-12-02 against the staging project's public `/auth/v1/settings`: HTTP 200); local development uses a made-up value, or the local Supabase's own from `supabase status` in `.dev.vars` |
| | Passkeys and the emailed reset code (D-076) | — | Added at step 6: auth-security keeps only each passkey's public key; the WebAuthn library is `@simplewebauthn/server` 14.1.0 (D-092). Its variables (step 6 slice 6): `WEBAUTHN_ORIGIN`, the secure pages' exact origin (https, no path; `http://localhost:<port>` only in local), and `WEBAUTHN_RP_ID`, that origin's own host, both public values, both or neither, separate for staging and production since both are under heydovo.com (exact hosts, D-081 B2; the bare `heydovo.com` is refused outside local, D-093 review); without them the passkey methods answer UNAVAILABLE, no passkey counts and `setPin` answers no registration ticket. Staging's: `https://staging.heydovo.com` and `staging.heydovo.com` (D-107 item 1). The emailed code's address hash uses `EMAIL_HASH_KEY_V1` … `_V9` (below), held only by auth-security and notification-service (D-094 item 1, D-095 item 2). The code is emailed by notification-service, never through Telnyx. Texted one-time codes have no sender until messaging-gateway (step 8); no endpoint or log ever returns a code (D-082 item 4) |
| vendor-service | SUPABASE_URL | var | |
| | SUPABASE_SECRET_KEY | secret | Server-only: invite staff, write `app_metadata`, and read the vendor owner's confirmed sign-in email for `getPayoutContact` (D-128 item 5; `GET /auth/v1/admin/users/<id>`) |
| | DOCS_BUCKET | binding | R2, private |
| | GOOGLE_CALENDAR_CLIENT_ID / _SECRET | var / secret | Calendar sync |
| | MICROSOFT_CALENDAR_CLIENT_ID / _SECRET | var / secret | Calendar sync |
| | CALENDAR_TOKEN_KEY | secret | Encrypts stored calendar refresh tokens |
| catalogue-quotes-service | AI_GATEWAY_URL, CF_AIG_TOKEN, OPENAI_API_KEY | var / secret / secret | Embeddings, OpenAI's one remaining use (D-077) |
| | EMBEDDING_MODEL | var | |
| | MAPS_API_KEY | secret | Travel times |
| | PRODUCT_IMAGES, IMAGES | binding | R2 + Cloudflare Images |
| order-booking-service | ORDER_WORKFLOW, BOOKING_WORKFLOW | binding | Cloudflare Workflows |
| | Bindings to wallet `OrderBookingApi`, delivery, catalogue, auth, vendor | binding | |
| | PICKUP_ATTEMPT_KEY | secret | HMAC key for a wrong pickup code's record (D-127 item 5): the record keeps an HMAC of the request key, the order and the typed code, never the code; 32 to 512 printable characters with no spaces (any other value stops the Worker's start-up config check), random, this service's own (never another service's), never logged. Without it `verifyPickupCode` answers UNAVAILABLE. Local: a made-up value in `.dev.vars` (`.dev.vars.example`); tests: a made-up value |
| | TAX_RATES_UNCONFIRMED | var | D-138 item 1: the published GST/HST/PST (and QST) rates, unconfirmed by the accountant, as JSON: `{"unconfirmed": true, "zeroRated": [categories], "taxed": [categories], "provinces": {"ON": 1300, …}}` (each province's combined rate in basis points; a zero-rated category pays none, a taxed one and the fees pay the province's rate; any other category or province prices nothing). Local and staging only, in wrangler.jsonc: the start-up check refuses it in production (the Worker will not serve), where pricing waits for the confirmed rates. A malformed value, or one not saying `"unconfirmed": true`, refuses to serve |
| wallet-payments-service | STRIPE_SECRET_KEY | secret | Restricted key (on staging a full test key `sk_test_` is also accepted, D-140) |
| | STRIPE_WEBHOOK_SECRET | secret | Platform webhooks (staging: the endpoint posting to `https://wallet-staging.heydovo.com/webhooks/stripe`, D-140) |
| | STRIPE_CONNECT_WEBHOOK_SECRET | secret | Connect webhooks (staging: the Connect endpoint posting to the same URL, D-140) |
| | SECURE_PAGES_URL, VENDOR_PORTAL_URL | var | Public origins (https) where Stripe returns the customer after Checkout and the vendor owner after Connect onboarding (step 12; docs/overnight/step-12-decisions.md). The start-up check also refuses a `STRIPE_SECRET_KEY` that is not a restricted key (`rk_`) or whose mode does not match the environment (`rk_live_` only in `prod`); the one exception is a full test key (`sk_test_`) in `staging` (D-140). A full live key (`sk_live_`) is refused everywhere |
| | PAYOUT_WORKFLOW | binding | Not bound yet: payouts run inline at step 12 (services/wallet-payments-service/CLAUDE.md, "Built") |
| | TEST_STRIPE_KEY_FILE | test-run env | Real tests only (D-126 item 1; `pnpm test:integration`), never a Worker binding or `.dev.vars`: on the build machine, the path of a file of `NAME=value` lines holding `STRIPE_SECRET_KEY` (a `sk_test_` key). In CI the suite reads `TEST_STRIPE_SECRET_KEY` from the environment `test-providers` instead (the CI secrets table below). Either way the suite checks the key, `livemode: false` and the owner's test account before anything runs. Added under D-052 (D-126, D-127). |
| delivery-service | UBER_DIRECT_CLIENT_ID, UBER_DIRECT_CLIENT_SECRET, UBER_DIRECT_CUSTOMER_ID | secret | |
| | UBER_DIRECT_WEBHOOK_SIGNING_KEY | secret | Uber's webhook signing key: `x-uber-signature` is the hex HMAC-SHA256 of the raw body (Uber's docs); without it every webhook is refused |
| | UBER_DIRECT_TOKEN_KEY | secret | 32 random bytes in base64: seals Uber's OAuth token in the UBER_TOKEN Durable Object (D-127); without it each isolate keeps its own token in memory |
| | UBER_TOKEN | binding | Durable Object `UberTokenObject` (delivery-service's own): the one place that keeps and refreshes Uber's OAuth token for every isolate, one refresh at a time (D-127) |
| notification-service | EMAIL | binding | Cloudflare Email Service; also sends the emailed PIN-reset code, never through Telnyx (D-076) |
| | EMAIL_HASH_KEY_V1 … EMAIL_HASH_KEY_V9 | secret | The same secrets as auth-security's (D-094 item 1, D-095 item 2): to compare the stored address's keyed hash, with the key of the version auth-security names, before sending a security code |
| | EMAIL_FROM_ADDRESSES | var | receipts@, vendors@, security@, no-reply@heydovo.com |
| | VAPID_PUBLIC_KEY | var | Web Push |
| | VAPID_PRIVATE_KEY | secret | Web Push |
| reviews-disputes-service | EVIDENCE_BUCKET | binding | R2, private |
| | EVIDENCE_COPIES | binding | r2-backup's `EvidenceCopiesApi` (docs/CONTRACTS.md; D-061): erases the backup copies of deleted evidence |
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
| website (D-066, D-067) | None. The Cloudflare Web Analytics site tag is public and is a constant in `src/config/site.ts`, unset (beacon off) until production | `ENVIRONMENT` var (`local`, `staging` or `production`; the Worker refuses to serve when it differs from the environment the build was made for, `HEYDOVO_BUILD_ENVIRONMENT`, set at build time); `START_EVENTS` Analytics Engine binding (dataset `heydovo_start_events`, and `heydovo_start_events_staging` on staging so test scans never mix with real ones, D-098: `/start` opens by device type, with the campaign tag as a value; tags never name a person, and a phone-like tag is stored as none). No secrets. |

## CI / infrastructure (GitHub Actions environment secrets, per environment)
A third environment, `test-providers` (D-127), holds the provider test keys for the real tests and admits only `claude/*` branches and the default branch. Two GitHub environments for staging (D-054): `dev` deploys Workers to staging (its own Cloudflare token, Workers only; the name is the owner's choice, D-055); `staging-infra` runs Terraform, migrations and the role-password job. Production's are set up at step 23.
| Name | Notes |
|------|-------|
| CLOUDFLARE_API_TOKEN | Scoped per job + environment: in `dev` (staging deploys), Workers deploys only; in `staging-infra`, the Terraform token |
| CLOUDFLARE_ACCOUNT_ID | Not secret, kept with the others |
| SUPABASE_ACCESS_TOKEN | `-infra` only: Terraform, migrations, role passwords |
| SUPABASE_DB_OWNER_PASSWORD | `-infra` only: migration owner role |
| TF_STATE_ACCESS_KEY_ID / _SECRET | `-infra` only: Terraform state backend (R2 bucket `heydovo-tfstate`), encrypted at rest; an R2 key scoped to that bucket (D-057) |
| OWNER_INBOX | `-infra` only: the owner's own inbox, where Email Routing forwards `ops@heydovo.com` (alerts, D-060), `support@`, `privacy@` and `vendors@heydovo.com` (D-062), and `admin@heydovo.com` (D-063); set by the owner, never written in the repository; it must be a verified destination address in Email Routing |
| ADMIN_EMAILS | `-infra` only: the Google addresses of the staff allowed through Zero Trust Access to the admin portal, comma-separated; staff addresses are usually personal data, so a secret (D-060, D-063): never written in the repository, masked in CI logs (D-060) |
| TEST_UBER_DIRECT_EXPECTED_CUSTOMER_ID / TEST_UBER_DIRECT_EXPECTED_CLIENT_ID | Environment `test-providers`, **variables** (not secrets): the Test app's customer id and client id; the tests stop before any Uber request unless the TEST_UBER_DIRECT_* secrets equal them (D-127). Locally the tests read UBER_DIRECT_* from the shell and check them against the owner's test-app file named by UBER_DIRECT_TEST_APP_FILE |
| SENTRY_AUTH_TOKEN | Release uploads |
| SNYK_TOKEN | If Snyk is used |
| TEST_STRIPE_SECRET_KEY / TEST_STRIPE_PUBLISHABLE_KEY | Environment `test-providers` only: Stripe sandbox "heydovo sandbox" test keys for the real tests (D-126, D-127); must start `sk_test_`/`pk_test_`; a restricted test key is [CONFIRM] |
| TEST_UBER_DIRECT_CUSTOMER_ID / _CLIENT_ID / _CLIENT_SECRET | Environment `test-providers` only: Uber Direct's Test app, for the real tests (D-127); every answer that carries a mode flag must say `live_mode: false`; a request needs the customer id and the client id to equal the environment variables `TEST_UBER_DIRECT_EXPECTED_CUSTOMER_ID` and `TEST_UBER_DIRECT_EXPECTED_CLIENT_ID` (the Test app's ids, which differ from production's), checked before any request |

## Not in any app
Telnyx, Stripe, Meta Business, Cloudflare, Supabase and Uber dashboard logins: in the team password manager, each with 2FA, owner-only where possible. The Telnyx account is shared with the owner's other projects (D-073 item 4): its users can read Hey Dovo's message records, links and one-time codes included, so keep them few, each with 2FA (docs/design/telnyx-assistant.md 3.4). The Supabase dashboard login is owner-only, since Supabase's platform roles read every schema (D-059). The Google login method for the admin portal's Zero Trust Access is added by the owner in the Zero Trust dashboard, so its client secret is never in Terraform state or the repository; Terraform refers to it by id (D-060).
