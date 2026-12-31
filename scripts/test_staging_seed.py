"""Unit tests for scripts/staging-seed.py (D-139): the staging guard, the services' own SQL it
reuses, the made-up data and the settings step. No network and no database; the seed itself runs
on a throwaway database in scripts/check-staging-seed.py (scripts/db-test.sh) and, read by the real
Workers, in services/order-booking-service (scripts/test-pg.sh).

  python3 -m unittest discover -s scripts -p 'test_*.py'
"""
import importlib.util
import os
import re
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("staging_seed", os.path.join(HERE, "staging-seed.py"))
seed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seed)

REF = seed.STAGING_REF
POOLER = "aws-1-ca-central-1.pooler.supabase.com"
STAGING = {
    "PGHOST": POOLER,
    "PGUSER": f"postgres.{REF}",
    "PGPASSWORD": "x",
    "PGSSLMODE": "verify-full",
    "PGSSLROOTCERT": "/ca.crt",
}


class StagingGuard(unittest.TestCase):
    def refused(self, **change):
        env = {k: v for k, v in {**STAGING, **change}.items() if v is not None}
        with self.assertRaises(SystemExit):
            seed.require_staging(env)

    def test_accepts_the_staging_pooler(self):
        seed.require_staging(dict(STAGING))

    def test_accepts_the_staging_direct_host(self):
        seed.require_staging({**STAGING, "PGHOST": f"db.{REF}.supabase.co", "PGUSER": "postgres"})

    def test_refuses_this_machine(self):
        self.refused(PGHOST="127.0.0.1", PGUSER="postgres", PGSSLMODE="disable")
        self.refused(PGHOST="localhost")
        self.refused(PGHOST=None)

    def test_refuses_another_project(self):
        self.refused(PGUSER="postgres.abcdefghijklmnopqrst")
        self.refused(PGHOST="db.abcdefghijklmnopqrst.supabase.co", PGUSER="postgres")
        self.refused(PGUSER="postgres")

    def test_refuses_another_host(self):
        self.refused(PGHOST="evil.example.com")
        self.refused(PGHOST=f"{POOLER}.evil.example.com")
        self.refused(PGHOST=f"db.{REF}.supabase.co.evil.example.com", PGUSER="postgres")

    def test_refuses_without_verified_tls(self):
        self.refused(PGSSLMODE="require")
        self.refused(PGSSLMODE="verify-ca")
        self.refused(PGSSLROOTCERT=None)

    def test_refuses_another_database_or_a_redirect(self):
        self.refused(PGDATABASE="other")
        self.refused(PGSERVICE="x")
        self.refused(PGHOSTADDR="10.0.0.1")
        self.refused(PGOPTIONS="-c role=x")

    def test_main_refuses_before_any_connection(self):
        with mock.patch.dict(os.environ, {"PGHOST": "127.0.0.1", "PGUSER": "postgres"}, clear=True), \
                mock.patch.object(seed.subprocess, "run") as run:
            with self.assertRaises(SystemExit):
                seed.main(["db"])
            run.assert_not_called()


