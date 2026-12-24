"""Unit tests for scripts/supabase-access.py and the Cloudflare part of scripts/db-roles.py.

  python3 -m unittest discover -s scripts -p 'test_*.py'

No network and no database: every call to an API is replaced. The database part of db-roles.py is
tested on a throwaway database by scripts/check-db-roles.py (scripts/db-test.sh).
"""
import importlib.util
import io
import json
import os
import sys
import unittest
import subprocess
import urllib.error
from http.client import IncompleteRead
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, os.path.join(HERE, file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


access = load("supabase_access", "supabase-access.py")
roles = load("db_roles", "db-roles.py")

REF = "abcdefghijklmnopqrst"
V4 = ["173.245.48.0/20", "104.16.0.0/13"]
V6 = ["2400:cb00::/32", "2606:4700::/32"]


def ips_answer(v4=V4, v6=V6):
    return {"result": {"ipv4_cidrs": v4, "ipv6_cidrs": v6}}


class Response(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


def http_error(code, body):
    return urllib.error.HTTPError("https://api.cloudflare.com/x", code, "error", {}, io.BytesIO(body.encode()))


class CloudflareRanges(unittest.TestCase):
    def test_takes_a_sane_list(self):
        with mock.patch.object(access, "http", return_value=ips_answer()):
            self.assertEqual(access.cloudflare_ranges(), (V4, V6))

    def test_refuses_an_empty_list(self):
        with mock.patch.object(access, "http", return_value=ips_answer(v4=[])):
            self.assertRaises(SystemExit, access.cloudflare_ranges)

    def test_refuses_a_range_broader_than_cloudflare_publishes(self):
        for v4, v6 in ((["0.0.0.0/0"], V6), (["10.0.0.0/8"], V6), (V4, ["2000::/3"])):
            with self.subTest(v4=v4, v6=v6), mock.patch.object(access, "http", return_value=ips_answer(v4, v6)):
                self.assertRaises(SystemExit, access.cloudflare_ranges)

    def test_refuses_something_that_is_not_a_range(self):
        with mock.patch.object(access, "http", return_value=ips_answer(v4=["not a range"])):
            self.assertRaises(SystemExit, access.cloudflare_ranges)


class Apply(unittest.TestCase):
    def test_waits_until_supabase_reports_the_list_in_force(self):
        answers = [
            {},  # the POST
            {"config": {"dbAllowedCidrs": ["1.1.1.1/32"], "dbAllowedCidrsV6": []}, "status": "applying"},
            {"config": {"dbAllowedCidrs": V4, "dbAllowedCidrsV6": V6}, "status": "applying"},
            {"config": {"dbAllowedCidrs": list(reversed(V4)), "dbAllowedCidrsV6": V6}, "status": "applied"},
        ]
        with mock.patch.object(access, "http", side_effect=answers) as http, mock.patch.object(access.time, "sleep"):
            access.apply("token", REF, V4, V6)
        self.assertEqual(http.call_count, 4)
        method, url, _, body = http.call_args_list[0].args
        self.assertEqual((method, body), ("POST", {"dbAllowedCidrs": V4, "dbAllowedCidrsV6": V6}))
        self.assertTrue(url.endswith(f"/{REF}/network-restrictions/apply"))

    def test_fails_when_the_list_never_matches(self):
        stale = {"config": {"dbAllowedCidrs": ["1.1.1.1/32"], "dbAllowedCidrsV6": []}, "status": "applied"}
        with mock.patch.object(access, "http", side_effect=[{}] + [stale] * 30), mock.patch.object(access.time, "sleep"):
            self.assertRaises(SystemExit, access.apply, "token", REF, V4, V6)


class Commands(unittest.TestCase):
    def run_main(self, command, **patches):
        env = {"SUPABASE_ACCESS_TOKEN": "t", "SUPABASE_PROJECT_REF": REF}
        with mock.patch.dict(os.environ, env), mock.patch.object(sys, "argv", ["x", command]), \
                mock.patch.object(access.time, "sleep"), mock.patch.object(access, "apply") as apply:
            with mock.patch.multiple(access, **patches):
                access.main()
        return apply

    def test_allow_runner_adds_only_this_runner(self):
        ranges = mock.Mock(return_value=(V4, V6))
        for address, v4, v6 in (
            ("203.0.113.7", V4 + ["203.0.113.7/32"], V6),
            ("2001:db8::7", V4, V6 + ["2001:db8::7/128"]),
        ):
            with self.subTest(address=address):
                apply = self.run_main(
                    "allow-runner", cloudflare_ranges=ranges,
                    runner_address=mock.Mock(return_value=access.ipaddress.ip_address(address)),
                )
                apply.assert_called_once_with("t", REF, v4, v6)

    def test_reset_leaves_cloudflare_ranges_only(self):
        runner = mock.Mock()
        apply = self.run_main("reset", cloudflare_ranges=mock.Mock(return_value=(V4, V6)), runner_address=runner)
        apply.assert_called_once_with("t", REF, V4, V6)
        runner.assert_not_called()

    def test_a_failed_call_is_tried_again(self):
        ranges = mock.Mock(side_effect=[access.ApiError("timeout"), (V4, V6)])
        apply = self.run_main("reset", cloudflare_ranges=ranges)
        apply.assert_called_once_with("t", REF, V4, V6)

    def test_gives_up_after_three_attempts(self):
        ranges = mock.Mock(side_effect=access.ApiError("down"))
        with self.assertRaises(SystemExit):
            self.run_main("reset", cloudflare_ranges=ranges)
        self.assertEqual(ranges.call_count, 3)

    def test_refuses_a_bad_project_ref(self):
        with mock.patch.dict(os.environ, {"SUPABASE_ACCESS_TOKEN": "t", "SUPABASE_PROJECT_REF": "../x"}), \
                mock.patch.object(sys, "argv", ["x", "reset"]):
            self.assertRaises(SystemExit, access.main)


class Http(unittest.TestCase):
    def test_calls_only_the_two_apis(self):
        with mock.patch.object(access.urllib.request, "urlopen") as urlopen:
            self.assertRaises(SystemExit, access.http, "GET", "https://example.com/v1/projects")
            urlopen.assert_not_called()

    def test_a_timeout_is_an_api_error_not_a_traceback(self):
        with mock.patch.object(access.urllib.request, "urlopen", side_effect=TimeoutError("timed out")):
            self.assertRaises(access.ApiError, access.http, "GET", f"{access.API}/{REF}/network-restrictions")

    def test_a_cut_body_is_an_api_error_not_a_traceback(self):
        with mock.patch.object(access.urllib.request, "urlopen", side_effect=IncompleteRead(b"{")):
            self.assertRaises(access.ApiError, access.http, "GET", f"{access.API}/{REF}/network-restrictions")

    def test_an_answer_without_a_config_is_an_api_error(self):
        with mock.patch.object(access, "http", side_effect=[{}, ["not", "a", "dict"]]):
            self.assertRaises(access.ApiError, access.apply, "token", REF, V4, V6)

    def test_reads_the_runner_address_through_the_same_checks(self):
        trace = Response(b"fl=1\nip=198.51.100.4\nts=1\n")
        with mock.patch.object(access.urllib.request, "urlopen", return_value=trace):
            self.assertEqual(str(access.runner_address()), "198.51.100.4")


ACCOUNT = "0123456789abcdef0123456789abcdef"
SECRET = "s3cr3t-" + "x" * 37


class HyperdriveCalls(unittest.TestCase):
    def setUp(self):
        self.cloudflare = roles.Cloudflare("token", ACCOUNT)
        sleep = mock.patch.object(roles.time, "sleep")
        sleep.start()
        self.addCleanup(sleep.stop)

    def put(self, existing):
        return self.cloudflare.put_hyperdrive(existing, "heydovo-staging-wallet", "db.abcdefghijklmnopqrst.supabase.co", "svc_wallet_app", SECRET)

    def test_an_error_never_carries_the_password_even_cut_short(self):
        # The password straddles the 500-character cut: scrubbing after the cut would leave its
        # first seven characters, which this checks for.
        body = "e" * 493 + SECRET + " more"
        with mock.patch.object(roles.urllib.request, "urlopen", side_effect=http_error(400, body)):
            with self.assertRaises(RuntimeError) as caught:
                self.put({"heydovo-staging-wallet": "id1"})
        self.assertNotIn(SECRET[:7], str(caught.exception))

    def test_an_unsuccessful_answer_is_scrubbed_too(self):
        answer = Response(json.dumps({"success": False, "errors": [{"message": f"bad {SECRET}"}]}).encode())
        with mock.patch.object(roles.urllib.request, "urlopen", return_value=answer):
            with self.assertRaises(RuntimeError) as caught:
                self.cloudflare.call("PUT", "/hyperdrive/configs/id1", {"origin": {"password": SECRET}})
        self.assertNotIn(SECRET, str(caught.exception))
        self.assertIn("[hidden]", str(caught.exception))

    def test_a_timeout_is_retried(self):
        ok = Response(json.dumps({"success": True, "result": {"id": "id1"}}).encode())
        with mock.patch.object(roles.urllib.request, "urlopen", side_effect=[TimeoutError("timed out"), ok]):
            self.assertEqual(self.put({"heydovo-staging-wallet": "id1"}), "id1")

    def test_a_cut_body_is_retried(self):
        ok = Response(json.dumps({"success": True, "result": {"id": "id1"}}).encode())
        with mock.patch.object(roles.urllib.request, "urlopen", side_effect=[IncompleteRead(b"{"), ok]):
            self.assertEqual(self.put({"heydovo-staging-wallet": "id1"}), "id1")

    def test_a_result_that_is_not_a_config_is_a_failure(self):
        with mock.patch.object(self.cloudflare, "call", return_value={"success": True, "result": ["x"]}) as call:
            self.assertRaises(RuntimeError, self.put, {"heydovo-staging-wallet": "id1"})
        self.assertEqual(call.call_count, 3)

    def test_a_create_that_may_have_happened_is_not_made_twice(self):
        calls = []

        def fake_call(method, path, body=None):
            calls.append((method, path))
            if method == "POST":
                raise RuntimeError("timed out")  # it was created, but the answer was lost
            if method == "GET":
                return {"success": True, "result": [{"name": "heydovo-staging-wallet", "id": "id9"}]}
            return {"success": True, "result": {"id": "id9"}}

        with mock.patch.object(self.cloudflare, "call", side_effect=fake_call):
            self.assertEqual(self.put({}), "id9")
        self.assertEqual([c[0] for c in calls], ["POST", "GET", "PUT"])

    def test_gives_up_after_three_attempts(self):
        with mock.patch.object(self.cloudflare, "call", side_effect=RuntimeError("down")) as call:
            self.assertRaises(RuntimeError, self.put, {"heydovo-staging-wallet": "id1"})
        self.assertEqual(call.call_count, 3)

    def test_the_body_turns_caching_off_and_names_the_role(self):
        with mock.patch.object(self.cloudflare, "call", return_value={"success": True, "result": {"id": "id1"}}) as call:
            self.put({"heydovo-staging-wallet": "id1"})
        method, path, body = call.call_args.args
        self.assertEqual((method, path), ("PUT", "/hyperdrive/configs/id1"))
        self.assertEqual(body["caching"], {"disabled": True})
        # Hyperdrive's default is 60 for each config, which is all the database takes in total.
        self.assertEqual(body["origin_connection_limit"], 5)
        self.assertEqual((body["origin"]["user"], body["origin"]["port"]), ("svc_wallet_app", 5432))

    def test_a_dry_run_calls_nothing(self):
        dry = roles.Cloudflare("token", ACCOUNT, dry_run=True)
        with mock.patch.object(roles.urllib.request, "urlopen") as urlopen:
            self.assertEqual(dry.put_hyperdrive({}, "n", "h", "u", SECRET), "(would be created)")
        urlopen.assert_not_called()

    def test_refuses_an_account_id_that_is_not_one(self):
        self.assertRaises(ValueError, roles.Cloudflare, "token", "../../x")


class RotationOrder(unittest.TestCase):
    """main(): a role's old sessions end only once Hyperdrive has its new password."""

    def run_main(self, put_fails=None, password_fails=()):
        put_fails = put_fails or {}
        puts = []

        class FakeCloudflare:
            def __init__(self, *args):
                pass

            def hyperdrive_configs(self):
                return {}

            def put_hyperdrive(self, existing, name, host, user, password):
                puts.append(user)
                if name in put_fails:
                    raise put_fails[name]
                return "id-" + name

        def set_password(role, password):
            if role in password_fails:
                raise roles.subprocess.CalledProcessError(1, "psql")

        env = {
            "CLOUDFLARE_API_TOKEN": "t",
            "CLOUDFLARE_ACCOUNT_ID": ACCOUNT,
            "HYPERDRIVE_HOST": "db.abcdefghijklmnopqrst.supabase.co",
        }
        with mock.patch.dict(os.environ, env), \
                mock.patch.object(sys, "argv", ["db-roles.py", "--env", "staging"]), \
                mock.patch.object(roles, "require_safe_connection"), \
                mock.patch.object(roles, "Cloudflare", FakeCloudflare), \
                mock.patch.object(roles, "set_role_password", side_effect=set_password), \
                mock.patch.object(roles, "end_sessions", return_value=0) as end, \
                mock.patch("builtins.print"):
            code = roles.main()
        return code, puts, [c.args[0] for c in end.call_args_list]

    def test_all_well(self):
        code, puts, ended = self.run_main()
        self.assertEqual(code, 0)
        self.assertEqual(len(ended), len(roles.SERVICES))
        self.assertEqual(puts, ended)

    def test_a_failed_hyperdrive_update_keeps_that_role_s_sessions(self):
        for error in (RuntimeError("down"), KeyError("id"), AttributeError("get")):
            with self.subTest(error=type(error).__name__):
                code, puts, ended = self.run_main(put_fails={"heydovo-staging-wallet": error})
                self.assertEqual(code, 1)
                self.assertIn("svc_wallet_app", puts)
                self.assertNotIn("svc_wallet_app", ended)
                self.assertEqual(len(ended), len(roles.SERVICES) - 1)  # the others carry on

    def test_a_password_not_set_touches_nothing_else_for_that_role(self):
        code, puts, ended = self.run_main(password_fails={"svc_orders_app"})
        self.assertEqual(code, 1)
        self.assertNotIn("svc_orders_app", puts)
        self.assertNotIn("svc_orders_app", ended)


class PsqlErrors(unittest.TestCase):
    def test_a_failed_statement_prints_no_verifier(self):
        verifier = roles.scram_verifier("x" * 43)
        failed = subprocess.CompletedProcess(
            ["psql"], 3, stdout="", stderr=f"ERROR:  syntax error\nLINE 2: alter role svc_user_app with password '{verifier}';\n"
        )
        printed = io.StringIO()
        with mock.patch.object(roles.subprocess, "run", return_value=failed), mock.patch.object(sys, "stderr", printed):
            self.assertRaises(subprocess.CalledProcessError, roles.psql, "alter role ...")
        self.assertIn("syntax error", printed.getvalue())
        self.assertNotIn(verifier.split("$")[2], printed.getvalue())
        self.assertNotIn("SCRAM-SHA-256$", printed.getvalue())


class SafeConnection(unittest.TestCase):
    def test_this_machine_needs_no_tls(self):
        for host in ("", "localhost", "127.0.0.1", "::1", "/var/run/postgresql"):
            roles.require_safe_connection({"PGHOST": host})

    def test_another_machine_needs_verified_tls(self):
        remote = {"PGHOST": "aws-0-ca-central-1.pooler.supabase.com"}
        for mode in (None, "disable", "require", "prefer"):
            env = dict(remote, **({"PGSSLMODE": mode} if mode else {}))
            self.assertRaises(SystemExit, roles.require_safe_connection, env)
        roles.require_safe_connection(dict(remote, PGSSLMODE="verify-full"))

    def test_only_pghost_names_the_database(self):
        for extra in ({"PGHOSTADDR": "10.0.0.1"}, {"PGSERVICE": "x"}, {"PGHOST": "a,b"}):
            self.assertRaises(SystemExit, roles.require_safe_connection, dict({"PGHOST": "localhost"}, **extra))


if __name__ == "__main__":
    unittest.main()
