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
  kv   delivery-service's settings (`settings:v1` in staging's CONFIG_KV) from
       infra/terraform/modules/platform/settings-defaults.json (the contract's defaults, kept equal
       by a packages/contracts test), only when the key is absent: admin-service owns it after.

Refuses anything but the staging project (ref below) over verified TLS, before connecting.
Credentials only from the environment: PGHOST (the session pooler), PGUSER
(postgres.<staging ref>), PGPASSWORD, PGSSLMODE=verify-full, PGSSLROOTCERT; `kv` runs Wrangler,
which reads CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID or its own login. Prints counts only.

  python3 scripts/staging-seed.py db     (.github/workflows/staging-seed.yml runs it)
  python3 scripts/staging-seed.py kv
"""
import argparse
import json
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# heydovo-staging; not secret (it is part of every URL of the project).
STAGING_REF = "ednytqndxmqbiuuukxbr"
SETTINGS_FILE = os.path.join(ROOT, "infra", "terraform", "modules", "platform", "settings-defaults.json")
SETTINGS_KEY = "settings:v1"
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


def ensure_settings() -> None:
    """delivery-service's settings in staging's CONFIG_KV, only when absent."""
    cwd = os.path.join(ROOT, "services", "delivery-service")
    flags = ["--binding", "CONFIG_KV", "--env", "staging", "--remote"]
    listed = subprocess.run(["npx", "--no-install", "wrangler", "kv", "key", "list", "--prefix", SETTINGS_KEY, *flags],
                            cwd=cwd, text=True, capture_output=True)
    if listed.returncode != 0:
        print(listed.stderr.strip(), file=sys.stderr)
        raise SystemExit("Could not list staging's CONFIG_KV; nothing written")
    out = listed.stdout
    try:
        keys, _ = json.JSONDecoder().raw_decode(out[out.index("["):])
    except ValueError:
        raise SystemExit("Wrangler's key list was not JSON; nothing written") from None
    if any(isinstance(k, dict) and k.get("name") == SETTINGS_KEY for k in keys):
        print(f"{SETTINGS_KEY}: already set, kept")
        return
    put = subprocess.run(["npx", "--no-install", "wrangler", "kv", "key", "put", SETTINGS_KEY, "--path", SETTINGS_FILE,
                          *flags], cwd=cwd, text=True, capture_output=True)
    if put.returncode != 0:
        print(put.stderr.strip(), file=sys.stderr)
        raise SystemExit(f"{SETTINGS_KEY} was not written")
    print(f"{SETTINGS_KEY}: written from settings-defaults.json")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="The staging seed (D-139)")
    parser.add_argument("part", choices=["db", "kv"])
    args = parser.parse_args(argv)
    if args.part == "kv":
        ensure_settings()
        return 0
    require_staging(os.environ)
    for line in seed_database():
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
