"""Unit tests for scripts/staff-roles.py (D-084 item 4).

  python3 -m unittest discover -s scripts -p 'test_*.py'

No network and no database: psql is replaced by a fake that answers the read transaction with
made-up sign-ins and records, and records the SQL it was given.
"""
import base64
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import re
import unittest
import uuid
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("staff_roles", os.path.join(HERE, "staff-roles.py"))
staff = importlib.util.module_from_spec(spec)
spec.loader.exec_module(staff)

# Made-up people at the reserved example domain.
ANA = "Ana.Owner@example.com"
BO = "bo.support@example.com"
CY = "cy.finance@example.com"
DEE = "dee.ops@example.com"
EMAILS = [ANA, BO, CY, DEE]
ID = {email.lower(): str(uuid.uuid5(uuid.NAMESPACE_DNS, email.lower())) for email in EMAILS}
FULL_ACCESS = {
    "bypassrls": False, "audit_table": True,
    "privileges": {"staff_roles": True, "staff_roles_audit": True, "vendor_staff_index": True},
    "policies": [{"table": "staff_roles", "cmd": "ALL"}, {"table": "staff_roles_audit", "cmd": "INSERT"},
                 {"table": "vendor_staff_index", "cmd": "SELECT"}],
}
RUN_ID = "1234567890"


def user(email, confirmed=True, excluded=None):
    return {"id": ID[email.lower()], "email": email,
            "email_confirmed_at": "2026-12-01T00:00:00Z" if confirmed else None, "excluded": excluded}


def answer(users=(), current=(), vendor=(), access=None):
    """What the read transaction prints, in its tagged lines."""
    return "\n".join([
        "users " + json.dumps(list(users)),
        "access " + json.dumps(FULL_ACCESS if access is None else access),
        "vendor " + json.dumps(list(vendor)),
        "current " + json.dumps([{"id": ID[e.lower()], "role": r, "email": e} for e, r in current]),
    ]) + "\n"


class FakePsql:
    def __init__(self, read):
        self.read, self.sql = read, []

    def __call__(self, sql):
        self.sql.append(sql)
        return self.read if len(self.sql) == 1 else ""


def run_main(argv, secret, read, run_id=RUN_ID):
    fake = FakePsql(read)
    env = {"STAFF_ROLES": secret, "PGHOST": "localhost", "GITHUB_RUN_ID": run_id}
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = staff.main(argv, env, fake)
    return code, out.getvalue(), err.getvalue(), fake


def secret_of(*lines):
    return "\n".join(f"{email},{role}" for email, role in lines) + "\n"


def no_address_in(test, *texts, ids=True):
    """No address in any text; no user id either, unless it is SQL sent to the database."""
    for text in texts:
        for email in EMAILS:
            test.assertNotIn(email.lower(), text.lower())
        test.assertNotIn("@", text)
        for user_id in ID.values() if ids else ():
            test.assertNotIn(user_id, text)


class ParseSecret(unittest.TestCase):
    def test_reads_lines_of_email_and_role(self):
        entries = staff.parse_secret(f"﻿{ANA}, owner\r\n\n {BO} ,support\r\n")
        self.assertEqual(entries, [(ANA.lower(), "owner"), (BO, "support")])

    def test_refuses_an_empty_or_unset_secret(self):
        for text in (None, "", "  \n\n \r\n"):
            with self.subTest(text=text):
                self.assertRaises(staff.Stop, staff.parse_secret, text)

    def test_refuses_a_malformed_line(self):
        for line in (ANA, f"{ANA},owner,extra", "not-an-email,owner", "a%0Ab@example.com,owner", f"{ANA} x,owner",
                     ",owner", f"{ANA},", "a@b,owner", "x" * 315 + "@example.com,owner"):
            with self.subTest(line=line):
                self.assertRaises(staff.Stop, staff.parse_secret, f"{BO},owner\n{line}\n")

    def test_refuses_text_that_is_not_plain(self):
        for line in (f"{ANA},owner\x00", f"é{ANA},owner", f"{ANA},own\x1ber"):
            with self.subTest(line=repr(line)):
                self.assertRaises(staff.Stop, staff.parse_secret, line)

    def test_refuses_an_unknown_role(self):
        for role in ("admin", "Owner", "", "owner;"):
            with self.subTest(role=role):
                self.assertRaises(staff.Stop, staff.parse_secret, f"{ANA},{role}")

    def test_refuses_a_duplicate_email_whatever_its_case(self):
        with self.assertRaises(staff.Stop) as caught:
            staff.parse_secret(f"{ANA},owner\n{ANA.upper()},support\n")
        self.assertIn("line 2", str(caught.exception))

    def test_an_error_names_the_line_never_its_content(self):
        with self.assertRaises(staff.Stop) as caught:
            staff.parse_secret(f"{ANA},owner\n{BO},boss\n")
        no_address_in(self, str(caught.exception))


