#!/usr/bin/env python3
"""The staff-records job (D-083 item 4, D-084 item 4), run by .github/workflows/staff-roles.yml.

Brings `authsec.staff_roles` on staging in line with the GitHub secret STAFF_ROLES (lines of
`email,role`), so no staff address ever enters the repository:
  1. parses the secret; bad input stops the run with no changes (an empty, unreadable or malformed
     secret, a duplicate email whatever its case, an unknown role);
  2. maps each email to its Supabase user id by reading `auth.users` in a READ ONLY transaction
     (`id`, `email`, `email_confirmed_at`, and a computed exclusion reason; no other column leaves
     the database). Exactly one sign-in must hold the address, counted before the exclusions; it
     must not be deleted, banned, single-sign-on or anonymous, must have a confirmed email, and
     must have no `authsec.vendor_staff_index` rows. A line with no sign-in is skipped and
     counted, and an existing record with that address is kept untouched (the run stops if the
     line asks for another role). A line whose sign-in is ambiguous, excluded or vendor staff is
     skipped and counted, and the run stops if that address or sign-in has a record: the owner
     decides. Only a record whose address is on no line is removed;
  3. plans additions, role changes and removals, and stops if no owner mapped to an eligible
     sign-in would remain, or if it would remove more than half the current records;
  4. `plan` prints counts per role and the plan's fingerprint and changes nothing; `apply` plans
     again, refuses unless the fingerprint is the one the owner approved and no mapped sign-in's
     email differs from its record, and applies the plan in one transaction as `svc_auth_owner`,
     under a lock, after checking that the records and the sign-ins it read are unchanged, with
     one `authsec.staff_roles_audit` row per change (the change kind, the roles and the SHA-256
     of the user id, never the email; the GitHub run id).
`mask` validates the whole secret first and only then prints GitHub's mask command for each
address (as written and lowercased); a bad line stops it before anything is printed.
Prints counts only: no address, no user id.

Connection: the libpq variables, as for scripts/db-roles.py (a database not on this machine needs
verified TLS). The secret: STAFF_ROLES. The run id: GITHUB_RUN_ID (apply).

  python3 scripts/staff-roles.py mask
  python3 scripts/staff-roles.py plan
  python3 scripts/staff-roles.py apply --fingerprint <the plan's fingerprint>
"""
import argparse
import base64
import hashlib
import importlib.util
import json
import os
import re
import subprocess
import sys
import uuid

