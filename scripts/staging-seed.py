#!/usr/bin/env python3
"""The staging seed (D-139): one sample grocer and one sample plumber on staging, made-up data only.

  db   writes, through each service's own runtime role and under its row level security (the
       login switches to svc_vendor_app, then svc_catalogue_app; never a superuser for service
       data), with the services' own SQL statements read from their src/db.ts where one exists:
       - vendor-service: "Sample Corner Grocer" (approved, product, pickup and delivery on, a 555
         public phone, at a public market in Toronto) and "Sample Plumbing Co." (approved,
         service, a 555 public phone, a service area over Toronto, its insurance and plumbing
         licence on file as approved documents with no file behind them), both open all day, 00:00 to 23:59:59
         (staging only, so a test at almost any time finds them), and the plumber's 2-hour slots from
         08:00 to 20:00 Toronto time for the next 14 days;
       - catalogue-quotes-service: both vendors approved in its status cache, the grocer's
         products with prices and stock, the plumber's services with call-out and emergency fees,
         and an embedding job for each, as the vendor portal would queue it.
       Idempotent: a row already there is never changed; a re-run adds only what is missing (and
       the slots of days not yet seeded). Nothing is seeded in user-service: its served-area check
       is a stand-in that fails closed until admin-service exists (docs/PENDING.md).
  owner  makes a real sign-in the sample grocer's owner (D-258), so a person can run that store in
       the vendor portal: the one confirmed sign-in with a working authenticator, made on the day
       given (UTC), that has no store and is not Hey Dovo staff.
       As vendor-service does when someone applies: the owner's staff row and `vendor.updated` in its
       outbox (auth-security's staff index and status cache follow from the event), and the store in
       the sign-in's `app_metadata`, all in one transaction. Stops when no sign-in or more than one
       fits, and does nothing when the store has an owner. Prints no id and no address.

Refuses anything but the staging project (ref below) over verified TLS, before connecting.
Credentials only from the environment: PGHOST (the session pooler), PGUSER
(postgres.<staging ref>), PGPASSWORD, PGSSLMODE=verify-full, PGSSLROOTCERT. Prints counts only.
delivery-service's `settings:v1` is not seeded here: Terraform writes it (infra/CLAUDE.md, KV).

  python3 scripts/staging-seed.py db     (.github/workflows/staging-seed.yml runs both)
  python3 scripts/staging-seed.py owner --signed-up 2026-12-10
"""
import argparse
import datetime
import os
import re
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# heydovo-staging; not secret (it is part of every URL of the project).
STAGING_REF = "ednytqndxmqbiuuukxbr"
TIMEZONE = "America/Toronto"


def _id(tail: str) -> str:
    """A fixed id in the shape the services make (version 7), so a re-run finds its own rows."""
    return f"00000000-0000-7000-8000-5eed{tail}"


# Made-up businesses at public, non-residential places; 555-01xx numbers are fictional.
VENDORS = [
    {
        "id": _id("000000a1"), "location": _id("000000a2"), "kind": "product",
        "legal": "Sample Corner Grocer (staging)", "name": "Sample Corner Grocer",
        "phone": "+14165550150", "category": "grocery",
        # St. Lawrence Market, a public market.
        "line1": "93 Front St E", "postal": "M5E 1C3", "lng": -79.3716, "lat": 43.6487,
        "pickup": True, "delivery": True, "radius_m": 8000, "area": None,
    },
    {
        "id": _id("000000b1"), "location": _id("000000b2"), "kind": "service",
        "legal": "Sample Plumbing Co. (staging)", "name": "Sample Plumbing Co.",
        "phone": "+14165550151", "category": "plumbing",
        # Toronto Reference Library, a public building.
        "line1": "789 Yonge St", "postal": "M4W 2G8", "lng": -79.3868, "lat": 43.6719,
        "pickup": False, "delivery": False, "radius_m": 0,
        # The city of Toronto, roughly: Etobicoke to Scarborough, the lake to Steeles.
        "area": "POLYGON((-79.64 43.58, -79.11 43.58, -79.11 43.86, -79.64 43.86, -79.64 43.58))",
    },
]
GROCER, PLUMBER = VENDORS