class ReadSql(unittest.TestCase):
    def setUp(self):
        self.sql = staff.read_sql([ANA.lower(), "o'brien@example.com"])

    def test_is_one_read_only_transaction_that_is_rolled_back(self):
        statements = [s.strip() for s in self.sql.strip().split(";\n") if s.strip()]
        self.assertTrue(statements[0].startswith("begin transaction") and statements[0].endswith("read only"))
        self.assertEqual(statements[-1].rstrip(";"), "rollback")
        self.assertEqual(sum(1 for s in statements if re.match(r"(begin|start|commit|rollback|end)\b", s)), 2)

    def test_writes_nothing(self):
        # Keywords outside string literals (the privilege probe names 'insert' as a value).
        lowered = re.sub(r"'[^']*'", "''", self.sql.lower())
        for word in ("insert", "update", "delete", "merge", "truncate", "alter", "create", "drop",
                     "grant", "revoke", "copy", "commit", "lock", "security definer"):
            with self.subTest(word=word):
                self.assertIsNone(re.search(rf"\b{word}\b", lowered))

    def test_selects_only_id_email_and_confirmation_from_auth_users(self):
        built = re.search(r"jsonb_build_object\((.*?)\)\)::text\s+from auth\.users", self.sql, re.S)
        keys = re.findall(r"'([a-z_]+)', u\.([a-z_]+)", built.group(1))
        self.assertEqual(keys, [("id", "id"), ("email", "email"), ("email_confirmed_at", "email_confirmed_at")])
        # Besides those, only a computed reason, never the value of another column.
        self.assertEqual(re.findall(r"'([a-z_]+)', ", built.group(1)),
                         ["id", "email", "email_confirmed_at", "excluded"])
        self.assertEqual(self.sql.count("from auth.users"), 1)

    def test_reads_every_sign_in_holding_the_address_and_names_why_one_is_excluded(self):
        # Exactly one match is counted before the exclusions, so the read does not filter them.
        where = self.sql[self.sql.index("from auth.users"):self.sql.index("set local role")]
        self.assertNotIn(" and ", where)
        for condition, reason in (("u.deleted_at is not null", "deleted"), ("u.banned_until > now()", "banned"),
                                  ("u.is_sso_user is true", "sso"), ("u.is_anonymous is true", "anonymous"),
                                  ("u.email_confirmed_at is null", "unconfirmed")):
            with self.subTest(reason=reason):
                self.assertRegex(self.sql, re.escape(condition) + r" then '" + reason + "'")

    def test_reads_auth_users_before_taking_the_owner_role(self):
        self.assertLess(self.sql.index("from auth.users"), self.sql.index(f"set local role {staff.WRITER_ROLE}"))
        self.assertLess(self.sql.index(f"set local role {staff.WRITER_ROLE}"), self.sql.index("authsec.staff_roles"))

    def test_carries_addresses_only_encoded_so_no_quote_can_break_out(self):
        self.assertNotIn("o'brien", self.sql)
        self.assertNotIn("@", self.sql)
        encoded = re.search(r"decode\('([A-Za-z0-9+/=]+)', 'base64'\)", self.sql).group(1)
        self.assertEqual(json.loads(base64.b64decode(encoded)), sorted([ANA.lower(), "o'brien@example.com"]))