ROLES = ("owner", "support", "finance", "ops")
# Writes go through the schema's owner role, as the migration runner's do (SET ROLE; the runner
# holds it with INHERIT FALSE, SET TRUE, 0002). Reads of authsec go through it too.
WRITER_ROLE = "svc_auth_owner"
MAX_EMAIL = 320
# ASCII only, so Python's lower() and Postgres' lower() agree on what a duplicate is; no `%`,
# which GitHub's workflow commands decode (a masked value must be the address itself).
EMAIL = re.compile(r"[A-Za-z0-9.!#$&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
HEX64 = re.compile(r"[0-9a-f]{64}")
# What the writer role needs on each table; a policy for ALL covers every command.
NEEDED = {
    "staff_roles": ("SELECT", "INSERT", "UPDATE", "DELETE"),
    "staff_roles_audit": ("INSERT",),
    "vendor_staff_index": ("SELECT",),
}
# The sign-ins a staff record may point at (D-084 4a). Supabase's auth.users columns.
ELIGIBLE = (
    "u.deleted_at is null"
    " and (u.banned_until is null or u.banned_until <= now())"
    " and u.is_sso_user is not true"
    " and u.is_anonymous is not true"
    " and u.email_confirmed_at is not null"
)


class Stop(Exception):
    """Stops the run with no changes. Its message never holds an address or a user id."""


def _db_roles():
    spec = importlib.util.spec_from_file_location(
        "db_roles", os.path.join(os.path.dirname(os.path.abspath(__file__)), "db-roles.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def parse_secret(text) -> list:
    """`email,role` per line -> [(lowercased email, role)]."""
    return [(key, role) for key, role, _ in parse_secret_lines(text)]


def parse_secret_lines(text) -> list:
    """`email,role` per line -> [(lowercased email, role, email as written)]. Blank lines are
    ignored. Errors name a line number, never its content."""
    if not isinstance(text, str) or not text.strip():
        raise Stop("STAFF_ROLES is empty or not set")
    text = text.removeprefix("﻿")
    entries, seen = [], set()
    for number, line in enumerate(text.replace("\r\n", "\n").split("\n"), start=1):
        if not line.strip():
            continue
        if not line.isascii() or any(ord(c) < 32 and c != "\t" for c in line) or "\x7f" in line:
            raise Stop(f"STAFF_ROLES line {number}: not plain text")
        parts = line.split(",")
        if len(parts) != 2:
            raise Stop(f"STAFF_ROLES line {number}: expected `email,role`")
        email, role = parts[0].strip(), parts[1].strip()
        if len(email) > MAX_EMAIL or not EMAIL.fullmatch(email):
            raise Stop(f"STAFF_ROLES line {number}: not an email address")
        if role not in ROLES:
            raise Stop(f"STAFF_ROLES line {number}: unknown role (one of {', '.join(ROLES)})")
        key = email.lower()
        if key in seen:
            raise Stop(f"STAFF_ROLES line {number}: the same email as an earlier line")
        seen.add(key)
        entries.append((key, role, email))
    if not entries:
        raise Stop("STAFF_ROLES has no lines")
    return entries


def b64_text(value) -> str:
    """A text value as SQL that cannot break out of its literal: base64 has no quote."""
    encoded = base64.b64encode(json.dumps(value).encode("utf-8")).decode("ascii")
    return f"convert_from(decode('{encoded}', 'base64'), 'UTF8')"


def read_sql(emails) -> str:
    """The mapping and the current records, in one READ ONLY transaction that is rolled back.
    Prints four tagged lines: users, access, vendor, current."""
    wanted = f"select jsonb_array_elements_text({b64_text(sorted(emails))}::jsonb)"
    tables = ", ".join(f"'{name}'" for name in NEEDED)
    return (
        "begin transaction isolation level repeatable read read only;\n"
        "set local statement_timeout = '30s';\n"
        # As the login role (Supabase's postgres): the owner roles have no grant on auth.users.
        "select 'users ' || set_config('staffroles.users', coalesce((\n"
        "  select jsonb_agg(jsonb_build_object(\n"
        "    'id', u.id, 'email', u.email, 'email_confirmed_at', u.email_confirmed_at,\n"
        # Every sign-in holding the address, eligible or not, so exactly one is counted before
        # the exclusions; only the reason leaves the database, not the columns behind it.
        "    'excluded', case when u.deleted_at is not null then 'deleted'\n"
        "      when u.banned_until is not null and u.banned_until > now() then 'banned'\n"
        "      when u.is_sso_user is true then 'sso'\n"
        "      when u.is_anonymous is true then 'anonymous'\n"
        "      when u.email_confirmed_at is null then 'unconfirmed' end))::text\n"
        "  from auth.users u\n"
        f"  where lower(u.email) in ({wanted})), '[]'), true);\n"
        f"set local role {WRITER_ROLE};\n"
        "do $$ begin perform set_config('app.actor_kind', 'system', true); end $$;\n"
        # Whether this role can see and write the tables at all: they FORCE row level security,
        # so without a policy a read sees no rows rather than failing.
        "select 'access ' || jsonb_build_object(\n"
        "  'bypassrls', (select rolbypassrls from pg_roles where rolname = current_user),\n"
        "  'audit_table', to_regclass('authsec.staff_roles_audit') is not null,\n"
        "  'privileges', jsonb_build_object(\n"
        # One privilege per call: a list is true when any one of them is held.
        "    'staff_roles', coalesce(\n"
        "      has_table_privilege(to_regclass('authsec.staff_roles'), 'select')\n"
        "      and has_table_privilege(to_regclass('authsec.staff_roles'), 'insert')\n"
        "      and has_table_privilege(to_regclass('authsec.staff_roles'), 'update')\n"
        "      and has_table_privilege(to_regclass('authsec.staff_roles'), 'delete'), false),\n"
        "    'staff_roles_audit', coalesce(has_table_privilege(to_regclass('authsec.staff_roles_audit'),\n"
        "      'insert'), false),\n"
        "    'vendor_staff_index', coalesce(has_table_privilege(to_regclass('authsec.vendor_staff_index'),\n"
        "      'select'), false)),\n"
        "  'policies', (select coalesce(jsonb_agg(jsonb_build_object('table', p.tablename, 'cmd', p.cmd)), '[]')\n"
        "    from pg_policies p where p.schemaname = 'authsec'\n"
        f"      and p.tablename in ({tables})\n"
        "      and (current_user = any(p.roles) or 'public' = any(p.roles))))::text;\n"
        "select 'vendor ' || coalesce((select jsonb_agg(distinct v.auth_user_id)::text\n"
        "  from authsec.vendor_staff_index v where v.auth_user_id in (\n"
        "    select (e->>'id')::uuid\n"
        "    from jsonb_array_elements(current_setting('staffroles.users')::jsonb) e)), '[]');\n"
        "select 'current ' || coalesce((select jsonb_agg(jsonb_build_object(\n"
        "    'id', auth_user_id, 'role', role, 'email', email))::text\n"
        "  from authsec.staff_roles), '[]');\n"
        "rollback;\n"
    )


def check_access(access) -> None:
    """Stops unless the writer role can read and write what it needs. A role held to FORCE ROW
    LEVEL SECURITY with no policy of its own reads no rows, which would make every line an
    addition and hide every vendor membership."""
    if not isinstance(access, dict):
        raise Stop("could not read the writer role's access")
    if not access.get("audit_table"):
        raise Stop("authsec.staff_roles_audit does not exist yet: apply its migration first")
    missing = [table for table, ok in (access.get("privileges") or {}).items() if ok is not True]
    if missing or set(access.get("privileges") or {}) != set(NEEDED):
        raise Stop(f"{WRITER_ROLE} lacks table privileges on authsec: {', '.join(sorted(missing)) or 'unknown'}")
    if access.get("bypassrls") is True:
        return
    held = {(p.get("table"), p.get("cmd")) for p in access.get("policies") or [] if isinstance(p, dict)}
    gaps = [f"{table} {cmd}" for table, cmds in NEEDED.items() for cmd in cmds
            if (table, cmd) not in held and (table, "ALL") not in held]
    if gaps:
        raise Stop(
            f"{WRITER_ROLE} has no row level security policy for: {'; '.join(gaps)}. The tables force "
            "row level security, so it would read no rows and its writes would be refused")


def parse_read(output: str) -> dict:
    found = {}
    for line in output.splitlines():
        tag, _, rest = line.partition(" ")
        if tag in ("users", "access", "vendor", "current") and tag not in found:
            try:
                found[tag] = json.loads(rest)
            except ValueError:
                raise Stop(f"could not read the database's answer ({tag})") from None
    if set(found) != {"users", "access", "vendor", "current"}:
        raise Stop("the database's answer was incomplete")
    return found


def canonical_id(value) -> str:
    text = str(value).lower() if isinstance(value, str) else ""
    if not UUID.fullmatch(text):
        raise Stop("the database returned a user id that is not a UUID")
    return str(uuid.UUID(text))


def user_id_hash(user_id: str) -> str:
    """The audit row's user reference: lowercase hex SHA-256 of the canonical user id."""
    return hashlib.sha256(canonical_id(user_id).encode("ascii")).hexdigest()


def _ascii_email(email) -> str:
    """A stored or returned address, lowercased; non-ASCII ones stop the run, so Python's and
    Postgres' lower() always agree."""
    if not isinstance(email, str) or not email.isascii():
        raise Stop("the database holds an address that is not plain ASCII")
    return email.lower()


def classify(entries, users, vendor_ids, current):
    """Sorts each line (D-084 4a): exactly one sign-in must hold the address, counted BEFORE the
    exclusions (an address held by an excluded and an eligible sign-in is ambiguous); that one
    must be eligible and not vendor staff. Returns (desired {id: (role, email)}, kept [{user_id,
    role}], skipped counts).
      - no sign-in: skipped; an existing record with that address is kept untouched, and if the
        line asks for another role the run stops;
      - more than one, excluded or vendor staff: skipped; if an existing record belongs to that
        address or sign-in, the run stops (counts by reason; the owner decides)."""
    by_email = {}
    for user in users if isinstance(users, list) else []:
        if not isinstance(user, dict):
            raise Stop("the database returned a sign-in of an unexpected shape")
        by_email.setdefault(_ascii_email(user.get("email")), []).append(user)
    vendors = {canonical_id(v) for v in vendor_ids or []}
    holders = {_ascii_email(email): user_id for user_id, (_, email) in current.items()}
    desired, kept = {}, []
    skipped = dict.fromkeys(("no_match", "ambiguous", "excluded", "vendor_staff"), 0)
    blocked = dict.fromkeys(("ambiguous", "excluded", "vendor_staff"), 0)
    role_conflicts = 0
    for email, role in entries:
        matches = by_email.get(email, [])
        if not matches:
            skipped["no_match"] += 1
            holder = holders.get(email)
            if holder is not None:
                if current[holder][0] != role:
                    role_conflicts += 1
                kept.append({"user_id": holder, "role": current[holder][0]})
            continue
        ids = [canonical_id(m.get("id")) for m in matches]
        if len(matches) > 1:
            reason = "ambiguous"
        elif matches[0].get("excluded") or not matches[0].get("email_confirmed_at"):
            reason = "excluded"
        elif ids[0] in vendors:
            reason = "vendor_staff"
        else:
            reason = None
        if reason:
            skipped[reason] += 1
            if email in holders or any(i in current for i in ids):
                blocked[reason] += 1
            continue
        if ids[0] in desired:
            raise Stop("two lines map to the same sign-in")
        desired[ids[0]] = (role, matches[0]["email"])
    if any(blocked.values()):
        raise Stop("lines whose sign-in is skipped still have a record (more than one sign-in "
                   f"{blocked['ambiguous']}, excluded {blocked['excluded']}, vendor staff "
                   f"{blocked['vendor_staff']}): the owner decides; fix the record or the sign-in")
    if role_conflicts:
        raise Stop(f"{role_conflicts} line(s) with no sign-in ask a different role than their kept record")
    return desired, kept, skipped


def current_records(rows) -> dict:
    """{user id: (role, stored email)}."""
    current = {}
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict) or row.get("role") not in ROLES or not isinstance(row.get("email"), str):
            raise Stop("an existing staff record has an unexpected shape")
        _ascii_email(row["email"])
        current[canonical_id(row.get("id"))] = (row["role"], row["email"])
    return current


def email_hash(email: str) -> str:
    return hashlib.sha256(email.lower().encode("utf-8")).hexdigest()


def state_hash(current) -> str:
    """The records the plan started from (id, role and a hash of the lowercased email); the apply
    transaction recomputes it under its lock (STATE_SQL)."""
    text = "\n".join(sorted(f"{user_id}:{role}:{email_hash(email)}"
                            for user_id, (role, email) in current.items()))
    return hashlib.sha256(text.encode("ascii")).hexdigest()


STATE_SQL = (
    "select encode(sha256(convert_to(coalesce(string_agg(auth_user_id::text || ':' || role || ':'"
    " || encode(sha256(convert_to(lower(email), 'UTF8')), 'hex'),"
    " E'\\n' order by auth_user_id::text collate \"C\"), ''), 'UTF8')), 'hex')"
    " from authsec.staff_roles"
)


def make_plan(current, desired, kept=()) -> dict:
    """current: {id: (role, stored email)}; desired: {id: (role, sign-in email)} (eligible sign-ins
    only); kept: records left untouched because their line found no sign-in. Everything else in
    current is removed."""
    kept = list(kept)
    kept_ids = {k["user_id"] for k in kept}
    adds, changes, removes, differs = [], [], [], []
    holders = {email.lower(): user_id for user_id, (_, email) in current.items()}
    for user_id, (role, email) in sorted(desired.items()):
        if user_id not in current:
            if holders.get(email.lower(), user_id) != user_id:
                raise Stop("an existing record holds a line's email for a different sign-in: fix the record first")
            adds.append({"user_id": user_id, "role": role, "email": email})
            continue
        old_role, stored = current[user_id]
        if stored.lower() != email.lower():
            differs.append({"user_id": user_id, "role": old_role})
        if old_role != role:
            changes.append({"user_id": user_id, "role": role, "previous_role": old_role})
    for user_id, (role, _) in sorted(current.items()):
        if user_id not in desired and user_id not in kept_ids:
            removes.append({"user_id": user_id, "previous_role": role})
    # Only an owner mapped to an eligible sign-in counts (a kept record's sign-in is unknown).
    owners = sorted(user_id for user_id, (role, _) in desired.items() if role == "owner")
    if not owners:
        raise Stop("the result would leave no owner with an eligible sign-in")
    if 2 * len(removes) > len(current):
        raise Stop(f"the plan would remove {len(removes)} of {len(current)} records, more than half")
    return {"state": state_hash(current), "current": len(current), "after": len(desired) + len(kept),
            "add": adds, "role_change": changes, "remove": removes,
            "kept_unmatched": sorted(kept, key=lambda k: k["user_id"]), "email_differs": differs,
            "desired": sorted(desired), "owners": owners}


def audit_rows(plan, run_id) -> list:
    """One row per change: (change, role, previous_role, user_id_hash, run_id). A removal keeps
    the role it removed in previous_role; its role is null."""
    if not re.fullmatch(r"[0-9]{1,20}", str(run_id)):
        raise Stop("GITHUB_RUN_ID is missing or not a number")
    rows = [("add", c["role"], None, user_id_hash(c["user_id"]), str(run_id)) for c in plan["add"]]
    rows += [("role_change", c["role"], c["previous_role"], user_id_hash(c["user_id"]), str(run_id))
             for c in plan["role_change"]]
    rows += [("remove", None, c["previous_role"], user_id_hash(c["user_id"]), str(run_id))
             for c in plan["remove"]]
    return rows


def fingerprint(plan) -> str:
    """What the owner approves: the starting records and every change, by user id hash."""
    lines = ["staff-roles-plan-v1", plan["state"]]
    for row in sorted(audit_rows(plan, "0")):
        lines.append(",".join(value or "" for value in row[:4]))
    for kind in ("kept_unmatched", "email_differs"):
        lines += sorted(f"{kind},{k['role']},{user_id_hash(k['user_id'])}" for k in plan.get(kind, []))
    return hashlib.sha256("\n".join(lines).encode("ascii")).hexdigest()


def counts(plan) -> list:
    def per_role(items, key):
        return ", ".join(f"{role} {sum(1 for i in items if i[key] == role)}" for role in ROLES)
    return [
        f"  additions:      {per_role(plan['add'], 'role')}",
        f"  role changes:   {per_role(plan['role_change'], 'role')} (by new role)",
        f"  removals:       {per_role(plan['remove'], 'previous_role')}",
        f"  kept, unmatched: {per_role(plan['kept_unmatched'], 'role')} (their line was skipped)",
        f"  email differs:  {len(plan['email_differs'])} (the sign-in's email is not the stored one)",
        f"  records:        {plan['current']} now, {plan['after']} after",
    ]


def _literal(value) -> str:
    if value is None:
        return "null"
    if not re.fullmatch(r"[a-z0-9_-]+", value):
        raise Stop("refusing to write an unexpected value")
    return f"'{value}'"


def apply_sql(plan, run_id) -> str:
    """One transaction: check the sign-ins (as the login role), then as the owner role lock the
    records, check they are the ones planned and that no granted sign-in is vendor staff, apply
    every change with its audit row, and check an owner remains. Any failed check raises, and
    nothing is kept."""
    mapped_ids = "array[" + ", ".join(f"'{canonical_id(i)}'::uuid" for i in plan["desired"]) + "]::uuid[]"
    lines = [
        "begin;",
        "set local statement_timeout = '60s';",
        "set local lock_timeout = '10s';",
    ]
    # As the login role: every sign-in the result maps (added, changed or unchanged) is still
    # eligible, and each added one still has the address it is stored with.
    added = {c["user_id"]: c["email"] for c in plan["add"]}
    rows = ", ".join(
        f"('{canonical_id(i)}'::uuid, " + (f"{b64_text(added[i])}::jsonb #>> '{{}}'" if i in added else "null")
        + ")" for i in plan["desired"])
    lines.append(
        "do $$ begin if (select count(*) from auth.users u\n"
        f"  join (values {rows}) w(id, email) on u.id = w.id and (w.email is null or u.email = w.email)\n"
        f"  where {ELIGIBLE}) <> {len(plan['desired'])} then\n"
        "  raise exception 'staff-roles: a sign-in changed since it was read';\n"
        "end if; end $$;")
    lines += [
        f"set local role {WRITER_ROLE};",
        "do $$ begin perform set_config('app.actor_kind', 'system', true); end $$;",
        "lock table authsec.staff_roles in share row exclusive mode;",
    ]
    body = [
        "declare n integer;",
        "begin",
        f"  if ({STATE_SQL}) <> '{plan['state']}' then",
        "    raise exception 'staff-roles: the records changed since they were read';",
        "  end if;",
    ]
    if plan["desired"]:
        body += [
            f"  if exists (select 1 from authsec.vendor_staff_index where auth_user_id = any({mapped_ids})) then",
            "    raise exception 'staff-roles: a sign-in became vendor staff';",
            "  end if;",
        ]
    # Removals first, so an address freed by one can be taken by an addition.
    for change in plan["remove"]:
        body += [
            f"  delete from authsec.staff_roles where auth_user_id = '{canonical_id(change['user_id'])}'"
            f" and role = {_literal(change['previous_role'])};",
            "  get diagnostics n = row_count;",
            "  if n <> 1 then raise exception 'staff-roles: a removal found no record'; end if;",
        ]
    for change in plan["role_change"]:
        body += [
            f"  update authsec.staff_roles set role = {_literal(change['role'])}"
            f" where auth_user_id = '{canonical_id(change['user_id'])}' and role = {_literal(change['previous_role'])};",
            "  get diagnostics n = row_count;",
            "  if n <> 1 then raise exception 'staff-roles: a role change found no record'; end if;",
        ]
    for change in plan["add"]:
        body.append(
            "  insert into authsec.staff_roles (auth_user_id, role, email) values ("
            f"'{canonical_id(change['user_id'])}', {_literal(change['role'])}, {b64_text(change['email'])}::jsonb #>> '{{}}');")
    for change, role, previous, hashed, run in audit_rows(plan, run_id):
        body.append(
            "  insert into authsec.staff_roles_audit (change, role, previous_role, user_id_hash, run_id) values ("
            f"{_literal(change)}, {_literal(role)}, {_literal(previous)}, {_literal(hashed)}, {_literal(run)});")
    body += [
        "  if not exists (select 1 from authsec.staff_roles where role = 'owner' and auth_user_id = any("
        + "array[" + ", ".join(f"'{canonical_id(i)}'::uuid" for i in plan["owners"]) + "])) then",
        "    raise exception 'staff-roles: no owner would remain';",
        "  end if;",
        f"  if (select count(*) from authsec.staff_roles) <> {plan['after']} then",
        "    raise exception 'staff-roles: the record count is not the planned one';",
        "  end if;",
        "end",
    ]
    lines.append("do $$\n" + "\n".join(body) + "\n$$;")
    lines.append("commit;")
    return "\n".join(lines) + "\n"


def scrub(stderr: str) -> str:
    """psql's error lines only (no DETAIL, which can echo a row, and no statement text, which
    holds the encoded addresses), with anything shaped like an address removed."""
    kept = []
    for line in stderr.splitlines():
        at = line.find("ERROR:")
        if at >= 0:
            text = re.sub(r"\S+@\S+", "[address hidden]", line[at:])
            kept.append(re.sub(r"[A-Za-z0-9+/=]{24,}", "[hidden]", text)[:300])
    return "\n".join(kept) or "psql failed"


def psql(sql: str) -> str:
    """Runs SQL as the libpq user. The text travels on stdin, never on a command line."""
    done = subprocess.run(
        ["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=terse"],
        input=sql, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    if done.returncode != 0:
        raise Stop(f"the database refused: {scrub(done.stderr)}")
    return done.stdout


def build_plan(entries, run=psql):
    read = parse_read(run(read_sql([email for email, _ in entries])))
    check_access(read["access"])
    current = current_records(read["current"])
    desired, kept, skipped = classify(entries, read["users"], read["vendor"], current)
    return make_plan(current, desired, kept), skipped


def report(plan, skipped, digest=None) -> None:
    print("Staff records (counts only):")
    for line in counts(plan):
        print(line)
    print(f"  lines skipped:  no sign-in {skipped['no_match']}, more than one {skipped['ambiguous']}, "
          f"excluded {skipped['excluded']}, vendor staff {skipped['vendor_staff']}")
    if digest:
        print(f"  plan fingerprint: {digest}")


def main(argv=None, env=None, run=psql) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["mask", "plan", "apply"])
    parser.add_argument("--fingerprint", default="")
    args = parser.parse_args(argv)
    env = os.environ if env is None else env
    try:
        if args.mode == "apply" and not HEX64.fullmatch(args.fingerprint):
            raise Stop("apply needs --fingerprint: the 64-character fingerprint of the approved plan")
        if args.mode == "mask":
            # Everything is validated before the first line is printed.
            lines = parse_secret_lines(env.get("STAFF_ROLES"))
            for key, _, written in lines:
                print(f"::add-mask::{written}")
                if key != written:
                    print(f"::add-mask::{key}")
            return 0
        _db_roles().require_safe_connection(env)
        entries = parse_secret(env.get("STAFF_ROLES"))
        plan, skipped = build_plan(entries, run)
        digest = fingerprint(plan)
        if args.mode == "plan":
            report(plan, skipped, digest)
            print("Nothing changed. To apply: run again with mode `apply` and this fingerprint.")
            summary = env.get("GITHUB_STEP_SUMMARY")
            if summary:
                with open(summary, "a", encoding="utf-8") as out:
                    out.write("### Staff records plan\n\n```\n" + "\n".join(counts(plan))
                              + f"\n```\n\nPlan fingerprint: `{digest}`\n")
            return 0
        if plan["email_differs"]:
            report(plan, skipped)
            raise Stop(f"{len(plan['email_differs'])} sign-in(s) changed email since their record was "
                       "written: fix the secret or the record, then plan again")
        if digest != args.fingerprint:
            report(plan, skipped)
            raise Stop("this plan is not the approved one (the secret or the records changed): run plan again")
        if not (plan["add"] or plan["role_change"] or plan["remove"]):
            report(plan, skipped)
            print("Nothing to change.")
            return 0
        sql = apply_sql(plan, env.get("GITHUB_RUN_ID", ""))
        try:
            run(sql)
        except Stop as stop:
            print(f"Stopped: {stop}. The change may or may not have been applied: run plan again "
                  "to see the records as they are.", file=sys.stderr)
            return 1
        report(plan, skipped)
        print("Applied.")
        return 0
    except Stop as stop:
        print(f"Stopped, nothing changed: {stop}", file=sys.stderr)
        return 1
    except SystemExit as stop:  # require_safe_connection's refusals
        print(f"Stopped, nothing changed: {stop}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
