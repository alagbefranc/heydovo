#!/usr/bin/env python3
"""Checks scripts/staging-seed.py on a throwaway database with every migration (run by
scripts/db-test.sh and by services/order-booking-service/scripts/test-pg.sh, whose Worker tests then
read the seeded rows through the real services): the staging check refuses this database before
connecting; the seed runs as the services' runtime roles and writes what D-139 asks; a second run
changes nothing (each count and every seeded row the same). Exits 0 when all holds."""
import importlib.util
import os
import subprocess
import sys

spec = importlib.util.spec_from_file_location(
    "staging_seed", os.path.join(os.path.dirname(os.path.abspath(__file__)), "staging-seed.py"))
seed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seed)

failed = 0


def check(ok, what):
    global failed
    print(f"{'ok' if ok else 'not ok'} - {what}")
    failed |= not ok


def snapshot() -> str:
    """Every seeded row, as the database owner sees it (this throwaway database only)."""
    ids = ", ".join(seed.lit(v["id"]) for v in seed.VENDORS)
    sql = (
        f"select md5(string_agg(t, '|' order by t)) from ("
        f" select v::text as t from vendors.vendors v where id in ({ids})"
        f" union all select l::text from vendors.vendor_locations l where vendor_id in ({ids})"
        f" union all select h::text from vendors.vendor_hours h join vendors.vendor_locations l"
        f"  on l.id = h.location_id where l.vendor_id in ({ids})"
        f" union all select d::text from vendors.vendor_documents d where vendor_id in ({ids})"
        f" union all select c::text from vendors.vendor_categories c where vendor_id in ({ids})"
        f" union all select s::text from vendors.calendar_slots s where vendor_id in ({ids})"
        f" union all select p::text from catalogue.products p where vendor_id in ({ids})"
        f" union all select o::text from catalogue.services_offered o where vendor_id in ({ids})"
        f" union all select g::text from catalogue.vendor_signals_cache g where vendor_id in ({ids})"
        f" union all select count(*)::text from catalogue.embedding_jobs where vendor_id in ({ids})"
        f") rows;")
    done = subprocess.run(["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1",
                           "-U", "supabase_admin"], input=sql, text=True, capture_output=True)
    if done.returncode != 0:
        raise SystemExit(done.stderr.strip())
    return done.stdout.strip()


# This check writes: only ever to a throwaway database on this machine.
if os.environ.get("PGHOST") not in ("127.0.0.1", "localhost", "::1") or os.environ.get("PGSSLMODE") != "disable":
    raise SystemExit("check-staging-seed.py runs only on a throwaway database on this machine")

try:
    seed.require_staging(os.environ)
    check(False, "the staging check refuses this database")
except SystemExit:
    check(True, "the staging check refuses this database")

first = seed.seed_database()
counts = dict(line.rsplit(" ", 1) for line in first)
check(counts.get("vendors") == "2", "both sample vendors, approved")
check(counts.get("products") == str(len(seed.PRODUCTS)), "the grocer's products")
check(counts.get("services") == str(len(seed.SERVICES)), "the plumber's services")
# 6 slots a day for 14 days, less those already started today.
check(60 <= int(counts.get("free slots", "0")) <= 84, "the plumber's slots for 14 days")
before = snapshot()
second = seed.seed_database()
same = lambda lines: [l for l in lines if not l.startswith("free slots")]
check(same(second) == same(first), "a second run gives the same counts")
check(snapshot() == before, "a second run changes no row")

if failed:
    sys.exit(1)