class Access(unittest.TestCase):
    def test_a_role_with_its_policies_passes(self):
        staff.check_access(FULL_ACCESS)

    def test_bypassrls_needs_no_policy(self):
        staff.check_access(dict(FULL_ACCESS, bypassrls=True, policies=[]))

    def test_the_owner_role_under_0006_alone_is_refused(self):
        # 0006: FORCE ROW LEVEL SECURITY and one policy, for svc_auth_app; none for the owner.
        with self.assertRaises(staff.Stop) as caught:
            staff.check_access(dict(FULL_ACCESS, policies=[]))
        self.assertIn("staff_roles SELECT", str(caught.exception))

    def test_a_policy_for_one_command_covers_only_that_one(self):
        policies = [{"table": "staff_roles", "cmd": "SELECT"}, {"table": "staff_roles_audit", "cmd": "ALL"},
                    {"table": "vendor_staff_index", "cmd": "ALL"}]
        self.assertRaises(staff.Stop, staff.check_access, dict(FULL_ACCESS, policies=policies))

    def test_a_missing_audit_table_or_privilege_is_refused(self):
        self.assertRaises(staff.Stop, staff.check_access, dict(FULL_ACCESS, audit_table=False))
        privileges = dict(FULL_ACCESS["privileges"], staff_roles=False)
        self.assertRaises(staff.Stop, staff.check_access, dict(FULL_ACCESS, privileges=privileges))
        self.assertRaises(staff.Stop, staff.check_access, None)


def records(**by_email):
    return {ID[e.lower()]: (r, e) for e, r in by_email.items()}


class Classify(unittest.TestCase):
    def classify(self, entries, users, vendor=(), current=None):
        return staff.classify(entries, users, list(vendor), current or {})

    def test_maps_each_email_without_case(self):
        desired, kept, skipped = self.classify([(ANA.lower(), "owner")], [user(ANA)])
        self.assertEqual((desired, kept), ({ID[ANA.lower()]: ("owner", ANA)}, []))
        self.assertEqual(skipped, {"no_match": 0, "ambiguous": 0, "excluded": 0, "vendor_staff": 0})

    def test_skips_and_counts_each_reason(self):
        twin = dict(user(CY), id=str(uuid.uuid4()), email=CY.upper())
        entries = [(BO, "support"), (CY, "finance"), (DEE, "ops"), (ANA.lower(), "owner")]
        desired, _, skipped = self.classify(entries, [user(CY), twin, user(DEE), user(ANA, excluded="banned")],
                                            vendor=[ID[DEE].upper()])
        self.assertEqual(desired, {})
        self.assertEqual(skipped, {"no_match": 1, "ambiguous": 1, "excluded": 1, "vendor_staff": 1})

    def test_one_match_is_counted_before_the_exclusions(self):
        # An address held by an excluded sign-in and an eligible one is ambiguous, not the eligible one.
        deleted = dict(user(BO, excluded="deleted"), id=str(uuid.uuid4()))
        desired, _, skipped = self.classify([(BO, "support")], [deleted, user(BO)])
        self.assertEqual((desired, skipped["ambiguous"]), ({}, 1))

    def test_never_trusts_an_unconfirmed_sign_in_through(self):
        desired, _, skipped = self.classify([(BO, "support")], [user(BO, confirmed=False)])
        self.assertEqual((desired, skipped["excluded"]), ({}, 1))

    def test_a_line_with_no_sign_in_keeps_its_record(self):
        desired, kept, skipped = self.classify([(BO, "support")], [], current=records(**{BO: "support"}))
        self.assertEqual((desired, kept, skipped["no_match"]), ({}, [{"user_id": ID[BO], "role": "support"}], 1))

    def test_a_kept_record_whose_line_asks_another_role_stops(self):
        with self.assertRaises(staff.Stop) as caught:
            self.classify([(BO, "ops")], [], current=records(**{BO: "support"}))
        no_address_in(self, str(caught.exception))

    def test_an_excluded_ambiguous_or_vendor_sign_in_with_a_record_stops(self):
        twin = dict(user(BO), id=str(uuid.uuid4()))
        for name, users, vendor in (("excluded", [user(BO, excluded="sso")], []),
                                    ("unconfirmed", [user(BO, confirmed=False)], []),
                                    ("ambiguous", [user(BO), twin], []),
                                    ("vendor staff", [user(BO)], [ID[BO]])):
            with self.subTest(name=name):
                with self.assertRaises(staff.Stop) as caught:
                    self.classify([(BO, "support")], users, vendor, current=records(**{BO: "support"}))
                no_address_in(self, str(caught.exception))

    def test_refuses_an_id_that_is_not_a_uuid_or_a_non_ascii_address(self):
        self.assertRaises(staff.Stop, self.classify, [(BO, "support")], [dict(user(BO), id="1; drop")])
        self.assertRaises(staff.Stop, self.classify, [(BO, "support")], [dict(user(BO), email="b\u00f6@example.com")])
        self.assertRaises(staff.Stop, staff.current_records,
                          [{"id": ID[BO], "role": "support", "email": "b\u00f6@example.com"}])


