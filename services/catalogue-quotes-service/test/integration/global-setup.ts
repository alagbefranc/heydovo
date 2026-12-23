import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { TestProject } from "vitest/node";

import { uuidv7 as randomUUID } from "../../src/lib/ids";

/**
 * The real stack for test/integration (no fakes, the owner's instruction of 2026-12-04):
 * - a throwaway Supabase Postgres in Docker (the image scripts/db-test.sh pins, as staging), with
 *   every migration applied by scripts/db-migrate.sh and passwords set on the two runtime roles,
 *   so both Workers connect as `svc_catalogue_app` and `svc_vendor_app` under RLS;
 * - vendor-service's real Worker, bundled by Wrangler from services/vendor-service, run beside
 *   this one; the service binding in wrangler.jsonc (VENDOR_SERVICE → CatalogueApi) reaches it;
 * - user-service's real Worker, bundled the same way, connected as `svc_user_app`: it reads its own
 *   inbox queue, where this service answers `user.closed` (D-212).
 * Vendor-service's own rows are seeded as the image's superuser (no vendor-service method
 * creates an approved vendor with hours and a point without staff review and Supabase), and the
 * catalogue's `vendor_signals_cache` row as the vendor.* event would.
 * `inspectDb` is a superuser, for the tests alone: to look at rows no method shows.
 * Without Docker nothing starts and the tests are skipped with the reason.
 */

declare module "vitest" {
  interface ProvidedContext {
    integration: Integration;
  }
}

export type Integration =
  | { skip: string }
  | {
      skip?: undefined;
      catalogueDb: string;
      vendorDb: string;
      vendorScript: string;
      userDb: string;
      userScript: string;
      inspectDb: string;
      ids: Seeded;
    };

export interface Seeded {
  storeVendorId: string;
  storeLocationId: string;
  pausedVendorId: string;
  pausedLocationId: string;
  /** Approved and open, but in Calgary: listCandidates leaves it out. */
  farVendorId: string;
  farLocationId: string;
  /** Approved in vendor-service; the test pauses it in catalogue's cache with a vendor.* event. */
  cachedPausedVendorId: string;
  cachedPausedLocationId: string;
  /** Approved in vendor-service; the catalogue has not heard yet (no cache row): the test tells it. */
  newVendorId: string;
  newLocationId: string;
  tradeVendorId: string;
  slotStartsAt: string;
}

const IMAGE =
  "supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92";
const here = dirname(fileURLToPath(import.meta.url));
const service = resolve(here, "../..");
const root = resolve(service, "../..");

const hex = (bytes: number) => randomBytes(bytes).toString("hex");

/** Every child process is bounded: a stalled pull or bundle fails the run instead of hanging it. */
const LIMIT_MS = 600_000;

function docker(args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", env, timeout: LIMIT_MS });
}

