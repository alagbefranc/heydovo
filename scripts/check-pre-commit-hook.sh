#!/bin/sh
# Proves the pre-commit hook blocks a staged secret and lets a clean change through.
# Run by CI (secret scan job). The fake secret is built at run time, so this file holds none.
set -eu

HOOK="$(cd "$(dirname "$0")/.." && pwd)/.githooks/pre-commit"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cd "$WORK"
git init -q .
git config user.email "hook-check@example.invalid"
git config user.name "Hook check"

# Clean change: must pass.
echo "ENVIRONMENT=dev" > settings.txt
git add settings.txt
if ! "$HOOK"; then
  echo "FAIL: the hook blocked a clean change" >&2
  exit 1
fi

# A Stripe-shaped live key (random, never valid): must be blocked.
mode="live"
random="$(head -c 64 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)"
printf 'STRIPE_SECRET_KEY = "sk_%s_%s"\n' "$mode" "$random" > leak.txt
git add leak.txt
if out="$("$HOOK" 2>&1)"; then
  echo "FAIL: the hook let a secret through" >&2
  exit 1
fi
# It must have blocked because of the secret, not because of some other failure.
case "$out" in
  *"found what looks like a secret"*) ;;
  *) echo "FAIL: the hook failed for another reason: $out" >&2; exit 1 ;;
esac
case "$out" in
  *"$random"*) echo "FAIL: the hook printed the secret" >&2; exit 1 ;;
esac

echo "pre-commit hook: blocks a secret, passes a clean change"