class Plan(unittest.TestCase):
    def plan(self, current, desired, kept=()):
        return staff.make_plan({ID[e]: (r, e) for e, r in current.items()},
                               {ID[e]: (r, e) for e, r in desired.items()},
                               [{"user_id": ID[e], "role": current[e]} for e in kept])

    def test_diffs_additions_role_changes_and_removals(self):
        a, b, c, d = (e.lower() for e in EMAILS)
        plan = self.plan({a: "owner", b: "support", c: "finance"}, {a: "owner", b: "ops", d: "support"})
        self.assertEqual([x["user_id"] for x in plan["add"]], [ID[d]])
        self.assertEqual([(x["role"], x["previous_role"]) for x in plan["role_change"]], [("ops", "support")])
        self.assertEqual([(x["user_id"], x["previous_role"]) for x in plan["remove"]], [(ID[c], "finance")])
        self.assertEqual((plan["current"], plan["after"]), (3, 3))

    def test_nothing_to_do_is_an_empty_plan(self):
        a = ANA.lower()
        plan = self.plan({a: "owner"}, {a: "owner"})
        self.assertEqual((plan["add"], plan["role_change"], plan["remove"]), ([], [], []))

    def test_stops_when_no_owner_with_an_eligible_sign_in_would_remain(self):
        a, b = ANA.lower(), BO
        for current, desired, kept in (({}, {b: "support"}, ()), ({a: "owner"}, {a: "support"}, ()),
                                       ({a: "owner", b: "support"}, {b: "support"}, ()),
                                       # A kept owner record has no known eligible sign-in: no owner.
                                       ({a: "owner", b: "support"}, {b: "support"}, (a,))):
            with self.subTest(current=current, desired=desired, kept=kept):
                self.assertRaises(staff.Stop, self.plan, current, desired, kept)

    def test_stops_when_more_than_half_would_be_removed(self):
        a, b, c, d = (e.lower() for e in EMAILS)
        self.plan({a: "owner", b: "support", c: "finance", d: "ops"}, {a: "owner", b: "support"})  # half: allowed
        with self.assertRaises(staff.Stop) as caught:
            self.plan({a: "owner", b: "support", c: "finance", d: "ops"}, {a: "owner"})
        self.assertIn("3 of 4", str(caught.exception))

    def test_a_kept_record_is_neither_removed_nor_changed(self):
        a, b, c = ANA.lower(), BO, CY
        plan = self.plan({a: "owner", b: "support", c: "finance"}, {a: "owner", b: "support"}, kept=[c])
        self.assertEqual((plan["remove"], plan["role_change"], plan["add"]), ([], [], []))
        self.assertEqual([(k["user_id"], k["role"]) for k in plan["kept_unmatched"]], [(ID[c], "finance")])
        self.assertEqual(plan["after"], 3)
        self.assertEqual(staff.audit_rows(plan, RUN_ID), [])

    def test_a_record_on_no_line_is_removed(self):
        a, b, c = ANA.lower(), BO, CY
        plan = self.plan({a: "owner", b: "support", c: "finance"}, {a: "owner", b: "support"})
        self.assertEqual(([r["user_id"] for r in plan["remove"]], plan["kept_unmatched"]), ([ID[c]], []))

    def test_counts_a_sign_in_whose_email_differs_from_the_record(self):
        a, b = ANA.lower(), BO
        plan = staff.make_plan({ID[a]: ("owner", a), ID[b]: ("support", "old.bo@example.com")},
                               {ID[a]: ("owner", a), ID[b]: ("support", b)})
        self.assertEqual([d["user_id"] for d in plan["email_differs"]], [ID[b]])
        same_but_case = staff.make_plan({ID[a]: ("owner", ANA)}, {ID[a]: ("owner", a)})
        self.assertEqual(same_but_case["email_differs"], [])

    def test_stops_when_a_record_holds_the_email_for_another_sign_in(self):
        a, b = ANA.lower(), BO
        other = str(uuid.uuid4())
        with self.assertRaises(staff.Stop):
            staff.make_plan({ID[a]: ("owner", a), other: ("support", b)},
                            {ID[a]: ("owner", a), ID[b]: ("support", b)})

    def test_fingerprint_covers_kept_rows(self):
        a, b = ANA.lower(), BO
        p = self.plan({a: "owner", b: "support"}, {a: "owner"}, kept=[b])
        self.assertNotEqual(staff.fingerprint(p), staff.fingerprint(dict(p, kept_unmatched=[])))
        other = self.plan({a: "owner", b: "finance"}, {a: "owner"}, kept=[b])
        self.assertNotEqual(staff.fingerprint(p), staff.fingerprint(other))

    def test_fingerprint_changes_with_any_change_or_starting_record(self):
        a, b, c = ANA.lower(), BO, CY
        base = staff.fingerprint(self.plan({a: "owner", b: "support"}, {a: "owner", b: "ops"}))
        self.assertRegex(base, r"^[0-9a-f]{64}$")
        self.assertEqual(base, staff.fingerprint(self.plan({a: "owner", b: "support"}, {a: "owner", b: "ops"})))
        for other in (self.plan({a: "owner", b: "support"}, {a: "owner", b: "finance"}),
                      self.plan({a: "owner", b: "finance"}, {a: "owner", b: "ops"}),
                      self.plan({a: "owner", b: "support"}, {a: "owner", b: "ops", c: "ops"})):
            self.assertNotEqual(base, staff.fingerprint(other))

    def test_the_state_hash_follows_the_stored_email(self):
        a = ANA.lower()
        self.assertNotEqual(staff.state_hash({ID[a]: ("owner", a)}), staff.state_hash({ID[a]: ("owner", "x@example.com")}))
        self.assertEqual(staff.state_hash({ID[a]: ("owner", a)}), staff.state_hash({ID[a]: ("owner", ANA)}))


