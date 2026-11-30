#!/bin/sh
# Setup steps shared by the infra workflow's jobs (.github/workflows/infra.yml).
#   infra-ci.sh install            Terraform and gitleaks, checksum-verified, onto $RUNNER_TEMP/bin
#   infra-ci.sh state-credentials  the R2 state keys, masked, into $GITHUB_ENV
#   infra-ci.sh plan-digest <plan> the SHA-256 of what a saved plan would do
# Never prints a secret.
set -eu

install_tools() {
  bin="$RUNNER_TEMP/bin"
  mkdir -p "$bin"
  curl -sSfL -o "$RUNNER_TEMP/terraform.zip" \
    "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_amd64.zip"
  echo "${TERRAFORM_SHA256}  $RUNNER_TEMP/terraform.zip" | sha256sum --check --strict
  unzip -q -o "$RUNNER_TEMP/terraform.zip" terraform -d "$bin"
  curl -sSfL -o "$RUNNER_TEMP/gitleaks.tar.gz" \
    "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz"
  echo "${GITLEAKS_SHA256}  $RUNNER_TEMP/gitleaks.tar.gz" | sha256sum --check --strict
  tar -xzf "$RUNNER_TEMP/gitleaks.tar.gz" -C "$bin" gitleaks
  echo "$bin" >> "$GITHUB_PATH"
}

state_credentials() {
  key_id="${STATE_KEY_ID:-}"
  secret="${STATE_SECRET:-}"
  if [ -n "$key_id" ] && [ -n "$secret" ]; then
    : # The bucket-scoped R2 key.
  elif [ -n "$key_id" ] || [ -n "$secret" ]; then
    echo "::error::Set both TF_STATE_ACCESS_KEY_ID and TF_STATE_SECRET_ACCESS_KEY, or neither."
    exit 1
  elif [ "${STATE_FROM_TOKEN:-}" = "true" ]; then
    # Only when the owner opts in (D-054, proposed): the Terraform token's id and the SHA-256 of
    # its value work as R2 S3 keys. They carry the token's R2 access, which covers every bucket.
    verify() {
      curl -sSf -o "$RUNNER_TEMP/verify.json" \
        -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$1" || return 1
      python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["result"]["id"])' \
        "$RUNNER_TEMP/verify.json"
      rm -f "$RUNNER_TEMP/verify.json"
    }
    key_id="$(verify https://api.cloudflare.com/client/v4/user/tokens/verify 2>/dev/null \
      || verify "https://api.cloudflare.com/client/v4/accounts/${TF_VAR_cloudflare_account_id}/tokens/verify")"
    secret="$(printf '%s' "$CLOUDFLARE_API_TOKEN" | sha256sum | cut -d' ' -f1)"
  else
    echo "::error::Add TF_STATE_ACCESS_KEY_ID and TF_STATE_SECRET_ACCESS_KEY (an R2 key for the heydovo-tfstate bucket) to the staging-infra environment, or set its TF_STATE_FROM_TOKEN variable to true (D-054)."
    exit 1
  fi
  echo "::add-mask::$key_id"
  echo "::add-mask::$secret"
  {
    echo "AWS_ACCESS_KEY_ID=$key_id"
    echo "AWS_SECRET_ACCESS_KEY=$secret"
  } >> "$GITHUB_ENV"
}

# A digest of everything a saved plan would do, sensitive values included (from `terraform show
# -json`, never printed), without the plan's own timestamp, so the apply job can prove its plan is
# the one the plan job showed. Prints only the SHA-256.
plan_digest() {
  terraform show -json "$1" | python3 -c '
import hashlib, json, sys
plan = json.load(sys.stdin)
plan.pop("timestamp", None)
print(hashlib.sha256(json.dumps(plan, sort_keys=True).encode()).hexdigest())
'
}

case "${1:-}" in
  install) install_tools ;;
  state-credentials) state_credentials ;;
  plan-digest) plan_digest "$2" ;;
  *) echo "usage: infra-ci.sh install|state-credentials|plan-digest <plan>" >&2; exit 2 ;;
esac