# (name, category, size, price in cents, tax category); every one in stock.
_PRODUCTS = [
    ("Bananas", "produce", "1 bunch", 199, "grocery"),
    ("Gala apples", "produce", "1.36 kg bag", 549, "grocery"),
    ("Carrots", "produce", "907 g", 249, "grocery"),
    ("Yellow onions", "produce", "1.36 kg bag", 399, "grocery"),
    ("Russet potatoes", "produce", "4.54 kg bag", 699, "grocery"),
    ("Baby spinach", "produce", "142 g", 399, "grocery"),
    ("2% milk", "dairy", "4 L", 649, "grocery"),
    ("Large eggs", "dairy", "12", 479, "grocery"),
    ("Plain yogurt", "dairy", "750 g", 399, "grocery"),
    ("Old cheddar", "dairy", "400 g", 799, "grocery"),
    ("Whole wheat bread", "bakery", "675 g", 349, "grocery"),
    ("Long-grain rice", "pantry", "2 kg", 699, "grocery"),
    ("Spaghetti", "pantry", "900 g", 249, "grocery"),
    ("Chickpeas", "pantry", "540 mL can", 179, "grocery"),
    ("Peanut butter", "pantry", "1 kg", 649, "grocery"),
    ("Rolled oats", "pantry", "1 kg", 449, "grocery"),
    ("Ground coffee", "pantry", "340 g", 999, "grocery"),
    ("Sparkling water", "beverages", "12 x 355 mL", 599, "general"),
    ("Dish soap", "household", "740 mL", 399, "general"),
    ("Paper towels", "household", "6 rolls", 899, "general"),
    ("Chicken Caesar wrap", "deli", "1 wrap", 799, "prepared_food"),
]
PRODUCTS = [
    {"id": _id(f"0000d{n:03x}"), "name": name, "category": category, "size": size,
     "price": price, "tax": tax, "stock": 40}
    for n, (name, category, size, price, tax) in enumerate(_PRODUCTS, start=1)
]

SERVICES = [
    {"id": _id("0000c001"), "name": "Leak repair", "pricing": "hourly", "price": None,
     "hourly": 9500, "callout": 8900, "emergency": 14900},
    {"id": _id("0000c002"), "name": "Drain unclogging", "pricing": "fixed", "price": 15000,
     "hourly": None, "callout": 8900, "emergency": 14900},
    {"id": _id("0000c003"), "name": "Faucet replacement", "pricing": "fixed", "price": 12000,
     "hourly": None, "callout": 8900, "emergency": 14900},
]

# What a trade needs on file to be offered (vendors.required_documents: every trade's liability
# insurance, and a plumber's licence). Rows only: there is no file behind them.
DOCUMENTS = [
    {"id": _id("000000b3"), "kind": "insurance_liability"},
    {"id": _id("000000b4"), "kind": "licence_plumbing"},
]

# The services' own statements this seed runs (service folder, constant in its src/db.ts).
STATEMENTS = [
    ("vendor-service", "VENDOR_INSERT_SQL"),
    ("vendor-service", "VENDOR_SAVE_SQL"),
    ("vendor-service", "CATEGORY_INSERT_SQL"),
    ("vendor-service", "LOCATION_INSERT_SQL"),
    ("vendor-service", "LOCATION_SAVE_SQL"),
    ("vendor-service", "HOURS_INSERT_SQL"),
    ("vendor-service", "DOCUMENT_INSERT_SQL"),
    ("vendor-service", "DOCUMENT_SAVE_SQL"),
    ("vendor-service", "STAFF_INSERT_SQL"),
    ("catalogue-quotes-service", "VENDOR_STATUS_SET_SQL"),
    ("catalogue-quotes-service", "PRODUCT_INSERT_SQL"),
    ("catalogue-quotes-service", "SERVICE_INSERT_SQL"),
    ("catalogue-quotes-service", "JOB_INSERT_SQL"),
]


