#!/bin/sh
# Fails if Terraform's text output (plan, show or apply) holds anything shaped like a secret
# (docs/SECURITY.md, Infrastructure: no secret in state, plan output or CI logs).
# Usage: scan-plan-output.sh <file>. Prints line numbers and rule names only, never the matched text.
# Personal email addresses: once every secret rule below has passed on the original text, each
# address outside heydovo.com and the example domains is replaced, in the file itself, with
# "[email hidden]", so a provider's error that echoes the owner's inbox or a staff address (personal
# data, D-060) can still be shown; then a looser check blocks anything that still looks like one.
# Hiding first would remove the "@" the URL-password rule needs. Needs gitleaks on PATH (or
# GITLEAKS_BIN) and python3.
set -eu

FILE="$1"
GITLEAKS="${GITLEAKS_BIN:-gitleaks}"
SERVICES_FILE="$(cd "$(dirname "$0")/.." && pwd)/infra/terraform/modules/platform/services.json"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cp "$FILE" "$WORK/output.txt"

status=0

# 1. Known secret formats (API keys, tokens, private keys).
CONFIG="$(cd "$(dirname "$0")" && pwd)/gitleaks-plan.toml"
if ! "$GITLEAKS" dir --config "$CONFIG" --no-banner --redact --exit-code 1 --log-level error \
  --report-format json --report-path "$WORK/gitleaks.json" "$WORK/output.txt" > /dev/null 2>&1; then
  # The rule and line only (the report is redacted and never printed), so a blocked run can be
  # diagnosed.
  found="$(python3 -c 'import json,sys
try:
    hits = json.load(open(sys.argv[1]))
except Exception:
    hits = []
print(" ".join(sorted({"%s (%s)" % (h.get("StartLine"), h.get("RuleID")) for h in hits})))' "$WORK/gitleaks.json" 2>/dev/null || true)"
  echo "terraform output: gitleaks found what looks like a secret at line(s) ${found:-?}" >&2
  status=1
fi

# 2. Shapes gitleaks does not know: a credential-named value (plain, quoted, escaped JSON or a
# heredoc), a URL with a password in it, and a long opaque string. Terraform prints a sensitive
# value as "(sensitive value)" and an unknown one as "(known after apply)"; only those are allowed.
if ! python3 - "$WORK/output.txt" "$SERVICES_FILE" <<'PY'
import json, re, sys

NAME = r"(?:password|passwd|pwd|pass(?![a-z])|passphrase|secret|token|private_key|api_key|access_key|client_secret|signing_key|credential|credentials|authorization)"
SAFE = {"(sensitive value)", "(known after apply)", ""}
# The attribute name is the whole word before "=" or ":". Names that hold ids, references or
# settings rather than the secret itself are not credential names ("secrets_store_id",
# "same_site_cookie_attribute", "token_ttl").
assignment = re.compile(r'(?P<name>\\?"?[\w.-]*' + NAME + r'[\w.-]*)\\?"?\s*[=:]\s*(?P<value>.+)', re.I)
not_a_secret_name = re.compile(r"(?:_id|_ids|_name|_names|_attribute|_ttl|_type|_version|_enabled|_url|_count|_length)\\?\"?$", re.I)
heredoc = re.compile(r"[\w.-]*" + NAME + r"[\w.-]*\s*=\s*<<", re.I)
# Terraform's own progress lines during an apply ("module.platform.cloudflare_queue.secret_recheck:
# Creating..."): the whole line must be exactly that shape, from the first column to the end, so the
# credential-name rule can skip it (a resource address is not a credential name). The other rules
# still read it, and on the line of a credential-named or random_* resource the [id=...] must be a
# plain hex id or UUID.
ADDRESS = r"(?P<address>(?:module\.[\w-]+(?:\[[^\]]*\])?\.)*(?:data\.)?[a-z0-9_]+\.[a-z0-9_]+(?:\[\"[^\"]*\"\]|\[\d+\])?)"
ID = lambda n: r"(?: \[id=(?P<id" + n + r">[^\]\s]*)\])?"
ELAPSED = r"(?:\d+h)?(?:\d+m)?\d+s"
progress = re.compile(
    "^" + ADDRESS + r"(?: \(deposed object \w+\))?: (?:"
    r"(?:Creating|Modifying|Destroying|Reading|Importing|Preparing import|Refreshing state)\.\.\." + ID("1")
    + r"|Still (?:creating|modifying|destroying|reading)\.\.\." + ID("2") + r" \[" + ELAPSED + r" elapsed\]"
    + r"|(?:Creation|Modifications|Destruction|Read|Import) complete after " + ELAPSED + ID("3")
    + r")$")
