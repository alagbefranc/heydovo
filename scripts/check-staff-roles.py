#!/usr/bin/env python3
"""Checks scripts/staff-roles.py on a throwaway database (run by scripts/db-test.sh after the
migrations): plan then apply for an addition, a role change and a removal with its audit row; the
three refusals inside the apply transaction (the records changed, a sign-in changed, a sign-in
became vendor staff), each leaving nothing behind; and that the Python state hash equals the one
the apply transaction computes. Made-up people and addresses only (example.test). Exits 0 when
all holds.

Supabase's Postgres image has only a minimal `auth.users` (Supabase Auth adds the rest when it
runs), so the columns the job reads are added here if missing, as whichever role may alter it."""
import contextlib
import hashlib
import importlib.util
import io
import os
import re
import subprocess
import sys
import uuid

spec = importlib.util.spec_from_file_location(
    "staff_roles", os.path.join(os.path.dirname(os.path.abspath(__file__)), "staff-roles.py"))
staff = importlib.util.module_from_spec(spec)
spec.loader.exec_module(staff)

NS = uuid.UUID("6f1d0c3e-2b7a-4c55-9e0e-5a7c1d2e3f40")
PEOPLE = {name: (str(uuid.uuid5(NS, name)), f"{name}@example.test")
          for name in ("owner", "sup", "fin", "ghost")}
FAKE_IDS = ", ".join(f"'{i}'" for i, _ in PEOPLE.values())
failed = 0


def psql(sql, user=None):
    env = None
    if user is not None:
        env = dict(os.environ, PGUSER=user)
    done = subprocess.run(["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"],
                          input=sql, text=True, capture_output=True, env=env)
    if done.returncode != 0:
        raise RuntimeError(done.stderr.strip())
    return done.stdout.strip()


def as_auth_admin(sql):
    """Changes auth.users (fake sign-ins only) as the login role, or by switching to the role that
    owns it, or, on Supabase's image, by signing in as the image's own admin user, whose password
    the image sets from the same POSTGRES_PASSWORD (postgres can neither alter auth.users nor switch
    into its owner there). Only on the throwaway database: db-test.sh runs this check there alone."""
    errors = []
    attempts = [(None, ""), (None, "set local role supabase_auth_admin;"),
                (None, "set local role supabase_admin;"),
                ("supabase_admin", ""), ("supabase_auth_admin", "")]
    for user, prefix in attempts:
        try:
            return psql(f"begin; {prefix}\n{sql}\ncommit;", user=user)
        except RuntimeError as error:
            errors.append(str(error).splitlines()[0] if str(error) else "error")
    raise RuntimeError("cannot change auth.users: " + " | ".join(errors))


def as_system(sql, role="svc_auth_app"):
    return psql(f"begin; set local role {role};\n"
                "select set_config('app.actor_kind', 'system', true);\n"
                f"{sql}\ncommit;").splitlines()[1:]


def check(ok, text):
    global failed
    print(("ok - " if ok else "not ok - ") + text)
    if not ok:
        failed = 1


def run_main(argv, secret, run_id):
    env = dict(os.environ, STAFF_ROLES=secret, GITHUB_RUN_ID=run_id)
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = staff.main(argv, env, staff.psql)
    return code, out.getvalue(), err.getvalue()


def plan_and_apply(secret, run_id):
    code, out, err = run_main(["plan"], secret, run_id)
    found = re.search(r"plan fingerprint: ([0-9a-f]{64})", out)
    if code != 0 or not found:
        return code, out + err
    code, out, err = run_main(["apply", "--fingerprint", found.group(1)], secret, run_id)
    return code, out + err


def records():
    rows = as_system(f"select auth_user_id || ':' || role from authsec.staff_roles"
                     f" where auth_user_id in ({FAKE_IDS}) order by 1;", role=staff.WRITER_ROLE)
    return sorted(r for r in rows if r)


def audits(run_id):
    return as_system("select change || ',' || coalesce(role, '-') || ',' || coalesce(previous_role, '-')"
                     " || ',' || user_id_hash from authsec.staff_roles_audit"
                     f" where run_id = '{run_id}' order by 1;", role=staff.WRITER_ROLE)


def secret(**roles):
    return "".join(f"{PEOPLE[name][1]},{role}\n" for name, role in roles.items())


def expect(name, role):
    return f"{PEOPLE[name][0]}:{role}"