class AuditRows(unittest.TestCase):
    def test_one_row_per_change_with_the_hashed_user_id_and_the_run_id(self):
        a, b, c, d = (e.lower() for e in EMAILS)
        plan = staff.make_plan({ID[a]: ("owner", a), ID[b]: ("support", b), ID[c]: ("finance", c)},
                               {ID[a]: ("owner", a), ID[b]: ("ops", b), ID[d]: ("support", d)})
        rows = staff.audit_rows(plan, RUN_ID)
        sha = lambda e: hashlib.sha256(ID[e].encode()).hexdigest()
        self.assertEqual(rows, [
            ("add", "support", None, sha(d), RUN_ID),
            ("role_change", "ops", "support", sha(b), RUN_ID),
            ("remove", None, "finance", sha(c), RUN_ID),
        ])
        for row in rows:
            self.assertRegex(row[3], r"^[0-9a-f]{64}$")
            self.assertIn(row[0], ("add", "role_change", "remove"))

    def test_the_hash_is_of_the_canonical_lowercase_id(self):
        user_id = ID[BO]
        self.assertEqual(staff.user_id_hash(user_id.upper()), hashlib.sha256(user_id.encode()).hexdigest())

    def test_refuses_a_missing_or_odd_run_id(self):
        plan = staff.make_plan({}, {ID[ANA.lower()]: ("owner", ANA)})
        for run_id in ("", "12a", "1; drop"):
            self.assertRaises(staff.Stop, staff.audit_rows, plan, run_id)