plain_id = re.compile(r"[0-9a-f]{32}|[0-9a-f]{64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.I)
credential_address = re.compile(NAME + r"|(?:^|\.)random_", re.I)
url_password = re.compile(r"[a-z][a-z0-9+.-]*://[^/\s:@]*:[^@\s]+@", re.I)
conn_password = re.compile(r"(?:^|[;\s\"])(?:password|pwd)\s*=\s*(?!\()[^;\s\"]{4,}", re.I)
bearer = re.compile(r"\bbearer\s+[A-Za-z0-9._~+/=-]{8,}", re.I)
# A block header Terraform prints ("+ resource \"cloudflare_zero_trust_access_application\" \"admin\" {"):
# a resource or data source type and name, lowercase words and underscores from the configuration,
# never a value. Only a line of exactly that shape skips the long-string rule.
block_header = re.compile(r'^\s*(?:\u2502\s*\d+:\s*)?(?:[-+~]|-/\+|\+/-|<=)?\s*(?:resource|data) "[a-z][a-z0-9_]*" "[a-z0-9_]+" \{$')
# The same names in Terraform's error locations ("on email.tf line 12, in resource \"<type>\" \"<name>\":").
error_location = re.compile(r'^\s*(?:\u2502\s*)?on [\w./-]+ line \d+, in (?:resource|data) "[a-z][a-z0-9_]*" "[a-z0-9_]+":$')
# Email addresses: the owner's inbox and staff addresses are personal data and must never reach a
# public log, even inside a provider's error text. Only our own domain and the reserved example
# domains may appear.
email_address = re.compile(r"[A-Za-z0-9._%+-]+(?:@|%40)(?P<domain>(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})")
own_domain = re.compile(r"(?:^|\.)(?:heydovo\.com|example\.(?:com|org|net)|example|invalid|github\.com|cloudflare\.com)$", re.I)
# A long opaque string, except under names that hold hashes or ids (etag, aud, digest, *_id).
opaque = re.compile(r'(?P<name>[\w.-]+)?\s*[=:]?\s*"(?P<value>[A-Za-z0-9+/_=!:.-]{40,})"')
hash_name = re.compile(r"(?:etag|aud|audience|hash|digest|checksum|fingerprint|sha\d*|_id|^id)$", re.I)
# Our own resource names, such as a queue name (heydovo-staging-order-booking-service-from-wallet):
# dash-joined words that all come from a closed list, the words of the service names
# (infra/terraform/modules/platform/services.json) and a few fixed ones. A passphrase or a random
# lowercase string uses other words, so it is still caught.
OWN_WORDS = {"heydovo", "staging", "prod", "from", "dlq", "secret", "recheck", "wallet",
             "config", "oauth", "media", "docs", "evidence", "product", "images"}
for service in json.load(open(sys.argv[2], encoding="utf-8")):
    OWN_WORDS.update(service.split("-"))
def own_name(value):
    words = value.split("-")
    return len(words) >= 3 and all(word in OWN_WORDS for word in words)

def value_is_literal(raw):
    value = raw.strip().rstrip(",").strip()
    value = value.strip("\\").strip('"').strip("\\").strip()
    if value in SAFE or value.startswith("(sensitive") or value.startswith("(known after"):
        return False
    if value in ("null", "true", "false", "{", "[", "jsonencode(", "<<-EOT", "<<EOT"):
        return False
    return len(value) >= 6

# A Cloudflare API address the provider quotes in its errors, allowed only when every path segment
# is an id (32 hex, a UUID) or a short lowercase word, so nothing opaque can ride in its path.
_segment = r"(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z][a-z0-9_-]{0,31})"
cloudflare_api = re.compile(r"https://api\.cloudflare\.com/client/v4(?:/" + _segment + r")+")
# Cloudflare's documentation links in its API errors: each path segment a word of letters, "_"
# and "-", or 1 to 3 letters and digits ("r2"), so no token or hex id fits.
cloudflare_docs = re.compile(r"https://developers\.cloudflare\.com(?:/(?:[a-z][a-z_-]{0,40}|[a-z0-9]{1,3}))+/?")
# For the report only: a URL's registrable domain (its last two labels), named only when both are
# short lowercase words, so a token in the host is never printed.
url_domain = re.compile(r"https?://(?:[A-Za-z0-9-]+\.)*([a-z0-9-]{1,20}\.[a-z]{2,20})(?=[/:?#]|$)")
bad = []
for number, line in enumerate(open(sys.argv[1], encoding="utf-8", errors="replace"), start=1):
    # Which rules fired (names only, never the text), so a blocked output can still be diagnosed.
    rules = []
    step = progress.match(line.rstrip("\n"))
    if step:
        resource_id = step.group("id1") or step.group("id2") or step.group("id3") or ""
        if resource_id and credential_address.search(step.group("address")) and not plain_id.fullmatch(resource_id):
            rules.append("id")
        match = None
    else:
        match = assignment.search(line)
    if match and not not_a_secret_name.search(match.group("name")) and value_is_literal(match.group("value")):
        rules.append("credential-name")
    if heredoc.search(line):
        rules.append("heredoc")
    if url_password.search(line) or conn_password.search(line):
        rules.append("password-in-url")
    if bearer.search(line):
        rules.append("bearer")
    names_only = block_header.match(line.rstrip("\n")) or error_location.match(line.rstrip("\n"))
    for long_value in ([] if names_only else opaque.finditer(line)):
        name = (long_value.group("name") or "").strip('\\"')
        value = long_value.group("value")
        # Only plain hex of exactly 32 or 64 characters is excused under an id or hash name.
        plain_hex = re.fullmatch(r"[0-9a-f]{32}|[0-9a-f]{64}", value, re.I) is not None
        if own_name(value) or cloudflare_api.fullmatch(value) or cloudflare_docs.fullmatch(value):
            continue
        if not (hash_name.search(name) and plain_hex):
            # For a URL, a short registrable domain helps diagnose a blocked run; anything longer
            # could be the secret itself, so only "url" is said.
            domain = url_domain.match(value)
            if domain:
                rules.append(f"long-opaque url:{domain.group(1)}")
            elif value.startswith(("http://", "https://")):
                rules.append("long-opaque url")
            else:
                rules.append("long-opaque")
    if rules:
        bad.append(f"{number} ({', '.join(sorted(set(rules)))})")
if bad:
    print("terraform output: secret-shaped value at line(s) " + " ".join(bad), file=sys.stderr)
    sys.exit(1)
PY
then
  status=1
fi

# 3. Only when nothing secret-shaped was found: hide personal addresses in the file itself, then
# block if anything that still looks like one is left (an address in a form the first pattern
# does not take).
if [ "$status" -eq 0 ]; then
  if ! python3 - "$FILE" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path, encoding="utf-8", errors="replace").read()
ours = re.compile(r"(?:^|\.)(?:heydovo\.com|example\.(?:com|org|net)|example|invalid|github\.com|cloudflare\.com)$", re.I)
at = r"(?:@|%40|%2540)"
domain = r"(?P<domain>(?:[^\W_](?:[\w-]*[^\W_])?\.)+[^\W\d_]{2,})"
address = re.compile(r"[^\s\"'<>()\[\],;:@]+" + at + domain)
hidden = address.sub(lambda m: m.group(0) if ours.search(m.group("domain")) else "[email hidden]", text)
if hidden != text:
    open(path, "w", encoding="utf-8").write(hidden)
left = [m for m in re.finditer(at + domain, hidden) if not ours.search(m.group("domain"))]
if left:
    lines = sorted({hidden.count("\n", 0, m.start()) + 1 for m in left})
    print("terraform output: an email address could not be hidden at line(s) " + " ".join(map(str, lines)), file=sys.stderr)
    sys.exit(1)
PY
  then
    status=1
  fi
fi

if [ "$status" -eq 0 ]; then
  echo "terraform output: no secret-shaped values"
fi
exit "$status"
