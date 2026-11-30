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
  # The R2 key scoped to the heydovo-tfstate bucket (D-057: the owner chose it over keys derived
  # from the Terraform token, which would reach every bucket).
  if [ -z "$key_id" ] || [ -z "$secret" ]; then
    echo "::error::Add TF_STATE_ACCESS_KEY_ID and TF_STATE_SECRET_ACCESS_KEY (an R2 key for the heydovo-tfstate bucket) to the staging-infra environment."
    exit 1
  fi
  echo "::add-mask::$key_id"
  echo "::add-mask::$secret"
  {
    echo "AWS_ACCESS_KEY_ID=$key_id"
    echo "AWS_SECRET_ACCESS_KEY=$secret"
  } >> "$GITHUB_ENV"
}

# The fingerprint of what a saved plan would do, sensitive values included (from `terraform show
# -json`, never printed; only the SHA-256 is): every resource change (address, actions, before,
# after, unknowns, replacements, imports), every output change, the input variables, and anything
# deferred or invoked outside the resource changes, with the plan's verdict flags. The rest of the
# plan JSON (timestamp, the prior state read from the providers, relevant attributes) differs
# between two plans of the same change, so it is left out. The apply job refuses to run unless
# its own plan has the same fingerprint as the one the plan job showed.
plan_digest() {
  terraform show -json "$1" | python3 -c '
import hashlib, json, sys
plan = json.load(sys.stdin)
key = lambda change: (change.get("address", ""), change.get("deposed", ""))
canonical = json.dumps({
    "resource_changes": sorted(plan.get("resource_changes", []), key=key),
    "output_changes": plan.get("output_changes", {}),
    "variables": plan.get("variables", {}),
    "deferred_changes": plan.get("deferred_changes", []),
    "action_invocations": plan.get("action_invocations", []),
    "applyable": plan.get("applyable"),
    "errored": plan.get("errored"),
    "complete": plan.get("complete"),
}, sort_keys=True)
print(hashlib.sha256(canonical.encode()).hexdigest())
'
}

case "${1:-}" in
  install) install_tools ;;
  state-credentials) state_credentials ;;
  plan-digest) plan_digest "$2" ;;
  *) echo "usage: infra-ci.sh install|state-credentials|plan-digest <plan>" >&2; exit 2 ;;
esac