def service_sql(service: str, name: str) -> str:
    """A statement as a service runs it: the constant `name` in services/<service>/src/db.ts, its
    `${OTHER}` parts filled from the same file's constants. Anything else stops the run."""
    with open(os.path.join(ROOT, "services", service, "src", "db.ts"), encoding="utf-8") as f:
        source = f.read()
    consts = {m[0]: m[1] or m[2] for m in re.findall(r'const ([A-Z][A-Z0-9_]*) =\s*(?:`([^`]*)`|"([^"]*)")', source)}

    def resolve(key, depth=0):
        if key not in consts or depth > 5:
            raise SystemExit(f"{service}: no statement {key} in src/db.ts")
        return re.sub(r"\$\{([A-Z][A-Z0-9_]*)\}", lambda m: resolve(m[1], depth + 1), consts[key])

    sql = resolve(name)
    if "${" in sql or "`" in sql:
        raise SystemExit(f"{service}: {name} is not a plain statement")
    return sql


class Raw(str):
    """A fixed SQL expression of this script's own (now(), a date), never data."""


def lit(value) -> str:
    """A SQL literal for this script's own made-up values; anything unexpected is refused."""
    if value is None:
        return "null"
    if isinstance(value, Raw):
        return str(value)
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, str) and re.fullmatch(r"[\w .,:%'()+&/-]*", value) and "\\" not in value:
        return "'" + value.replace("'", "''") + "'"
    raise ValueError("not a value this seed writes")


NOW = Raw("now()")


def execute(statement: str, *values) -> str:
    return f"execute {statement}({', '.join(lit(v) for v in values)});"


def actor(kind: str, vendor: dict | None = None) -> str:
    """The context a service's `withActor` sets (docs/RLS_POLICIES.md), transaction-local."""
    vendor_id, role, status = (vendor["id"], "owner", "approved") if vendor else ("", "", "")
    return (f"select set_config('app.actor_kind', {lit(kind)}, true),"
            f" set_config('app.vendor_id', {lit(vendor_id)}, true),"
            f" set_config('app.vendor_role', {lit(role)}, true),"
            f" set_config('app.vendor_status', {lit(status)}, true),"
            " set_config('app.user_id', '', true), set_config('app.staff_role', '', true);")


def runtime_role(role: str) -> list[str]:
    """Switch to the service's runtime role for this transaction, and stop unless that is what
    runs: that role, no superuser, no BYPASSRLS."""
    assert re.fullmatch(r"svc_[a-z]+_app", role)
    return [
        "begin;",
        f"set local role {role};",
        "do $$ begin if current_user <> " + lit(role) + " or exists (select 1 from pg_roles"
        " where rolname = current_user and (rolsuper or rolbypassrls)) then"
        " raise exception 'seed: not the runtime role'; end if; end $$;",
    ]


def prepare(service: str, names: list[str]) -> list[str]:
    return [f"prepare {n.removesuffix('_SQL').lower()} as {service_sql(service, n)};" for n in names]


def once(exists_sql: str, body: list[str]) -> list[str]:
    """`body` only when `exists_sql` finds nothing (psql's \\gset and \\if)."""
    return [f"select exists ({exists_sql}) as seed_have \\gset", "\\if :seed_have", "\\else",
            *body, "\\endif"]


