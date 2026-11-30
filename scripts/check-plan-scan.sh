#!/bin/sh
# Proves scan-plan-output.sh passes a clean plan and fails each kind of literal secret, without
# printing it. Run by CI (infra workflow). The fake secrets are built at run time; this file holds
# none.
set -eu

SCAN="$(cd "$(dirname "$0")" && pwd)/scan-plan-output.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

rand() { head -c 96 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "$1"; }

# Ids and hashes like real plan output, built here so this file holds nothing secret-shaped.
hex16="0123456789abcdef"
hex32="$hex16$hex16"
hex64="$hex32$hex32"
cat > "$WORK/clean.txt" <<PLAN
  # module.platform.cloudflare_zero_trust_access_application.admin[0] will be created
  + resource "cloudflare_zero_trust_access_application" "admin" {
    }
 <= data "cloudflare_zero_trust_access_identity_providers" "all" {
    }
│   on ../../modules/platform/access.tf line 41, in resource "cloudflare_zero_trust_access_application" "admin":
│   41: resource "cloudflare_zero_trust_access_application" "admin" {
│ Error: git@github.com:example/repo.git and support@cloudflare.com
  on ../../modules/platform/access.tf line 41, in resource "cloudflare_zero_trust_access_application" "admin":
      + value = "ops@heydovo.com"
      + email = "someone@example.com"
│ POST "https://api.cloudflare.com/client/v4/zones/$hex32/email/routing/rules": 400 Bad Request
│ see "https://developers.cloudflare.com/api/resources/email_routing/subresources/rules/methods/create/"
  # module.platform.cloudflare_queues_queue.events will be created
  + resource "cloudflare_queues_queue" "events" {
      + account_id = "$hex32"
      + queue_name = "heydovo-staging-events"
      + password   = (sensitive value)
      + token      = (known after apply)
      + secret     = null
    }
      + secrets_store_id           = "$hex32"
      + same_site_cookie_attribute = "strict"
      + etag                       = "$hex64"
      + aud                        = "$(printf '%s' "$hex64" | rev)"
      + id                         = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b"
      + passthrough_mode           = "enabled"
      + queue_name = "heydovo-staging-reviews-disputes-service-from-auth-security"
      + "order-booking-service-from-auth-security" = {
          + queue    = "heydovo-staging-order-booking-service-from-auth-security"
Plan: 1 to add, 0 to change, 0 to destroy.
module.platform.cloudflare_queue.secret_recheck: Creating...
module.platform.cloudflare_queue.secret_recheck_dlq: Creation complete after 1s [id=$hex32]
module.platform.cloudflare_queue.lane["order-booking-service-from-auth-security"]: Still creating... [10s elapsed]
Apply complete! Resources: 1 added, 0 changed, 0 destroyed.
PLAN
if ! sh "$SCAN" "$WORK/clean.txt" > /dev/null 2>&1; then
  echo "FAIL: a clean plan was flagged" >&2
  exit 1
fi

fail=0
expect_blocked() {
  name="$1"
  secret="$2"
  if out="$(sh "$SCAN" "$WORK/case.txt" 2>&1)"; then
    echo "FAIL: $name passed the scan" >&2
    fail=1
  fi
  case "$out" in
    *"$secret"*) echo "FAIL: the scan printed the secret ($name)" >&2; fail=1 ;;
  esac
}

s="$(rand 24)"; printf '      + password = "%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a literal password" "$s"
s="$(rand 24)"; printf '      + password = "(%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a value with a parenthesis" "$s"
s="$(rand 40)"; printf '      + value = "%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a long opaque value" "$s"
s="$(rand 16)"; printf '      + origin = "postgres://svc_wallet_app:%s@db.example.invalid:5432/postgres"\n' "$s" > "$WORK/case.txt"; expect_blocked "a URL with a password" "$s"
s="$(rand 24)"; printf '      + password = <<-EOT\n            %s\n        EOT\n' "$s" > "$WORK/case.txt"; expect_blocked "a heredoc password" "$s"
s="$(rand 24)"; printf '      + passphrase = "%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a passphrase" "$s"
s="$(rand 32)"; printf '      + headers = { authorization = "Bearer %s" }\n' "$s" > "$WORK/case.txt"; expect_blocked "a bearer header" "$s"
s="$(rand 24)"; printf '      + body = "{\\"password\\":\\"%s\\"}"\n' "$s" > "$WORK/case.txt"; expect_blocked "escaped JSON" "$s"
s="$(rand 16)"; printf '      + url = "redis://:%s@cache.example.invalid:6379"\n' "$s" > "$WORK/case.txt"; expect_blocked "a URL with a password and no user" "$s"
s="$(rand 16)"; printf '      + conn = "Server=db;User Id=svc;Pwd=%s;"\n' "$s" > "$WORK/case.txt"; expect_blocked "a connection-string Pwd" "$s"
s="$(rand 16)"; printf '      + pwd = "%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "pwd" "$s"
s="$(rand 16)"; printf '        "pass": "%s",\n' "$s" > "$WORK/case.txt"; expect_blocked "pass inside a heredoc" "$s"
s="$(rand 30)"; printf '      + value = "%s!%s"\n' "$s" "$s" > "$WORK/case.txt"; expect_blocked "a long value with punctuation" "$s"
s="$(rand 40)"; printf '      + project_id = "sbp_%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a token under an id name" "$s"
s="$(rand 48)"; printf '      + session_id = "%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a long value under an id name" "$s"
mode="live"; s="$(rand 32)"; printf '      + value = "sk_%s_%s"\n' "$mode" "$s" > "$WORK/case.txt"; expect_blocked "an API key" "$s"
s="$(rand 24)"; printf '      + queue_name = "heydovo-staging-%s-from-wallet"\n' "$s" > "$WORK/case.txt"; expect_blocked "a token inside a queue-like name" "$s"
s="$(rand 24)"; printf 'module.platform.cloudflare_queue.secret_recheck: Creating... "%s%s"\n' "$s" "$s" > "$WORK/case.txt"; expect_blocked "a long value on a progress line" "$s"
s="$(rand 24)"; printf '      + secret_recheck_key = "%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a credential-named attribute" "$s"
s="$(rand 16)"; printf 'null_resource.sync: Creating... password: %s\n' "$s" > "$WORK/case.txt"; expect_blocked "a password after a progress line" "$s"
s="$(rand 16)"; printf 'random_password.db_password: Creation complete after 0s [id=none] result: %s\n' "$s" > "$WORK/case.txt"; expect_blocked "a value after a completed step" "$s"
s="$(rand 16)"; printf '        db.password: Creating%s\n' "$s" > "$WORK/case.txt"; expect_blocked "an indented line shaped like a step" "$s"
s="$(rand 20)"; printf 'random_string.webhook_secret: Creation complete after 0s [id=%s]\n' "$s" > "$WORK/case.txt"; expect_blocked "a secret as a random resource's id" "$s"
s="$(rand 40)"; printf '│ GET "https://api.cloudflare.com/client/v4/accounts/x?token=%s": 403\n' "$s" > "$WORK/case.txt"; expect_blocked "a token in a Cloudflare API query" "$s"
s="$(rand 40)"; printf '│ GET "https://api.cloudflare.com/client/v4/accounts/abc/cfd_tunnel/%s": 403\n' "$s" > "$WORK/case.txt"; expect_blocked "a secret as a Cloudflare API path segment" "$s"
s="$(rand 44)"; printf '      + value = "http://api.cloudflare.com/client/v4/%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a plain-http look-alike of the Cloudflare API" "$s"
s="$(rand 44)"; printf '      + value = "https://api.cloudflare.com.evil.example/client/v4/%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a look-alike Cloudflare API host" "$s"
s="$(rand 44)"; printf '      + value = "https://developers.cloudflare.com/api/%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a secret in a Cloudflare docs path" "$s"
s="$(rand 64 | tr 'A-Z' 'a-z' | tr -dc 'a-f0-9' | head -c 32)"; printf '      + value = "https://developers.cloudflare.com/api/%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a lowercase hex id in a Cloudflare docs path" "$s"
s="$(rand 44)"; printf '      + value = "https://%s/path"\n' "$s" > "$WORK/case.txt"; expect_blocked "a token as a URL host" "$s"
s="$(rand 30 | tr 'A-Z' 'a-z')"; printf '      + value = "https://%s.example.org/path/to/a/long/enough/page"\n' "$s" > "$WORK/case.txt"; expect_blocked "a token as a subdomain" "$s"
s="correct-horse-battery-staple-orbit-lantern-quartz"; printf '      + value = "%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a lowercase passphrase" "$s"
s="$(rand 64 | tr 'A-Z0-9' 'a-ja-j' | tr -dc 'a-z' | head -c 16)-$(rand 64 | tr 'A-Z0-9' 'a-ja-j' | tr -dc 'a-z' | head -c 12)-$(rand 64 | tr 'A-Z0-9' 'a-ja-j' | tr -dc 'a-z' | head -c 16)"; printf '      + value = "%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "random lowercase with dashes" "$s"
s="$(rand 64 | tr 'A-Z0-9' 'a-ja-j' | tr -dc 'a-z' | head -c 44)"; printf '  + resource "cloudflare_queue" "q" { value = "%s" }\n' "$s" > "$WORK/case.txt"; expect_blocked "a long value after a block header" "$s"
s="$(rand 64 | tr 'A-Z0-9' 'a-ja-j' | tr -dc 'a-z' | head -c 44)"; printf '      + value = "%s_%s"\n' "$s" "$s" > "$WORK/case.txt"; expect_blocked "a long lowercase value with underscores" "$s"
s="$(rand 64 | tr 'A-Z0-9' 'a-ja-j' | tr -dc 'a-z' | head -c 44)"; printf '  on x.tf line 3, in resource "cloudflare_queue" "q": "%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "a long value after an error location" "$s"
s="order-booking-service-from-wallet-$(rand 64 | tr 'A-Z0-9' 'a-ja-j' | tr -dc 'a-z' | head -c 10)"; printf '      + value = "%s"\n' "$s" > "$WORK/case.txt"; expect_blocked "one foreign word in an own-looking name" "$s"

# Personal email addresses are removed from the file itself, then the output may be shown.
expect_redacted() {
  name="$1"
  secret="$2"
  if ! out="$(sh "$SCAN" "$WORK/case.txt" 2>&1)"; then
    echo "FAIL: $name was blocked instead of hidden" >&2
    fail=1
  fi
  if grep -q "$secret" "$WORK/case.txt" || ! grep -q "email hidden" "$WORK/case.txt"; then
    echo "FAIL: $name was not hidden in the file" >&2
    fail=1
  fi
  case "$out" in
    *"$secret"*) echo "FAIL: the scan printed the address ($name)" >&2; fail=1 ;;
  esac
}
s="$(rand 12 | tr 'A-Z' 'a-z')"; printf 'Error: destination address %s.private@gmail.com is not verified\n' "$s" > "$WORK/case.txt"; expect_redacted "a personal email address in an error" "$s"
s="$(rand 12 | tr 'A-Z' 'a-z')"; printf '      + email = "%s@outlook.fr"\n' "$s" > "$WORK/case.txt"; expect_redacted "a personal email address in a plan" "$s"
s="$(rand 12 | tr 'A-Z' 'a-z')"; printf 'Error: rule for %s%%40gmail.com failed\n' "$s" > "$WORK/case.txt"; expect_redacted "a URL-encoded email address" "$s"
s="$(rand 12 | tr 'A-Z' 'a-z')"; printf 'Error: contact %s+tag@Gmail.COM and josé.%s@bücher.de\n' "$s" "$s" > "$WORK/case.txt"; expect_redacted "uppercase, +tag and non-ASCII addresses" "$s"
s="$(rand 16)"; printf 'Error: dial postgres://postgres:%s!tail@db.abc.supabase.co:5432/postgres: refused\n' "$s" > "$WORK/case.txt"; expect_blocked "a URL password next to an address-like host" "$s"
s="$(rand 24)"; printf 'Error: owner%s@gmail.com password = "%s"\n' "$s" "$s" > "$WORK/case.txt"; expect_blocked "an address and a secret on one line" "$s"
printf '      + value = "ops@heydovo.com"\n' > "$WORK/case.txt"; sh "$SCAN" "$WORK/case.txt" > /dev/null 2>&1 && grep -q "ops@heydovo.com" "$WORK/case.txt" || { echo "FAIL: an own address was changed or blocked" >&2; fail=1; }

if [ "$fail" -ne 0 ]; then
  exit 1
fi
echo "OK: the plan scan passes a clean plan and blocks 39 kinds of secret and hides 4 kinds of personal address without printing them"