def setup():
    as_auth_admin(
        "alter table auth.users add column if not exists email_confirmed_at timestamptz,"
        " add column if not exists deleted_at timestamptz,"
        " add column if not exists banned_until timestamptz,"
        " add column if not exists is_sso_user boolean not null default false,"
        " add column if not exists is_anonymous boolean not null default false;\n"
        f"delete from auth.users where id in ({FAKE_IDS});\n"
        "insert into auth.users (id, email, email_confirmed_at) values "
        + ", ".join(f"('{i}', '{e}', now())" for i, e in PEOPLE.values()) + ";")
    # Staff records are written only by the owner role (0007: the service's role only reads them).
    as_system(f"delete from authsec.staff_roles where auth_user_id in ({FAKE_IDS});", role=staff.WRITER_ROLE)
    as_system(f"delete from authsec.vendor_staff_index where auth_user_id in ({FAKE_IDS});")
    # The throwaway database holds no other staff record; with one, the half-removal and owner
    # checks would count it too.
    others = as_system("select count(*) from authsec.staff_roles;", role=staff.WRITER_ROLE)
    if others != ["0"]:
        raise RuntimeError("authsec.staff_roles holds records this check did not make")


def refusal(name, plan_secret, change, undo, expected):
    entries = staff.parse_secret(plan_secret)
    plan, _ = staff.build_plan(entries, staff.psql)
    before = records()
    change()
    try:
        staff.psql(staff.apply_sql(plan, "9204"))
        check(False, f"apply refuses when {name}")
    except staff.Stop as stop:
        check(expected in str(stop), f"apply refuses when {name}")
    finally:
        undo()
    check(records() == before and audits("9204") == [], f"a refused apply ({name}) keeps nothing")


def main():
    setup()
    try:
        code, text = plan_and_apply(secret(owner="owner", sup="support"), "9201")
        check(code == 0 and records() == sorted([expect("owner", "owner"), expect("sup", "support")]),
              "apply adds two records")
        hashed = {n: hashlib.sha256(PEOPLE[n][0].encode()).hexdigest() for n in PEOPLE}
        check(audits("9201") == sorted([f"add,owner,-,{hashed['owner']}", f"add,support,-,{hashed['sup']}"]),
              "an audit row per addition")

        current = {}
        for line in as_system("select auth_user_id || ' ' || role || ' ' || email from authsec.staff_roles;",
                              role=staff.WRITER_ROLE):
            if line:
                user_id, role, email = line.split(" ")
                current[user_id] = (role, email)
        sql_hash = as_system(staff.STATE_SQL + ";", role=staff.WRITER_ROLE)
        check(sql_hash == [staff.state_hash(current)], "the Python state hash equals the SQL one")

        code, text = plan_and_apply(secret(owner="owner", sup="ops", fin="finance"), "9202")
        check(code == 0 and records() == sorted([expect("owner", "owner"), expect("sup", "ops"),
                                                 expect("fin", "finance")]),
              "apply changes a role and adds a record")
        check(audits("9202") == sorted([f"add,finance,-,{hashed['fin']}", f"role_change,ops,support,{hashed['sup']}"]),
              "an audit row per role change and addition")

        code, text = plan_and_apply(secret(owner="owner", fin="finance"), "9203")
        check(code == 0 and records() == sorted([expect("owner", "owner"), expect("fin", "finance")]),
              "apply removes a record whose line is gone")
        check(audits("9203") == [f"remove,-,ops,{hashed['sup']}"], "the removal's audit row")

        three = secret(owner="owner", fin="finance", sup="support")
        ghost_id, ghost_email = PEOPLE["ghost"]
        refusal("the records changed", three,
                lambda: as_system(f"insert into authsec.staff_roles (auth_user_id, role, email)"
                                  f" values ('{ghost_id}', 'ops', '{ghost_email}');", role=staff.WRITER_ROLE),
                lambda: as_system(f"delete from authsec.staff_roles where auth_user_id = '{ghost_id}';",
                                  role=staff.WRITER_ROLE),
                "the records changed")
        sup_id = PEOPLE["sup"][0]
        refusal("a sign-in changed", three,
                lambda: as_auth_admin(f"update auth.users set banned_until = now() + interval '1 day'"
                                      f" where id = '{sup_id}';"),
                lambda: as_auth_admin(f"update auth.users set banned_until = null where id = '{sup_id}';"),
                "a sign-in changed")
        vendor = str(uuid.uuid5(NS, "vendor"))
        refusal("a sign-in became vendor staff", three,
                lambda: as_system("insert into authsec.vendor_staff_index (auth_user_id, vendor_id, staff_id, role)"
                                  f" values ('{sup_id}', '{vendor}', '{vendor}', 'staff');"),
                lambda: as_system(f"delete from authsec.vendor_staff_index where auth_user_id = '{sup_id}';"),
                "became vendor staff")
    finally:
        as_system(f"delete from authsec.staff_roles where auth_user_id in ({FAKE_IDS});", role=staff.WRITER_ROLE)
        as_system(f"delete from authsec.vendor_staff_index where auth_user_id in ({FAKE_IDS});")
        as_auth_admin(f"delete from auth.users where id in ({FAKE_IDS});")
    return failed


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, staff.Stop) as error:
        print(f"not ok - staff-roles check could not run: {error}")
        sys.exit(1)