def vendors_sql() -> str:
    out = runtime_role("svc_vendor_app")
    out += prepare("vendor-service", [n for s, n in STATEMENTS if s == "vendor-service"])
    for v in VENDORS:
        body = [
            execute("vendor_insert", v["id"], v["kind"], v["legal"], v["name"], None, None,
                    "approved", NOW),
            execute("vendor_save", v["id"], v["name"], "approved", None, None, v["phone"]),
            execute("category_insert", v["id"], v["category"]),
            execute("location_insert", v["location"], v["id"], v["line1"], None, "Toronto", "ON",
                    v["postal"], TIMEZONE, v["lng"], v["lat"], NOW),
            execute("location_save", v["location"], v["pickup"], v["delivery"], False,
                    v["radius_m"], 120, False, None, v["area"], v["id"]),
            # Hours are the approved vendor's own to write (owner or manager).
            actor("vendor", v),
            *[execute("hours_insert", v["location"], day, "00:00", "23:59:59") for day in range(7)],
        ]
        if v is PLUMBER:
            for d in DOCUMENTS:
                key = f"vendors/{v['id']}/documents/{d['id']}"
                body += [
                    # Uploaded by the vendor as pending, approved by the review (system here).
                    actor("vendor", v),
                    execute("document_insert", d["id"], v["id"], d["kind"], key, "application/pdf",
                            1, Raw("current_date + 730"), "pending", NOW),
                    actor("system"),
                    execute("document_save", d["id"], "approved", None, None, None, None, v["id"]),
                ]
        # Looked for as system: with no actor set, row level security shows nothing.
        out.append(actor("system"))
        out += once(f"select 1 from vendors.vendors where id = {lit(v['id'])}", body)
    # The plumber's slots (only the system writes slots; vendor-service has no statement that
    # creates one): 2 hours each, 08:00 to 20:00 Toronto time, today and the next 13 days, from now.
    out += [
        actor("system"),
        "insert into vendors.calendar_slots (id, vendor_id, starts_at, ends_at)"
        f" select overlay(overlay(md5({lit(PLUMBER['id'])} || s.at::text) placing '7' from 13)"
        " placing '8' from 17)::uuid,"
        f" {lit(PLUMBER['id'])}, s.at, s.at + interval '2 hours'"
        " from generate_series(0, 13) as d(n), generate_series(8, 18, 2) as h(n),"
        f" lateral (select ((now() at time zone {lit(TIMEZONE)})::date + d.n + make_interval(hours => h.n))"
        f" at time zone {lit(TIMEZONE)} as at) s"
        " where s.at > now() on conflict do nothing;",
        "deallocate all;",
        "commit;",
    ]
    return "\n".join(out) + "\n"


def catalogue_sql() -> str:
    out = runtime_role("svc_catalogue_app")
    out += prepare("catalogue-quotes-service",
                   [n for s, n in STATEMENTS if s == "catalogue-quotes-service"])
    # The vendor-status cache, as its vendor.* consumer writes it (system).
    out.append(actor("system"))
    for v in VENDORS:
        out += once(f"select 1 from catalogue.vendor_signals_cache where vendor_id = {lit(v['id'])}",
                    [execute("vendor_status_set", v["id"], v["kind"], "approved", NOW)])
    # Listings are the approved vendor's own to write, each with its embedding job.
    out.append(actor("vendor", GROCER))
    for p in PRODUCTS:
        out += once(f"select 1 from catalogue.products where id = {lit(p['id'])}", [
            execute("product_insert", p["id"], GROCER["id"], GROCER["location"], p["name"], None,
                    p["category"], None, p["size"], None, p["price"], None, None, None, p["tax"],
                    True, p["stock"], Raw("'{}'"), True, NOW, NOW),
            execute("job_insert", Raw("gen_random_uuid()"), "product", p["id"], GROCER["id"], NOW),
        ])
    out.append(actor("vendor", PLUMBER))
    for s in SERVICES:
        out += once(f"select 1 from catalogue.services_offered where id = {lit(s['id'])}", [
            execute("service_insert", s["id"], PLUMBER["id"], PLUMBER["category"], s["name"], None,
                    s["pricing"], s["price"], s["hourly"], None, s["callout"], s["emergency"],
                    None, True, NOW, NOW),
            execute("job_insert", Raw("gen_random_uuid()"), "service", s["id"], PLUMBER["id"], NOW),
        ])
    out += ["deallocate all;", "commit;"]
    return "\n".join(out) + "\n"


