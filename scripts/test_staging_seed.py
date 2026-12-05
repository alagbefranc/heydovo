"""Unit tests for scripts/staging-seed.py (D-139): the staging guard, the services' own SQL it
reuses, the made-up data and the settings step. No network and no database; the seed itself runs
on a throwaway database in scripts/check-staging-seed.py (scripts/db-test.sh) and, read by the real
Workers, in services/order-booking-service (scripts/test-pg.sh).

  python3 -m unittest discover -s scripts -p 'test_*.py'
"""
import importlib.util
import json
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


class Settings(unittest.TestCase):
    def test_the_checked_in_defaults_are_json(self):
        with open(seed.SETTINGS_FILE, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["serviceFeeCents"], 250)

    def test_writes_only_when_absent(self):
        calls = []

        def run(argv, **_):
            calls.append(argv)
            out = "[]" if "list" in argv else ""
            return mock.Mock(returncode=0, stdout=out, stderr="")

        with mock.patch.object(seed.subprocess, "run", side_effect=run):
            seed.ensure_settings()
        self.assertEqual(len(calls), 2)
        put = calls[1]
        self.assertEqual(put[:6], ["npx", "--no-install", "wrangler", "kv", "key", "put"])
        for flag in ("--binding", "CONFIG_KV", "--env", "staging", "--remote", "--path", seed.SETTINGS_FILE):
            self.assertIn(flag, put)

    def test_leaves_an_existing_value(self):
        calls = []

        def run(argv, **_):
            calls.append(argv)
            return mock.Mock(returncode=0, stdout=json.dumps([{"name": "settings:v1"}]), stderr="")

        with mock.patch.object(seed.subprocess, "run", side_effect=run):
            seed.ensure_settings()
        self.assertEqual(len(calls), 1)
        self.assertIn("list", calls[0])


if __name__ == "__main__":
    unittest.main()