class ApplySql(unittest.TestCase):
    def setUp(self):
        a, b, c, d = (e.lower() for e in EMAILS)
        self.plan = staff.make_plan({ID[a]: ("owner", ANA), ID[b]: ("support", b), ID[c]: ("finance", c)},
                                    {ID[a]: ("owner", ANA), ID[b]: ("ops", b), ID[d]: ("support", DEE)})
        self.sql = staff.apply_sql(self.plan, RUN_ID)

    def test_one_transaction_as_the_owner_role_under_a_lock(self):
        self.assertTrue(self.sql.startswith("begin;"))
        self.assertTrue(self.sql.rstrip().endswith("commit;"))
        self.assertEqual(self.sql.count("commit"), 1)
        role_at = self.sql.index(f"set local role {staff.WRITER_ROLE};")
        self.assertLess(role_at, self.sql.index("lock table authsec.staff_roles"))
        self.assertLess(self.sql.index("lock table authsec.staff_roles"), self.sql.index("delete from"))
        self.assertLess(self.sql.index("from auth.users"), role_at)

    def test_checks_the_starting_records_then_removes_before_it_adds(self):
        self.assertIn(f"<> '{self.plan['state']}'", self.sql)
        self.assertLess(self.sql.index("delete from"), self.sql.index("insert into authsec.staff_roles ("))
        self.assertIn(f"role = 'owner' and auth_user_id = any(array['{ID[ANA.lower()]}'::uuid])", self.sql)
        self.assertIn("authsec.vendor_staff_index", self.sql)

    def test_writes_an_audit_row_for_every_change(self):
        audits = re.findall(r"insert into authsec\.staff_roles_audit \(change, role, previous_role, "
                            r"user_id_hash, run_id\) values \(([^)]*)\)", self.sql)
        self.assertEqual(len(audits), 3)
        self.assertIn(f"'remove', null, 'finance', '{hashlib.sha256(ID[CY].encode()).hexdigest()}', '{RUN_ID}'",
                      audits)

    def test_carries_no_address_in_clear(self):
        self.assertNotIn("@", self.sql)


