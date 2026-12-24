#!/usr/bin/env python3
"""The role-password and Hyperdrive job (D-054, D-059), run by .github/workflows/db-roles.yml.

For each service runtime role svc_<name>_app it:
  1. generates a new random password, never printed or written to disk;
  2. sets it as a SCRAM-SHA-256 verifier, so the password itself never reaches Postgres or its
     logs (`log_statement = ddl` would log a plain ALTER ROLE ... PASSWORD), and resets the
     role's own settings (ALTER ROLE ... RESET ALL: a runtime role may change them, D-059);
  3. writes it into that service's Hyperdrive config (heydovo-<env>-<schema>, query caching off, about
     CONNECTIONS_PER_SERVICE connections to the database),
     creating or updating it through the Cloudflare API;
  4. once Hyperdrive has the new password, ends the role's open sessions, so an old password
     stops working at once rather than at the next reconnect (Hyperdrive reconnects by itself).
Prints only role names, config names, ids and counts.

Connection to Postgres: the libpq variables (PGHOST, PGUSER, PGPASSWORD, PGSSLMODE=verify-full,
...), as for scripts/db-migrate.sh, with the same rule: a database not on this machine needs a
verified TLS connection. Cloudflare: CLOUDFLARE_API_TOKEN (Hyperdrive Edit) and
CLOUDFLARE_ACCOUNT_ID. Hyperdrive's origin: HYPERDRIVE_HOST (Supabase's direct connection host).

  python3 scripts/db-roles.py --env staging            set passwords and Hyperdrive configs
  python3 scripts/db-roles.py --env staging --roles-only   passwords only (local tests)
"""
import argparse
import base64
import time
import hashlib
import hmac
import json
import os
import re
import secrets
import subprocess
import sys
import urllib.error
import urllib.request
from http.client import HTTPException

# The schemas and roles of infra/db/migrations/0002 (schema, role stem).
SERVICES = [
    ("users", "user"), ("authsec", "auth"), ("vendors", "vendor"), ("catalogue", "catalogue"),
    ("orders", "orders"), ("wallet", "wallet"), ("delivery", "delivery"), ("notify", "notify"),
    ("reviews", "reviews"), ("admin", "admin"), ("messaging", "messaging"), ("agent", "agent"),
    ("analytics", "analytics"),
    # 0005: the ops-monitor Worker's read-only login (D-061); it has no schema, so "monitor" here
    # only names its Hyperdrive config (heydovo-<env>-monitor).
    ("monitor", "monitor"),
]
SCRAM_ITERATIONS = 4096
# The connections one service's Hyperdrive config keeps to the database (a soft limit; Cloudflare's
# minimum is 5). Its default is 60 for each config, and staging's database takes 60 in total
# (`max_connections`), so a few busy services left none for the others (D-227). Raise it here, not in
# the dashboard: every password rotation writes this value again.
CONNECTIONS_PER_SERVICE = 5


def scram_verifier(password: str, salt: bytes | None = None, iterations: int = SCRAM_ITERATIONS) -> str:
    """The SCRAM-SHA-256 verifier Postgres stores (RFC 5802, RFC 7677), as `\\password` builds it."""
    salt = salt or secrets.token_bytes(16)
    salted = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    client_key = hmac.new(salted, b"Client Key", hashlib.sha256).digest()
    stored_key = hashlib.sha256(client_key).digest()
    server_key = hmac.new(salted, b"Server Key", hashlib.sha256).digest()
    b64 = lambda raw: base64.b64encode(raw).decode("ascii")
    return f"SCRAM-SHA-256${iterations}:{b64(salt)}${b64(stored_key)}:{b64(server_key)}"


def new_password() -> str:
    # 32 random bytes; URL-safe, so it needs no escaping in a connection string.
    return secrets.token_urlsafe(32)


def require_safe_connection(env=None) -> None:
    """The rule of scripts/db-connection.sh: the database is named only by PGHOST, and one that
    is not on this machine is reached over verified TLS, since this connects as an administrator."""
    env = os.environ if env is None else env
    if any(env.get(name) for name in ("PGSERVICE", "PGSERVICEFILE", "PGHOSTADDR")):
        raise SystemExit("Unset PGSERVICE, PGSERVICEFILE and PGHOSTADDR; name the database with PGHOST")
    host = env.get("PGHOST", "")
    if "," in host:
        raise SystemExit("Name one database host in PGHOST, not a list")
    if host in ("", "127.0.0.1", "localhost", "::1") or host.startswith("/"):
        return
    if env.get("PGSSLMODE") not in ("verify-full", "verify-ca"):
        raise SystemExit("PGHOST is not this machine: set PGSSLMODE=verify-full and PGSSLROOTCERT")


