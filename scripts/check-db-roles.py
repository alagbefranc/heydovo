#!/usr/bin/env python3
"""Checks scripts/db-roles.py on a throwaway database (run by scripts/db-test.sh): a password set
as a SCRAM verifier lets the runtime role log in with it and nothing else, the role's settings are
reset, and a session opened with the old password is ended. The passwords live only in this
process. Exits 0 when all holds."""
import importlib.util
import os
import subprocess
import sys
import time

spec = importlib.util.spec_from_file_location(
    "db_roles", os.path.join(os.path.dirname(os.path.abspath(__file__)), "db-roles.py")
)
roles = importlib.util.module_from_spec(spec)
spec.loader.exec_module(roles)

ROLE = "svc_user_app"


def psql(sql, **env):
    return subprocess.run(
        ["psql", "-X", "-At", "-c", sql], env=dict(os.environ, **env), capture_output=True, text=True
    )


def settings():
    own = psql(f"select coalesce(rolconfig::text, 'none') from pg_roles where rolname = '{ROLE}'")
    per_database = psql(
        "select count(*) from pg_db_role_setting s join pg_roles r on r.oid = s.setrole"
        f" where r.rolname = '{ROLE}'"
    )
    return own.stdout.strip(), per_database.stdout.strip()


# A role with settings of its own and a session open with its first password.
planted = [
    psql(f"alter role {ROLE} set search_path = public"),
    psql(f"alter role {ROLE} in database postgres set search_path = public, pg_temp"),
]
first = roles.new_password()
roles.set_role_password(ROLE, first)
planted.append(psql(f"alter role {ROLE} set search_path = public"))  # set_role_password reset it
before = settings()


def sleeping_session(role, password):
    return subprocess.Popen(
        ["psql", "-X", "-At", "-c", "select pg_sleep(60)"],
        env=dict(os.environ, PGUSER=role, PGPASSWORD=password),
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )


# Another role's session, which ending ROLE's sessions must leave alone.
OTHER = "svc_auth_app"
other_password = roles.new_password()
roles.set_role_password(OTHER, other_password)
other_session = sleeping_session(OTHER, other_password)
old_session = sleeping_session(ROLE, first)
for _ in range(50):
    seen = psql(
        f"select count(*) from pg_stat_activity where usename in ('{ROLE}', '{OTHER}')"
    ).stdout.strip()
    if seen == "2":
        break
    time.sleep(0.2)

# The rotation, as db-roles.py does it.
password = roles.new_password()
roles.set_role_password(ROLE, password)
ended = roles.end_sessions(ROLE)
try:
    old_session.wait(timeout=10)
except subprocess.TimeoutExpired:
    old_session.kill()
other_alive = other_session.poll() is None
other_session.kill()
other_session.wait()

who = psql("select current_user", PGUSER=ROLE, PGPASSWORD=password)
wrong = psql("select 1", PGUSER=ROLE, PGPASSWORD="not-the-password")
old = psql("select 1", PGUSER=ROLE, PGPASSWORD=first)
own, per_database = settings()

checks = {
    "the test set up its settings and old session": all(r.returncode == 0 for r in planted)
    and before == ("{search_path=public}", "1")
    and seen == "2",
    "logs in with the new password": who.returncode == 0 and who.stdout.strip() == ROLE,
    "refuses another password": wrong.returncode != 0,
    "refuses the old password": old.returncode != 0,
    "its own settings are reset": own == "none",
    "its per-database settings are reset": per_database == "0",
    "a session open with the old password is ended": ended == 1 and old_session.returncode not in (0, None),
    "another role's session is left alone": other_alive,
    "the verifier is not the password": password not in roles.scram_verifier(password),
}
for name, held in checks.items():
    print(f"{'ok' if held else 'not ok'} - role password: {name}")
sys.exit(0 if all(checks.values()) else 1)
