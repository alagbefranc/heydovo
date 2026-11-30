#!/usr/bin/env python3
"""Supabase project access for CI (D-059: the database accepts only Hyperdrive and CI).

  pooler-host     print the project's session pooler host (for PGHOST)
  allow-runner    allow Cloudflare's IP ranges (Hyperdrive) and this runner's own address
  reset           allow Cloudflare's IP ranges only; run at the end of every job, always

Needs SUPABASE_ACCESS_TOKEN and SUPABASE_PROJECT_REF. The restriction list replaces the old one
each time, so a job that died before `reset` leaves its address only until the next job. After
applying, the list is read back and must match, or the command fails. A failed API call (an error
answer, a timeout) is tried three times in all. Prints no secret. Tests: scripts/test_db_scripts.py.
"""
import ipaddress
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from http.client import HTTPException

API = "https://api.supabase.com/v1/projects"
ALLOWED = ("https://api.supabase.com/", "https://api.cloudflare.com/", "https://www.cloudflare.com/cdn-cgi/trace")
ATTEMPTS = 3


class ApiError(Exception):
    """An API call that failed in a way worth trying again."""


def http(method, url, token=None, body=None, raw=False):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = urllib.request.Request(url, data=data, method=method)
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    if data is not None:
        request.add_header("Content-Type", "application/json")
    if not url.startswith(ALLOWED):
        raise SystemExit("only the Supabase and Cloudflare APIs are called")
    where = f"{method} {url.split('?')[0]}"
    try:
        # The URL is one of the fixed https prefixes above plus a checked project ref.
        with urllib.request.urlopen(request, timeout=60) as response:  # nosemgrep: python.lang.security.audit.dynamic-urllib-use-detected.dynamic-urllib-use-detected
            text = response.read().decode("utf-8")
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace")[:300]
        raise ApiError(f"{where}: HTTP {error.code}: {detail}") from None
    except (OSError, HTTPException) as error:  # a timeout, a refused, reset or cut connection
        raise ApiError(f"{where}: {error!r}"[:300]) from None
    if raw:
        return text
    try:
        return json.loads(text) if text else {}
    except ValueError:
        raise ApiError(f"{where}: the answer is not JSON") from None


def cloudflare_ranges():
    answer = http("GET", "https://api.cloudflare.com/client/v4/ips")
    result = answer.get("result") if isinstance(answer, dict) else None
    if not isinstance(result, dict):
        raise ApiError("Cloudflare's IP list has no result")
    try:
        v4 = [ipaddress.IPv4Network(c) for c in result.get("ipv4_cidrs") or []]
        v6 = [ipaddress.IPv6Network(c) for c in result.get("ipv6_cidrs") or []]
    except ValueError:
        raise SystemExit("Cloudflare's IP list holds something that is not a range") from None
    if not v4 or not v6:
        raise SystemExit("Cloudflare's IP list came back empty")
    # Cloudflare's published ranges are /12 to /22 (IPv4) and /29 to /32 (IPv6); anything much
    # broader means the list is not what it should be.
    if any(n.prefixlen < 10 for n in v4) or any(n.prefixlen < 24 for n in v6):
        raise SystemExit("Cloudflare's IP list holds a range broader than expected; not applying it")
    return [str(n) for n in v4], [str(n) for n in v6]


def runner_address():
    trace = http("GET", "https://www.cloudflare.com/cdn-cgi/trace", raw=True)
    match = re.search(r"^ip=(\S+)$", trace, re.M)
    if not match:
        raise SystemExit("could not tell this runner's address")
    return ipaddress.ip_address(match.group(1))


def apply(token, ref, v4, v6):
    http("POST", f"{API}/{ref}/network-restrictions/apply", token,
         {"dbAllowedCidrs": v4, "dbAllowedCidrsV6": v6})
    # Wait until Supabase reports the list in force, so the next step does not race it.
    for _ in range(30):
        answer = http("GET", f"{API}/{ref}/network-restrictions", token)
        config = answer.get("config") if isinstance(answer, dict) else None
        if not isinstance(config, dict):
            raise ApiError("the network restrictions answer has no config")
        got_v4 = sorted(config.get("dbAllowedCidrs") or [])
        got_v6 = sorted(config.get("dbAllowedCidrsV6") or [])
        if got_v4 == sorted(v4) and got_v6 == sorted(v6) and answer.get("status") in (None, "applied"):
            print(f"network restrictions: {len(v4)} IPv4 and {len(v6)} IPv6 ranges allowed")
            return
        time.sleep(4)
    raise SystemExit("the network restrictions were not in force after two minutes")


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ("pooler-host", "allow-runner", "reset"):
        raise SystemExit(__doc__)
    token = os.environ.get("SUPABASE_ACCESS_TOKEN", "")
    ref = os.environ.get("SUPABASE_PROJECT_REF", "")
    if not token:
        raise SystemExit("SUPABASE_ACCESS_TOKEN is not set")
    if not re.fullmatch(r"[a-z0-9]{20}", ref):
        raise SystemExit("SUPABASE_PROJECT_REF is not a project ref")

    for attempt in range(1, ATTEMPTS + 1):
        try:
            return run(sys.argv[1], token, ref)
        except ApiError as error:
            print(f"attempt {attempt} of {ATTEMPTS} failed: {error}", file=sys.stderr)
            if attempt == ATTEMPTS:
                raise SystemExit(f"{sys.argv[1]} failed; see the dashboard (Database settings → Network restrictions)") from None
            time.sleep(10 * attempt)


def run(command, token, ref):
    if command == "pooler-host":
        answer = http("GET", f"{API}/{ref}/config/database/pooler", token)
        entries = answer if isinstance(answer, list) else [answer]
        hosts = [e.get("db_host") for e in entries if isinstance(e, dict) and e.get("database_type") == "PRIMARY"]
        host = hosts[0] if hosts else ""
        if not re.fullmatch(r"[a-z0-9.-]+\.pooler\.supabase\.com", host or ""):
            raise SystemExit("no session pooler host in Supabase's answer")
        print(host)
        return

    v4, v6 = cloudflare_ranges()
    if command == "allow-runner":
        address = runner_address()
        if address.version == 4:
            v4 = v4 + [f"{address}/32"]
        else:
            v6 = v6 + [f"{address}/128"]
    apply(token, ref, v4, v6)


if __name__ == "__main__":
    main()