def psql(sql: str) -> str:
    """Runs SQL as the libpq user, in one transaction. The text travels on stdin, never on a
    command line. Returns what it prints. On failure it prints psql's error lines with any SCRAM
    verifier removed (not the password, but material to guess it from) and raises."""
    done = subprocess.run(
        ["psql", "-X", "-q", "-At", "-1", "-v", "ON_ERROR_STOP=1"],
        input=sql, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    if done.returncode != 0:
        print(re.sub(r"SCRAM-SHA-256\$\S+", "[verifier]", done.stderr).strip(), file=sys.stderr)
        raise subprocess.CalledProcessError(done.returncode, "psql")
    return done.stdout


def set_role_password(role: str, password: str) -> None:
    if not re.fullmatch(r"svc_[a-z]+_app", role):
        raise ValueError(f"not a runtime role: {role}")
    verifier = scram_verifier(password)
    psql(
        "set client_min_messages = warning;\n"
        f"alter role {role} with password '{verifier}';\n"
        # Both the role-wide settings and the per-database ones a role may set on itself.
        f"alter role {role} reset all;\n"
        f"alter role {role} in database postgres reset all;\n"
    )


def end_sessions(role: str) -> int:
    """Ends the role's open sessions (a leaked password's session would otherwise outlive the
    rotation). Returns how many were signalled to end; a session that is not allowed to be ended
    is an error (permission denied), one already gone is simply not counted."""
    if not re.fullmatch(r"svc_[a-z]+_app", role):
        raise ValueError(f"not a runtime role: {role}")
    # The sessions are chosen first (materialized), so pg_terminate_backend never runs on a row
    # of another role: Postgres may evaluate the conditions of one WHERE in any order.
    out = psql(
        "with targets as materialized (\n"
        f"  select pid from pg_stat_activity where usename = '{role}' and pid <> pg_backend_pid()\n"
        ") select count(*) filter (where pg_terminate_backend(pid)) from targets;\n"
    )
    return int(out.strip().splitlines()[-1])


class Cloudflare:
    def __init__(self, token: str, account: str, dry_run: bool = False):
        if not re.fullmatch(r"[0-9a-f]{32}", account):
            raise ValueError("CLOUDFLARE_ACCOUNT_ID is not a 32-character hex id")
        self.token, self.account, self.dry_run = token, account, dry_run

    def call(self, method: str, path: str, body: dict | None = None) -> dict:
        url = f"https://api.cloudflare.com/client/v4/accounts/{self.account}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        request = urllib.request.Request(url, data=data, method=method)
        request.add_header("Authorization", f"Bearer {self.token}")
        request.add_header("Content-Type", "application/json")
        if not url.startswith("https://api.cloudflare.com/"):
            raise ValueError("only the Cloudflare API is called")
        # Never let a password the request carried come back in an error message: scrub first,
        # then shorten, so no part of it survives the cut.
        password = (body or {}).get("origin", {}).get("password")

        def scrub(text: str) -> str:
            return (text.replace(password, "[hidden]") if password else text)[:500]

        try:
            # The URL is a fixed https prefix plus a checked account id and path (above).
            with urllib.request.urlopen(request, timeout=60) as response:  # nosemgrep: python.lang.security.audit.dynamic-urllib-use-detected.dynamic-urllib-use-detected
                answer = json.load(response)
        except urllib.error.HTTPError as error:
            detail = scrub(error.read().decode("utf-8", "replace"))
            raise RuntimeError(f"Cloudflare {method} {path}: HTTP {error.code}: {detail}") from None
        except (OSError, ValueError, HTTPException) as error:
            # A timeout, a reset connection or an answer that is not JSON: worth a retry.
            raise RuntimeError(f"Cloudflare {method} {path}: {scrub(repr(error))}") from None
        if not isinstance(answer, dict) or not answer.get("success"):
            errors = answer.get("errors") if isinstance(answer, dict) else answer
            raise RuntimeError(f"Cloudflare {method} {path}: {scrub(json.dumps(errors))}")
        return answer

    def hyperdrive_configs(self) -> dict:
        found = {}
        page = 1
        while True:
            answer = self.call("GET", f"/hyperdrive/configs?page={page}&per_page=100")
            results = answer.get("result") or []
            for config in results:
                if isinstance(config, dict) and isinstance(config.get("name"), str):
                    found[config["name"]] = config.get("id")
            if len(results) < 100:
                return found
            page += 1

    def put_hyperdrive(self, existing: dict, name: str, host: str, user: str, password: str) -> str:
        body = {
            "name": name,
            "origin": {
                "host": host, "port": 5432, "database": "postgres",
                "user": user, "password": password, "scheme": "postgres",
            },
            # Query caching off for every service config (docs/SECURITY.md, Platform).
            "caching": {"disabled": True},
            "origin_connection_limit": CONNECTIONS_PER_SERVICE,
        }
        if self.dry_run:
            return existing.get(name, "(would be created)")
        last = None
        for attempt in range(3):
            try:
                if attempt > 0 and name not in existing:
                    # A create that failed without an answer may still have happened: look again,
                    # so the retry updates it instead of making a second config of the same name.
                    existing.update(self.hyperdrive_configs())
                if name in existing:
                    answer = self.call("PUT", f"/hyperdrive/configs/{existing[name]}", body)
                else:
                    answer = self.call("POST", "/hyperdrive/configs", body)
                result = answer.get("result")
                config_id = result.get("id") if isinstance(result, dict) else None
                if not isinstance(config_id, str):
                    raise RuntimeError(f"Cloudflare gave no id for {name}")
                existing[name] = config_id
                return config_id
            except RuntimeError as error:
                last = error
                time.sleep(5 * (attempt + 1))
        raise last


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--env", required=True, choices=["staging", "prod"])
    parser.add_argument("--roles-only", action="store_true", help="set passwords, skip Hyperdrive")
    parser.add_argument("--dry-run", action="store_true", help="change nothing in Cloudflare")
    args = parser.parse_args()

    require_safe_connection()
    cloudflare = None
    if not args.roles_only:
        token = os.environ.get("CLOUDFLARE_API_TOKEN", "")
        host = os.environ.get("HYPERDRIVE_HOST", "")
        if not token or not host:
            print("CLOUDFLARE_API_TOKEN and HYPERDRIVE_HOST are needed", file=sys.stderr)
            return 1
        if not re.fullmatch(r"db\.[a-z0-9]{20}\.supabase\.co", host):
            print("HYPERDRIVE_HOST must be Supabase's direct host, db.<project ref>.supabase.co", file=sys.stderr)
            return 1
        cloudflare = Cloudflare(token, os.environ.get("CLOUDFLARE_ACCOUNT_ID", ""), args.dry_run)
        try:
            existing = cloudflare.hyperdrive_configs()
        except RuntimeError as error:
            print(f"Nothing changed: cannot list the Hyperdrive configs: {error}", file=sys.stderr)
            return 1

    # A Hyperdrive update that fails after its password changed leaves that service unable to
    # connect until a re-run: retry it, carry on with the others, and name every one that failed.
    failed = []
    for schema, stem in SERVICES:
        role = f"svc_{stem}_app"
        password = new_password()
        if args.dry_run:
            line = f"{role}: (dry run)"
        else:
            try:
                set_role_password(role, password)
            except subprocess.CalledProcessError:
                failed.append(role)
                print(f"{role}: password NOT set (nothing changed for it)")
                continue
            line = f"{role}: password set"
        in_hyperdrive = True
        if cloudflare:
            name = f"heydovo-{args.env}-{schema}"
            try:
                config_id = cloudflare.put_hyperdrive(existing, name, host, role, password)
                line += f"; Hyperdrive {name} = {config_id}"
            except RuntimeError as error:
                failed.append(name)
                in_hyperdrive = False
                line += f"; Hyperdrive {name} NOT updated: {error}"
            except Exception as error:  # anything unforeseen: no detail, it could carry the body
                failed.append(name)
                in_hyperdrive = False
                line += f"; Hyperdrive {name} NOT updated: {type(error).__name__}"
        # Old sessions end only once Hyperdrive has the new password, so a failed update leaves
        # the service running on its open connections until the re-run.
        if in_hyperdrive and not args.dry_run:
            try:
                line += f"; {end_sessions(role)} old session(s) ended"
            except subprocess.CalledProcessError:
                failed.append(f"{role} (old sessions)")
                line += "; old sessions NOT ended"
        print(line)
        del password
    if failed:
        print(f"Run the job again: {', '.join(failed)} not done.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