class Main(unittest.TestCase):
    def test_plan_prints_counts_and_a_fingerprint_and_changes_nothing(self):
        read = answer(users=[user(ANA), user(BO), user(CY)], current=[(ANA, "owner"), (CY, "ops")])
        code, out, err, fake = run_main(["plan"], secret_of((ANA, "owner"), (BO, "support"), (CY, "finance"),
                                                            (DEE, "ops")), read)
        self.assertEqual(code, 0, err)
        self.assertEqual(len(fake.sql), 1)
        self.assertIn("additions:      owner 0, support 1, finance 0, ops 0", out)
        self.assertIn("role changes:   owner 0, support 0, finance 1, ops 0", out)
        self.assertIn("no sign-in 1", out)
        self.assertRegex(out, r"plan fingerprint: [0-9a-f]{64}")
        no_address_in(self, out, err)
        no_address_in(self, *fake.sql, ids=False)

    def test_apply_with_the_approved_fingerprint_writes_once(self):
        secret = secret_of((ANA, "owner"), (BO, "support"))
        read = answer(users=[user(ANA), user(BO)], current=[(ANA, "owner")])
        _, out, _, _ = run_main(["plan"], secret, read)
        digest = re.search(r"fingerprint: ([0-9a-f]{64})", out).group(1)
        code, out, err, fake = run_main(["apply", "--fingerprint", digest], secret, read)
        self.assertEqual(code, 0, err)
        self.assertEqual(len(fake.sql), 2)
        self.assertIn("insert into authsec.staff_roles_audit", fake.sql[1])
        self.assertIn("Applied.", out)
        no_address_in(self, out, err)
        no_address_in(self, *fake.sql, ids=False)

    def test_plan_counts_kept_unmatched_and_email_differs_without_addresses(self):
        code, out, err, _ = run_main(["plan"], secret_of((ANA, "owner"), (CY, "finance")), answer(
            users=[user(ANA)], current=[(ANA, "owner"), (CY, "finance")]))
        self.assertEqual(code, 0, err)
        self.assertIn("kept, unmatched: owner 0, support 0, finance 1, ops 0", out)
        self.assertIn("removals:       owner 0, support 0, finance 0, ops 0", out)
        no_address_in(self, out, err)

    def test_apply_refuses_while_an_email_differs(self):
        secret = secret_of((ANA, "owner"), (BO, "support"))
        stored = answer(users=[user(ANA), user(BO)], current=[(ANA, "owner"), (BO, "support")])
        lines = stored.splitlines()
        lines[3] = lines[3].replace(json.dumps(BO), json.dumps("old.bo@example.org"))  # the record only
        stored = "\n".join(lines) + "\n"
        _, out, _, _ = run_main(["plan"], secret, stored)
        self.assertIn("email differs:  1", out)
        digest = re.search(r"fingerprint: ([0-9a-f]{64})", out).group(1)
        code, out, err, fake = run_main(["apply", "--fingerprint", digest], secret, stored)
        self.assertEqual((code, len(fake.sql)), (1, 1))
        self.assertIn("changed email", err)
        self.assertNotIn("example.org", out + err)
        no_address_in(self, out, err)

    def test_apply_refuses_a_plan_that_changed_since_approval(self):
        read = answer(users=[user(ANA), user(BO)], current=[(ANA, "owner")])
        code, out, err, fake = run_main(["apply", "--fingerprint", "0" * 64],
                                        secret_of((ANA, "owner"), (BO, "support")), read)
        self.assertEqual((code, len(fake.sql)), (1, 1))
        self.assertIn("not the approved one", err)
        self.assertNotIn("fingerprint:", out)

    def test_apply_refuses_without_a_fingerprint_before_reading_anything(self):
        for argv in (["apply"], ["apply", "--fingerprint", "abc"]):
            code, _, err, fake = run_main(argv, secret_of((ANA, "owner")), answer())
            self.assertEqual((code, fake.sql), (1, []))

    def test_every_stop_changes_nothing_and_prints_no_address(self):
        cases = {
            "empty secret": ("", answer()),
            "malformed": (f"{ANA};owner\n", answer()),
            "duplicate": (secret_of((ANA, "owner"), (ANA.lower(), "ops")), answer()),
            "unknown role": (secret_of((ANA, "root")), answer()),
            "no owner": (secret_of((BO, "support")), answer(users=[user(BO)])),
            "owner unmatched": (secret_of((ANA, "owner")), answer()),
            "over half removed": (secret_of((ANA, "owner")),
                                  answer(users=[user(ANA)], current=[(ANA, "owner"), (BO, "ops"), (CY, "ops")])),
            "owner role without policies": (secret_of((ANA, "owner")),
                                            answer(users=[user(ANA)], access=dict(FULL_ACCESS, policies=[]))),
            "incomplete answer": (secret_of((ANA, "owner")), "users []\n"),
        }
        for name, (secret, read) in cases.items():
            with self.subTest(name=name):
                code, out, err, fake = run_main(["plan"], secret, read)
                self.assertEqual(code, 1)
                self.assertIn("Stopped, nothing changed", err)
                self.assertLessEqual(len(fake.sql), 1)  # at most the read-only transaction
                no_address_in(self, out, err)

    def test_refuses_a_remote_database_without_verified_tls(self):
        fake = FakePsql(answer())
        env = {"STAFF_ROLES": secret_of((ANA, "owner")), "PGHOST": "db.example.com", "PGSSLMODE": "require"}
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(staff.main(["plan"], env, fake), 1)
        self.assertEqual(fake.sql, [])


