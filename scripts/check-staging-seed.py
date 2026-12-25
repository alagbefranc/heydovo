#!/usr/bin/env python3
"""Checks scripts/staging-seed.py on a throwaway database with every migration (run by
scripts/db-test.sh and by services/order-booking-service/scripts/test-pg.sh, whose Worker tests then
read the seeded rows through the real services): the staging check refuses this database before
connecting; the seed runs as the services' runtime roles and writes what D-139 asks; a second run
changes nothing (each count and every seeded row the same); the owner part (D-258) links the one
sign-in that fits, changes nothing when none or two do, and never a second time. Exits 0 when all
holds."""
import contextlib
import importlib.util
import io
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


def as_superuser(sql: str) -> str:
    """This throwaway database only: the image's superuser."""
    done = subprocess.run(["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1",
                           "-U", "supabase_admin"], input=sql, text=True, capture_output=True)
    if done.returncode != 0:
        raise SystemExit(done.stderr.strip())
    return done.stdout.strip()


def snapshot() -> str:
    """Every seeded row, as the database owner sees it."""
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
    return as_superuser(sql)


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

# The owner part (D-258). Supabase Auth names the confirmation `email_confirmed_at`; the image's
# older table does not have it yet.
DAY, OTHER_DAY, OWNER = "2026-12-10", "2026-12-11", "0193a4b2-0000-4000-8000-0000000000c1"
as_superuser(f"""
  alter table auth.users add column if not exists email_confirmed_at timestamptz,
    add column if not exists banned_until timestamptz, add column if not exists deleted_at timestamptz,
    add column if not exists is_anonymous boolean not null default false;
  create table if not exists auth.mfa_factors (id uuid primary key, user_id uuid not null,
    factor_type text not null, status text not null);
  grant select on auth.mfa_factors to postgres;
  insert into auth.users (id, email, email_confirmed_at, created_at, raw_app_meta_data) values
    ('{OWNER}', 'owner@example.com', '{DAY}T10:47:00Z', '{DAY}T10:46:00Z', '{{"provider":"email"}}'),
    ('0193a4b2-0000-4000-8000-0000000000c2', 'late@example.com', now(), '{OTHER_DAY}T00:00:00Z', '{{}}'),
    ('0193a4b2-0000-4000-8000-0000000000c3', 'open@example.com', null, '{DAY}T11:00:00Z', '{{}}'),
    ('0193a4b2-0000-4000-8000-0000000000c4', 'store@example.com', now(), '{DAY}T12:00:00Z',
     '{{"vendor_ids":["{seed.PLUMBER["id"]}"],"vendor_role":"owner"}}'),
    ('0193a4b2-0000-4000-8000-0000000000c6', 'nocode@example.com', now(), '{DAY}T14:00:00Z', '{{}}'),
    ('0193a4b2-0000-4000-8000-0000000000c7', 'staff@example.com', now(), '{DAY}T15:00:00Z', '{{}}');
  insert into auth.mfa_factors (id, user_id, factor_type, status)
    select gen_random_uuid(), id, 'totp',
           case when email = 'nocode@example.com' then 'unverified' else 'verified' end
    from auth.users where id::text like '0193a4b2-0000-4000-8000-%';
  insert into authsec.staff_roles (auth_user_id, role, email)
    values ('0193a4b2-0000-4000-8000-0000000000c7', 'ops', 'staff@example.com');""")


def linked() -> str:
    """Everything the owner part may write."""
    return as_superuser("""
      select md5(coalesce(string_agg(t, '|' order by t), '')) from (
        select s::text as t from vendors.vendor_staff s
        union all select o::text from vendors.outbox o
        union all select u::text from auth.users u) rows;""")


def stops(day: str) -> bool:
    try:
        seed.link_owner(day)
    except SystemExit:
        return True
    return False


untouched = linked()
check(stops("2026-12-09") and linked() == untouched, "no sign-in made that day: stopped, nothing written")
as_superuser(f"""insert into auth.users (id, email, email_confirmed_at, created_at) values
  ('0193a4b2-0000-4000-8000-0000000000c5', 'second@example.com', now(), '{DAY}T13:00:00Z');
  insert into auth.mfa_factors (id, user_id, factor_type, status) values
  (gen_random_uuid(), '0193a4b2-0000-4000-8000-0000000000c5', 'totp', 'verified');""")
untouched = linked()
check(stops(DAY) and linked() == untouched, "two sign-ins made that day: stopped, nothing written")
as_superuser("delete from auth.users where email = 'second@example.com';")
# A sign-in that got a store after it was picked: the staff row and the event go back with it.
untouched = linked()
with contextlib.redirect_stderr(io.StringIO()):
    try:
        seed.psql(seed.link_owner_sql("0193a4b2-0000-4000-8000-0000000000c4"))
        kept = False
    except SystemExit:
        kept = linked() == untouched
check(kept, "a sign-in that has a store by then: stopped, nothing written")
# Postgres prints the whole row a check refuses, here a sign-in with its address.
as_superuser("""alter table auth.users add constraint refuses_owner
  check (raw_app_meta_data->>'vendor_role' is distinct from 'owner') not valid;""")
errors = io.StringIO()
with contextlib.redirect_stderr(errors):
    kept = stops(DAY) and linked() == untouched
as_superuser("alter table auth.users drop constraint refuses_owner;")
check(kept and "ERROR" in errors.getvalue() and "owner@example.com" not in errors.getvalue()
      and OWNER not in errors.getvalue(), "a database error keeps nothing and names no sign-in")
check(seed.link_owner(DAY) == "owner linked", "the one sign-in that fits is linked")
check(as_superuser(f"""select count(*) from vendors.vendor_staff where vendor_id = '{seed.GROCER["id"]}'
  and auth_user_id = '{OWNER}' and role = 'owner' and location_ids = '{{}}';""") == "1",
      "it is the sample grocer's owner")
check(as_superuser(f"select raw_app_meta_data::text from auth.users where id = '{OWNER}';") ==
      f'{{"provider": "email", "vendor_ids": ["{seed.GROCER["id"]}"], "vendor_role": "owner"}}',
      "the sign-in names that store and keeps what it had")
check(as_superuser(f"""select count(*) from vendors.outbox o join vendors.vendor_staff s
  on o.envelope->'data'->'staff'->0->>'staffId' = s.id::text
  where o.type = 'vendor.updated' and o.id::text = o.envelope->>'id';""") == "1",
      "one event tells the other services")
after = linked()
check(seed.link_owner(DAY) == "owner already there" and linked() == after, "a second run changes nothing")

if failed:
    sys.exit(1)