def counts_sql() -> str:
    """What is there now, as each role sees it (system), one line."""
    ids = ", ".join(lit(v["id"]) for v in VENDORS)
    return "\n".join([
        *runtime_role("svc_vendor_app"), actor("system"),
        f"select 'vendors ' || count(*) from vendors.vendors where id in ({ids}) and status = 'approved';",
        f"select 'free slots ' || count(*) from vendors.calendar_slots where vendor_id = {lit(PLUMBER['id'])}"
        " and status = 'free' and starts_at > now();",
        "commit;",
        *runtime_role("svc_catalogue_app"), actor("system"),
        f"select 'products ' || count(*) from catalogue.products where vendor_id = {lit(GROCER['id'])};",
        f"select 'services ' || count(*) from catalogue.services_offered where vendor_id = {lit(PLUMBER['id'])};",
        "commit;",
    ]) + "\n"


def psql(sql: str) -> str:
    """Runs SQL as the libpq user; the text on stdin, never on a command line."""
    done = subprocess.run(["psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"],
                          input=sql, text=True, capture_output=True)
    if done.returncode != 0:
        print(done.stderr.strip(), file=sys.stderr)
        raise SystemExit("The seed stopped; what it had not committed was rolled back")
    return done.stdout


def seed_database() -> list[str]:
    """Seeds the database the libpq variables name and returns the counts. Called by main() only
    after the staging check; scripts/check-staging-seed.py calls it on a throwaway database."""
    psql(vendors_sql())
    psql(catalogue_sql())
    return [line for line in psql(counts_sql()).splitlines()
            if re.fullmatch(r"(vendors|free slots|products|services) \d+", line)]


def uuid7() -> str:
    """A new id in the shape the services make (version 7)."""
    rand = int.from_bytes(os.urandom(10), "big")
    value = (int(time.time() * 1000) << 80 | 7 << 76 | (rand >> 68 & 0xFFF) << 64
             | 2 << 62 | rand & (1 << 62) - 1)
    return re.sub(r"(.{8})(.{4})(.{4})(.{4})(.{12})", r"\1-\2-\3-\4-\5", f"{value:032x}")


def owners_sql() -> str:
    return "\n".join([
        *runtime_role("svc_vendor_app"), actor("system"),
        f"select 'owners ' || count(*) from vendors.vendor_staff where vendor_id = {lit(GROCER['id'])}"
        " and role = 'owner';",
        "commit;",
    ]) + "\n"


def sign_in_sql(day: str) -> str:
    """Supabase Auth's own tables, so as the login: no service role may read them. A person who has
    finished signing up (a confirmed address, a working authenticator, neither banned nor deleted),
    with no store, and not Hey Dovo's own staff, whom a store's claim would lock out (D-080)."""
    return ("select u.id from auth.users u where u.email_confirmed_at is not null"
            f" and (u.created_at at time zone 'UTC')::date = date {lit(day)}"
            " and u.deleted_at is null and u.banned_until is null and not u.is_anonymous"
            " and not coalesce(u.raw_app_meta_data, '{}') ? 'vendor_ids'"
            " and exists (select 1 from auth.mfa_factors f where f.user_id = u.id"
            " and f.factor_type = 'totp' and f.status = 'verified')"
            " and not exists (select 1 from authsec.staff_roles r where r.auth_user_id = u.id)"
            " order by u.id limit 2;\n")