export default function setup(project: TestProject): () => void {
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    // In CI a missing Docker is a broken runner, never a green run with nothing tested.
    if (process.env["CI"] !== undefined) throw new Error("Docker is not available in CI");
    project.provide("integration", { skip: "Docker is not available on this machine" });
    return () => undefined;
  }
  const container = `heydovo-catalogue-it-${hex(4)}`;
  const work = mkdtempSync(join(tmpdir(), "catalogue-it-"));
  const cleanup = () => {
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    rmSync(work, { recursive: true, force: true });
  };
  try {
    const password = hex(16);
    // The password through the environment, not the command line (as scripts/db-test.sh).
    docker(
      [
        "run",
        "-d",
        "--rm",
        "--name",
        container,
        "-e",
        "POSTGRES_PASSWORD",
        "-p",
        "127.0.0.1::5432",
        IMAGE,
      ],
      { ...process.env, POSTGRES_PASSWORD: password },
    );
    const port = docker(["port", container, "5432/tcp"]).trim().split("\n")[0]?.split(":").pop();
    if (port === undefined || port === "") throw new Error("no port for the test database");

    // psql runs inside the container (this machine may have none); scripts/db-migrate.sh calls it.
    const bin = join(work, "bin");
    execFileSync("mkdir", ["-p", bin]);
    writeFileSync(
      join(bin, "psql"),
      `#!/bin/sh\nexec docker exec -i -e PGPASSWORD -e PGUSER -e PGDATABASE -e PGSSLMODE ` +
        `-e PGHOST=127.0.0.1 -e PGPORT=5432 ${container} psql "$@"\n`,
    );
    chmodSync(join(bin, "psql"), 0o755);
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      PGHOST: "127.0.0.1",
      PGPORT: port,
      PGUSER: "postgres",
      PGDATABASE: "postgres",
      PGPASSWORD: password,
      PGSSLMODE: "disable",
    };
    // The seed writes other services' tables: as the image's superuser (RLS does not apply).
    const psql = (sql: string) =>
      execFileSync("psql", ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"], {
        env: { ...env, PGUSER: "supabase_admin" },
        input: sql,
        encoding: "utf8",
        stdio: "pipe",
        timeout: LIMIT_MS,
      });

    // The image restarts Postgres once after its first-run setup: wait until it stays up.
    let ready = 0;
    for (let i = 0; i < 90 && ready < 3; i++) {
      const ok = spawnSync("psql", ["-X", "-q", "-c", "select 1"], { env, stdio: "ignore" });
      ready = ok.status === 0 ? ready + 1 : 0;
      if (ready < 3) execFileSync("sleep", ["2"]);
    }
    if (ready < 3) throw new Error("the test database did not start");

    execFileSync("sh", [join(root, "scripts/db-migrate.sh"), join(root, "infra/db/migrations")], {
      env,
      stdio: "pipe",
      timeout: LIMIT_MS,
    });

    const catPassword = hex(16);
    const venPassword = hex(16);
    const userPassword = hex(16);
    const inspectPassword = hex(16);
    const ids: Seeded = {
      storeVendorId: randomUUID(),
      storeLocationId: randomUUID(),
      pausedVendorId: randomUUID(),
      pausedLocationId: randomUUID(),
      farVendorId: randomUUID(),
      farLocationId: randomUUID(),
      cachedPausedVendorId: randomUUID(),
      cachedPausedLocationId: randomUUID(),
      newVendorId: randomUUID(),
      newLocationId: randomUUID(),
      tradeVendorId: randomUUID(),
      slotStartsAt: new Date(
        Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 3_600_000,
      ).toISOString(),
    };
    const tradeLocationId = randomUUID();
    const slotEndsAt = new Date(Date.parse(ids.slotStartsAt) + 3_600_000).toISOString();
    // Downtown Winnipeg (the customer, test/helpers.ts HOME) is about 1 km from the stores.
    psql(`
      alter role svc_catalogue_app password '${catPassword}';
      alter role svc_vendor_app password '${venPassword}';
      alter role svc_user_app password '${userPassword}';
      create role it_inspect login superuser password '${inspectPassword}';
      insert into vendors.vendors (id, kind, legal_name, display_name, status, rating_avg,
        rating_count) values
        ('${ids.storeVendorId}', 'product', 'Real Store Inc.', 'Real Store', 'approved', 4.50, 12),
        ('${ids.pausedVendorId}', 'product', 'Paused Store Inc.', 'Paused Store', 'paused', null, 0),
        ('${ids.farVendorId}', 'product', 'Far Store Inc.', 'Far Store', 'approved', null, 0),
        ('${ids.cachedPausedVendorId}', 'product', 'Cached Store Inc.', 'Cached Store', 'approved', null, 0),
        ('${ids.newVendorId}', 'product', 'New Store Inc.', 'New Store', 'approved', null, 0),
        ('${ids.tradeVendorId}', 'service', 'Real Plumbing Inc.', 'Real Plumbing', 'approved', null, 0);
      insert into vendors.vendor_categories (vendor_id, category) values
        ('${ids.storeVendorId}', 'groceries'), ('${ids.pausedVendorId}', 'groceries'),
        ('${ids.farVendorId}', 'groceries'), ('${ids.cachedPausedVendorId}', 'groceries'),
        ('${ids.newVendorId}', 'groceries'),
        ('${ids.tradeVendorId}', 'plumbing');
      insert into vendors.vendor_locations (id, vendor_id, line1, city, province, postal_code, geom,
        timezone, pickup_enabled, delivery_enabled, delivery_radius_m, service_area) values
        ('${ids.storeLocationId}', '${ids.storeVendorId}', '1 Main St', 'Winnipeg', 'MB', 'R3C 1A1',
          'SRID=4326;POINT(-97.1384 49.9041)', 'America/Winnipeg', true, true, 8000, null),
        ('${ids.pausedLocationId}', '${ids.pausedVendorId}', '2 Main St', 'Winnipeg', 'MB', 'R3C 1A2',
          'SRID=4326;POINT(-97.1384 49.9001)', 'America/Winnipeg', true, true, 8000, null),
        ('${ids.farLocationId}', '${ids.farVendorId}', '4 Main St', 'Calgary', 'AB', 'T2P 1A1',
          'SRID=4326;POINT(-114.0719 51.0447)', 'America/Edmonton', true, true, 8000, null),
        ('${ids.cachedPausedLocationId}', '${ids.cachedPausedVendorId}', '5 Main St', 'Winnipeg', 'MB',
          'R3C 1A5', 'SRID=4326;POINT(-97.1384 49.8981)', 'America/Winnipeg', true, true, 8000, null),
        ('${ids.newLocationId}', '${ids.newVendorId}', '6 Main St', 'Winnipeg', 'MB', 'R3C 1A6',
          'SRID=4326;POINT(-97.1384 49.8991)', 'America/Winnipeg', true, true, 8000, null),
        ('${tradeLocationId}', '${ids.tradeVendorId}', '3 Main St', 'Winnipeg', 'MB', 'R3C 1A3',
          'SRID=4326;POINT(-97.1484 49.8951)', 'America/Winnipeg', false, false, 0,
          'SRID=4326;MULTIPOLYGON(((-97.3 49.8,-97.0 49.8,-97.0 50.0,-97.3 50.0,-97.3 49.8)))');
      insert into vendors.vendor_hours (location_id, weekday, opens, closes)
        select l, d, '00:00', '23:59:59' from unnest(array['${ids.storeLocationId}'::uuid,
          '${ids.pausedLocationId}'::uuid, '${ids.farLocationId}'::uuid, '${ids.cachedPausedLocationId}'::uuid,
          '${ids.newLocationId}'::uuid,
          '${tradeLocationId}'::uuid]) l, generate_series(0, 6) d;
      insert into vendors.vendor_documents (id, vendor_id, kind, r2_key, content_type, size_bytes,
        expires_at, status, reviewed_by, reviewed_at) values
${["insurance_liability", "licence_plumbing"]
  .map((kind) => {
    const id = randomUUID();
    return `        ('${id}', '${ids.tradeVendorId}', '${kind}', 'vendors/${ids.tradeVendorId}/documents/${id}',
          'application/pdf', 1000, (now() + interval '1 year')::date, 'approved', '${randomUUID()}', now())`;
  })
  .join(",\n")};
      insert into vendors.calendar_slots (id, vendor_id, starts_at, ends_at) values
        ('${randomUUID()}', '${ids.tradeVendorId}', '${ids.slotStartsAt}', '${slotEndsAt}');
      insert into catalogue.vendor_signals_cache (vendor_id, kind, status, status_at) values
        ('${ids.storeVendorId}', 'product', 'approved', now() - interval '1 day'),
        ('${ids.pausedVendorId}', 'product', 'approved', now() - interval '1 day'),
        ('${ids.farVendorId}', 'product', 'approved', now() - interval '1 day'),
        ('${ids.cachedPausedVendorId}', 'product', 'approved', now() - interval '1 day'),
        ('${ids.tradeVendorId}', 'service', 'approved', now() - interval '1 day');
    `);

    // The other services' real Workers, bundled as Wrangler deploys them: the named exception of
    // D-126 item 2 (infra/CLAUDE.md). `--dry-run` uploads nothing, and the child gets no Cloudflare
    // credentials: no CLOUDFLARE_, CF_ or WRANGLER_ variable, a home with no `wrangler login`, and
    // a working folder with no `.env` for Wrangler to load (the config is named by its path).
    const childEnv = { ...process.env, CI: "1", HOME: work, XDG_CONFIG_HOME: work };
    for (const name of Object.keys(childEnv)) {
      if (/^(?:CLOUDFLARE_|CF_|WRANGLER_)/.test(name)) Reflect.deleteProperty(childEnv, name);
    }
    Reflect.set(childEnv, "WRANGLER_SEND_METRICS", "false");
    const bundle = (name: string): string => {
      const out = join(work, name);
      execFileSync(
        join(service, "node_modules/.bin/wrangler"),
        [
          "deploy",
          "--dry-run",
          "--outdir",
          out,
          "--config",
          join(root, `services/${name}/wrangler.jsonc`),
        ],
        { cwd: work, stdio: "pipe", env: childEnv, timeout: LIMIT_MS },
      );
      return join(out, "index.js");
    };

    project.provide("integration", {
      catalogueDb: `postgres://svc_catalogue_app:${catPassword}@127.0.0.1:${port}/postgres`,
      vendorDb: `postgres://svc_vendor_app:${venPassword}@127.0.0.1:${port}/postgres`,
      vendorScript: bundle("vendor-service"),
      userDb: `postgres://svc_user_app:${userPassword}@127.0.0.1:${port}/postgres`,
      userScript: bundle("user-service"),
      inspectDb: `postgres://it_inspect:${inspectPassword}@127.0.0.1:${port}/postgres`,
      ids,
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