class Mask(unittest.TestCase):
    def test_masks_each_validated_address_as_written_and_lowercased(self):
        code, out, err, fake = run_main(["mask"], secret_of((ANA, "owner"), (BO, "support")), answer())
        self.assertEqual((code, fake.sql), (0, []))
        self.assertEqual(out.splitlines(), [f"::add-mask::{ANA}", f"::add-mask::{ANA.lower()}", f"::add-mask::{BO}"])

    def test_a_bad_line_anywhere_stops_before_anything_is_printed(self):
        for bad in ("100%@example.com,ops", "b\u00f6@example.com,ops", "nope,ops", f"{CY},root"):
            with self.subTest(bad=bad):
                code, out, err, _ = run_main(["mask"], secret_of((ANA, "owner")) + bad + "\n", answer())
                self.assertEqual((code, out), (1, ""))
                no_address_in(self, err)
                self.assertNotIn("%", err)


class ApplyFailure(unittest.TestCase):
    def test_a_failed_apply_says_it_may_or_may_not_have_applied(self):
        secret = secret_of((ANA, "owner"), (BO, "support"))
        read = answer(users=[user(ANA), user(BO)], current=[(ANA, "owner")])
        _, out, _, _ = run_main(["plan"], secret, read)
        digest = re.search(r"fingerprint: ([0-9a-f]{64})", out).group(1)
        calls = []

        def failing(sql):
            calls.append(sql)
            if len(calls) == 2:
                raise staff.Stop("the database refused: ERROR:  connection lost")
            return read

        out, err = io.StringIO(), io.StringIO()
        env = {"STAFF_ROLES": secret, "PGHOST": "localhost", "GITHUB_RUN_ID": RUN_ID}
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = staff.main(["apply", "--fingerprint", digest], env, failing)
        self.assertEqual(code, 1)
        self.assertIn("may or may not have been applied", err.getvalue())
        self.assertNotIn("nothing changed", err.getvalue())


class PsqlErrors(unittest.TestCase):
    def test_keeps_the_error_line_only_without_rows_or_statement_text(self):
        stderr = (
            "psql:<stdin>:9: ERROR:  new row for relation \"staff_roles\" violates check constraint\n"
            f"DETAIL:  Failing row contains ({ID[BO]}, ops, {BO}).\n"
            "LINE 1: ... convert_from(decode('ImJvLnN1cHBvcnRAZXhhbXBsZS5jb20i', 'base64')\n"
            f"ERROR:  odd {BO} and ImJvLnN1cHBvcnRAZXhhbXBsZS5jb20i\n"
        )
        done = mock.Mock(returncode=3, stdout="", stderr=stderr)
        with mock.patch.object(staff.subprocess, "run", return_value=done):
            with self.assertRaises(staff.Stop) as caught:
                staff.psql("select 1")
        message = str(caught.exception)
        self.assertIn("violates check constraint", message)
        self.assertNotIn("Failing row", message)
        self.assertNotIn("ImJvLnN1cHBvcnRAZXhhbXBsZS5jb20i", message)
        no_address_in(self, message)

    def test_sql_travels_on_stdin(self):
        done = mock.Mock(returncode=0, stdout="ok", stderr="")
        with mock.patch.object(staff.subprocess, "run", return_value=done) as run:
            staff.psql("select 'secret-ish'")
        self.assertNotIn("select 'secret-ish'", " ".join(run.call_args.args[0]))
        self.assertEqual(run.call_args.kwargs["input"], "select 'secret-ish'")


if __name__ == "__main__":
    unittest.main()