def link_owner_sql(sign_in: str) -> str:
    """What vendor-service writes for a new store's owner (src/system.ts `apply`), in one
    transaction: the row and the event as its runtime role, then the sign-in as the login."""
    staff, event, vendor = uuid7(), uuid7(), GROCER["id"]
    return "\n".join([
        # An error is its code alone: its detail would name the sign-in in a public log.
        "\\set VERBOSITY sqlstate",
        *runtime_role("svc_vendor_app"),
        *prepare("vendor-service", ["STAFF_INSERT_SQL"]),
        actor("system"),
        execute("staff_insert", staff, vendor, sign_in, "owner", Raw("'{}'"), NOW),
        "insert into vendors.outbox (id, type, envelope)"
        f" values ({lit(event)}, 'vendor.updated', jsonb_build_object("
        f"'id', {lit(event)}, 'type', 'vendor.updated', 'version', 1,"
        " 'occurredAt', to_char(now() at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),"
        f" 'correlationId', {lit(uuid7())}, 'idempotencyKey', {lit(f'seed-owner:{event}')},"
        " 'actor', jsonb_build_object('kind', 'system'),"
        f" 'data', jsonb_build_object('vendorId', {lit(vendor)}, 'kind', {lit(GROCER['kind'])},"
        " 'status', 'approved', 'changedFields', jsonb_build_array('staff'),"
        f" 'staff', jsonb_build_array(jsonb_build_object('staffId', {lit(staff)},"
        f" 'authUserId', {lit(sign_in)}, 'role', 'owner', 'active', true, 'phoneVerified', false)))));",
        "deallocate all;",
        "reset role;",
        "do $$ begin update auth.users set raw_app_meta_data = coalesce(raw_app_meta_data, '{}')"
        f" || jsonb_build_object('vendor_ids', jsonb_build_array({lit(vendor)}), 'vendor_role', 'owner')"
        f" where id = {lit(sign_in)} and not coalesce(raw_app_meta_data, '{{}}') ? 'vendor_ids';"
        " if not found then raise exception 'seed: the sign-in changed meanwhile'; end if; end $$;",
        "commit;",
    ]) + "\n"


def link_owner(day: str) -> str:
    """Links the sign-in made on `day` to the sample grocer. Called by main() only after the
    staging check; scripts/check-staging-seed.py calls it on a throwaway database."""
    # The one line that counts: setting the actor prints lines of its own.
    owners = re.findall(r"(?m)^owners (\d+)$", psql(owners_sql()))
    if owners == ["1"]:
        return "owner already there"
    if owners != ["0"]:
        raise SystemExit("Stopped: the store's owner could not be read; nothing was changed")
    found = psql(sign_in_sql(day)).split()
    if len(found) != 1 or not re.fullmatch(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", found[0]):
        raise SystemExit(f"Stopped: {'more than one' if len(found) > 1 else 'no'} sign-in fits;"
                         " nothing was changed")
    psql(link_owner_sql(found[0]))
    return "owner linked"


def require_staging(env) -> None:
    """Stops unless the libpq variables name the staging project over verified TLS, with the
    password from the environment. Nothing is connected to before this passes."""
    for name in ("PGSERVICE", "PGSERVICEFILE", "PGHOSTADDR", "PGOPTIONS", "PGPASSFILE"):
        if env.get(name):
            raise SystemExit(f"Unset {name}: the database is named by PGHOST and PGUSER only")
    host, user = env.get("PGHOST", ""), env.get("PGUSER", "")
    pooler = (re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)*\.pooler\.supabase\.com", host)
              and user == f"postgres.{STAGING_REF}")
    direct = host == f"db.{STAGING_REF}.supabase.co" and user == "postgres"
    if not (pooler or direct):
        raise SystemExit(f"Refused: this seed runs only on the staging project ({STAGING_REF})")
    if env.get("PGDATABASE", "postgres") != "postgres":
        raise SystemExit("Refused: PGDATABASE must be postgres")
    if env.get("PGSSLMODE") != "verify-full" or not env.get("PGSSLROOTCERT"):
        raise SystemExit("Set PGSSLMODE=verify-full and PGSSLROOTCERT (infra/db/supabase-root-2021-ca.crt)")
    if not env.get("PGPASSWORD"):
        raise SystemExit("Set PGPASSWORD")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="The staging seed (D-139)")
    parser.add_argument("part", choices=["db", "owner"])
    parser.add_argument("--signed-up", type=datetime.date.fromisoformat, metavar="YYYY-MM-DD",
                        help="owner: the day (UTC) the owner's sign-in was made")
    args = parser.parse_args(argv)
    if (args.part == "owner") != (args.signed_up is not None):
        parser.error("--signed-up goes with owner, and owner needs it")
    require_staging(os.environ)
    if args.part == "owner":
        print(link_owner(args.signed_up.isoformat()))
        return 0
    for line in seed_database():
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