class OwnerPart(unittest.TestCase):
    """`owner`: the sample grocer's owner is the one sign-in made on the day given (D-258)."""

    def test_main_refuses_before_any_connection(self):
        with mock.patch.object(seed, "psql", side_effect=AssertionError("connected")), \
                mock.patch.dict(os.environ, {"PGHOST": "127.0.0.1"}, clear=True):
            with self.assertRaises(SystemExit):
                seed.main(["owner", "--signed-up", "2026-12-10"])

    def test_the_day_is_required_and_a_real_date(self):
        for args in (["owner"], ["owner", "--signed-up", ""], ["owner", "--signed-up", "2026-13-01"],
                     ["owner", "--signed-up", "2026-12-10' or true --"],
                     ["db", "--signed-up", "2026-12-10"]):
            with self.subTest(args), mock.patch.dict(os.environ, STAGING, clear=True), \
                    mock.patch.object(seed, "psql", side_effect=AssertionError("connected")), \
                    mock.patch("sys.stderr"):
                with self.assertRaises(SystemExit):
                    seed.main(args)

    def test_stops_unless_exactly_one_sign_in_fits(self):
        one = "0193a4b2-0000-4000-8000-0000000000a1"
        for found in ("", f"{one}\n0193a4b2-0000-4000-8000-0000000000a2\n", "not an id\n"):
            with self.subTest(found), mock.patch.object(seed, "psql", side_effect=["system\n||||\nowners 0\n", found]):
                with self.assertRaises(SystemExit) as stopped:
                    seed.link_owner("2026-12-10")
                self.assertNotIn(one, str(stopped.exception))

    def test_a_store_that_has_an_owner_is_left_alone(self):
        with mock.patch.object(seed, "psql", side_effect=["system\n||||\nowners 1\n"]) as psql:
            self.assertEqual(seed.link_owner("2026-12-10"), "owner already there")
        self.assertEqual(psql.call_count, 1)

    def test_stops_when_the_store_cannot_be_read(self):
        with mock.patch.object(seed, "psql", side_effect=["system\n||||\n"]) as psql:
            with self.assertRaises(SystemExit):
                seed.link_owner("2026-12-10")
        self.assertEqual(psql.call_count, 1)

    def test_ids_are_new_version_7_uuids(self):
        a, b = seed.uuid7(), seed.uuid7()
        self.assertNotEqual(a, b)
        for value in (a, b):
            self.assertRegex(value, r"^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")


class ServiceSql(unittest.TestCase):
    def test_reads_a_statement_and_its_interpolations(self):
        sql = seed.service_sql("catalogue-quotes-service", "PRODUCT_INSERT_SQL")
        self.assertTrue(sql.startswith("insert into catalogue.products (id, vendor_id"))
        self.assertNotIn("${", sql)
        self.assertIn("$20", sql)

    def test_reads_a_double_quoted_constant(self):
        self.assertIn("vendor_id", seed.service_sql("vendor-service", "SLOT_COLUMNS"))

    def test_unknown_statement_stops(self):
        with self.assertRaises(SystemExit):
            seed.service_sql("vendor-service", "NO_SUCH_SQL")

    def test_every_statement_the_seed_uses_exists(self):
        for service, name in seed.STATEMENTS:
            self.assertTrue(seed.service_sql(service, name))


class MadeUpData(unittest.TestCase):
    def test_only_fictional_555_numbers(self):
        for vendor in seed.VENDORS:
            self.assertRegex(vendor["phone"], r"^\+141655501[0-9]{2}$")

    def test_about_twenty_products_with_prices_and_stock(self):
        self.assertGreaterEqual(len(seed.PRODUCTS), 18)
        for product in seed.PRODUCTS:
            self.assertGreater(product["price"], 0)
            self.assertIsInstance(product["price"], int)
            self.assertIn(product["tax"], ("grocery", "general", "prepared_food"))
            self.assertGreater(product["stock"], 0)

    def test_services_have_callout_and_emergency_fees(self):
        self.assertGreaterEqual(len(seed.SERVICES), 1)
        for service in seed.SERVICES:
            self.assertGreater(service["callout"], 0)
            self.assertGreater(service["emergency"], service["callout"])

    def test_ids_are_unique_uuids(self):
        ids = [v["id"] for v in seed.VENDORS] + [v["location"] for v in seed.VENDORS]
        ids += [p["id"] for p in seed.PRODUCTS] + [s["id"] for s in seed.SERVICES]
        ids += [d["id"] for d in seed.DOCUMENTS]
        self.assertEqual(len(ids), len(set(ids)))
        for value in ids:
            self.assertRegex(value, r"^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")

    def test_literals_cannot_break_out(self):
        self.assertEqual(seed.lit("O'Brien"), "'O''Brien'")
        self.assertEqual(seed.lit(None), "null")
        self.assertEqual(seed.lit(True), "true")
        self.assertEqual(seed.lit(12), "12")
        with self.assertRaises(ValueError):
            seed.lit("a\\b")


if __name__ == "__main__":
    unittest.main()
