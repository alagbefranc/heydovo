import { execFileSync, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { TestProject } from "vitest/node";

import { uuidv7 as randomUUID } from "../../src/lib/ids";

/**
 * The real stack for test/integration (no fakes, D-126):
 * - a throwaway Supabase Postgres in Docker (the image scripts/db-test.sh pins, as staging), with
 *   every migration applied by scripts/db-migrate.sh; this Worker connects as `svc_vendor_app`
 *   under RLS;
 * - Supabase Auth itself (GoTrue, the server Supabase runs, pinned by digest) on that database,
 *   for `getPayoutContact`'s email read. Supabase's API gateway sits in front of it in production
 *   (the `/auth/v1` prefix and the `sb_secret_` key); vitest.integration.config.ts does the same
 *   two things, and only those, in the Worker's outbound fetch.
 * Rows that no method of this service creates without staff review and Supabase (approved vendors
 * with points, verified staff phones, slots) are seeded as the image's superuser; the sign-ins
 * through GoTrue's admin API. `inspectDb` is a superuser, for the tests alone: to look at rows no
 * method shows and to hold a lock while two calls meet. Without Docker nothing starts and the tests
 * are skipped with the reason (in CI a missing Docker fails the run).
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
      vendorDb: string;
      inspectDb: string;
      /** GoTrue's local address, and the service-role token Supabase's gateway would add. */
      authOrigin: string;
      authToken: string;
      /** The `sb_secret_` key this Worker is configured with (a made-up one). */
      secretKey: string;
      ids: Seeded;
    };

export interface Seeded {
  /** Approved store: owner (verified email, verified staff phone), a manager (verified phone), one location. */
  storeVendorId: string;
  storeLocationId: string;
  storeOwnerStaffId: string;
  storeManagerStaffId: string;
  storeOwnerPhone: string;
  storeManagerPhone: string;
  /** A trade with one free slot. */
  tradeVendorId: string;
  tradeLocationId: string;
  slotStartsAt: string;
  slotEndsAt: string;
  /** More free one-hour slots of the trade, a day apart, for the booking events (D-166 item 14). */
  bookingSlotStarts: string[];
  /** Paused by Hey Dovo staff: its in-flight orders still need the pickup address. */
  pausedLocationId: string;
  /** Applied, not reviewed: no pickup address. */
  appliedLocationId: string;
  /** Owner's email not confirmed. */
  unverifiedVendorId: string;
  rejectedVendorId: string;
  closedVendorId: string;
  /** Under review with a display name that reads as a link, owner phone verified. */
  linkNameVendorId: string;
  ownerEmail: string;
  /** Get started step 2 (D-191): an applied kitchen and a trade under review, no point on either location. */
  setupStoreVendorId: string;
  setupStoreLocationId: string;
  setupStoreOwnerStaffId: string;
  setupTradeVendorId: string;
  setupTradeLocationId: string;
  setupTradeManagerStaffId: string;
  /** The applied kitchen's owner's sign-in (an applicant, D-023; document uploads, D-194). */
  setupOwnerAuthUserId: string;
  pausedVendorId: string;
}

const PG_IMAGE =
  "supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92";
// Supabase Auth v2.198.0 (2026-11-16, more than 7 days old when pinned).
const AUTH_IMAGE =
  "supabase/gotrue:v2.198.0@sha256:ba8c0c82c574756c835c696df2a2c698020cc408a42034013d3712e34de7964d";
const here = dirname(fileURLToPath(import.meta.url));
const service = resolve(here, "../..");
const root = resolve(service, "../..");

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const LIMIT_MS = 600_000;

function docker(args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", env, timeout: LIMIT_MS });
}

/** A service-role JWT for GoTrue's admin API (what Supabase's gateway sends for `sb_secret_`). */
function serviceToken(secret: string): string {
  const part = (o: object) =>
    btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const head = part({ alg: "HS256", typ: "JWT" });
  const body = part({
    role: "service_role",
    iss: "supabase",
    exp: Math.floor(Date.now() / 1000) + 7200,
  });
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

async function waitFor(url: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("Supabase Auth did not start");
}

export default async function setup(project: TestProject): Promise<() => void> {
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    if (process.env["CI"] !== undefined) throw new Error("Docker is not available in CI");
    project.provide("integration", { skip: "Docker is not available on this machine" });
    return () => undefined;
  }
  const container = `heydovo-vendor-it-${hex(4)}`;
  const auth = `${container}-auth`;
  const work = mkdtempSync(join(tmpdir(), "vendor-it-"));
  const cleanup = () => {
    spawnSync("docker", ["rm", "-f", auth, container], { stdio: "ignore" });
    rmSync(work, { recursive: true, force: true });
  };
  try {
    const password = hex(16);
    // GoTrue shares the database container's network, so its port is published here.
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
        "-p",
        "127.0.0.1::9999",
        PG_IMAGE,
      ],
      { ...process.env, POSTGRES_PASSWORD: password },
    );
    const portOf = (p: string) => {
      const port = docker(["port", container, `${p}/tcp`])
        .trim()
        .split("\n")[0]
        ?.split(":")
        .pop();
      if (port === undefined || port === "") throw new Error(`no port for ${p}`);
      return port;
    };
    const port = portOf("5432");
    const authPort = portOf("9999");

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
    const psql = (sql: string) =>
      execFileSync("psql", ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"], {
        env: { ...env, PGUSER: "supabase_admin" },
        input: sql,
        encoding: "utf8",
        stdio: "pipe",
        timeout: LIMIT_MS,
      });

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

    const venPassword = hex(16);
    const inspectPassword = hex(16);
    const authDbPassword = hex(16);
    const jwtSecret = hex(32);
    psql(`
      alter role svc_vendor_app password '${venPassword}';
      create role it_inspect login superuser password '${inspectPassword}';
      alter role supabase_auth_admin password '${authDbPassword}';
    `);

    // Supabase Auth on the same database (its own `auth` schema, its own role).
    docker(
      [
        "run",
        "-d",
        "--rm",
        "--name",
        auth,
        "--network",
        `container:${container}`,
        "-e",
        "GOTRUE_DB_DRIVER=postgres",
        // The two secrets by name, from the environment (never on the command line).
        "-e",
        "GOTRUE_DB_DATABASE_URL",
        "-e",
        "GOTRUE_JWT_SECRET",
        "-e",
        "GOTRUE_JWT_EXP=3600",
        "-e",
        "GOTRUE_JWT_AUD=authenticated",
        "-e",
        "GOTRUE_JWT_ADMIN_ROLES=service_role",
        "-e",
        "GOTRUE_API_HOST=0.0.0.0",
        "-e",
        "PORT=9999",
        "-e",
        "API_EXTERNAL_URL=http://localhost:9999",
        "-e",
        "GOTRUE_SITE_URL=http://localhost",
        "-e",
        "GOTRUE_DISABLE_SIGNUP=true",
        AUTH_IMAGE,
      ],
      {
        ...process.env,
        GOTRUE_DB_DATABASE_URL: `postgres://supabase_auth_admin:${authDbPassword}@127.0.0.1:5432/postgres?sslmode=disable`,
        GOTRUE_JWT_SECRET: jwtSecret,
      },
    );
    const authOrigin = `http://127.0.0.1:${authPort}`;
    await waitFor(`${authOrigin}/health`);
    const authToken = serviceToken(jwtSecret);
    const createUser = async (email: string, confirmed: boolean): Promise<string> => {
      const response = await fetch(`${authOrigin}/admin/users`, {
        method: "POST",
        headers: { authorization: `Bearer ${authToken}`, "content-type": "application/json" },
        body: JSON.stringify({ email, email_confirm: confirmed }),
      });
      if (!response.ok)
        throw new Error(`creating a test sign-in answered ${String(response.status)}`);
      return (await response.json<{ id: string }>()).id;
    };
    // Made-up addresses on the reserved example domain.
    const ownerEmail = `owner-${hex(4)}@example.com`;
    const owner = await createUser(ownerEmail, true);
    const unverifiedOwner = await createUser(`pending-${hex(4)}@example.com`, false);
    const other = () => createUser(`other-${hex(4)}@example.com`, true);
    const [manager, tradeOwner, rejectedOwner, closedOwner, linkOwner, setupOwner, setupManager] =
      await Promise.all([other(), other(), other(), other(), other(), other(), other()]);

    const slotStartsAt = new Date(
      Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 3_600_000,
    ).toISOString();
    const ids: Seeded = {
      storeVendorId: randomUUID(),
      storeLocationId: randomUUID(),
      storeOwnerStaffId: randomUUID(),
      storeManagerStaffId: randomUUID(),
      storeOwnerPhone: "+12045550101",
      storeManagerPhone: "+12045550103",
      tradeVendorId: randomUUID(),
      tradeLocationId: randomUUID(),
      slotStartsAt,
      slotEndsAt: new Date(Date.parse(slotStartsAt) + 3_600_000).toISOString(),
      bookingSlotStarts: [1, 2, 3].map((day) =>
        new Date(Date.parse(slotStartsAt) + day * 86_400_000).toISOString(),
      ),
      pausedLocationId: randomUUID(),
      appliedLocationId: randomUUID(),
      unverifiedVendorId: randomUUID(),
      rejectedVendorId: randomUUID(),
      closedVendorId: randomUUID(),
      linkNameVendorId: randomUUID(),
      ownerEmail,
      setupStoreVendorId: randomUUID(),
      setupStoreLocationId: randomUUID(),
      setupStoreOwnerStaffId: randomUUID(),
      setupTradeVendorId: randomUUID(),
      setupTradeLocationId: randomUUID(),
      setupTradeManagerStaffId: randomUUID(),
      setupOwnerAuthUserId: setupOwner,
      pausedVendorId: randomUUID(),
    };
    const pausedVendorId = ids.pausedVendorId;
    const appliedVendorId = randomUUID();
    psql(`
      insert into vendors.vendors (id, kind, legal_name, display_name, status, status_reason, closed_at) values
        ('${ids.storeVendorId}', 'product', 'Real Store Inc.', 'Real Store', 'approved', null, null),
        ('${ids.tradeVendorId}', 'service', 'Real Plumbing Inc.', 'Real Plumbing', 'approved', null, null),
        ('${pausedVendorId}', 'product', 'Paused Store Inc.', 'Paused Store', 'paused', 'review', null),
        ('${appliedVendorId}', 'product', 'New Store Inc.', 'New Store', 'applied', null, null),
        ('${ids.unverifiedVendorId}', 'product', 'Pending Inc.', 'Pending', 'approved', null, null),
        ('${ids.rejectedVendorId}', 'product', 'No Inc.', 'No', 'rejected', 'documents', null),
        ('${ids.closedVendorId}', 'product', 'Gone Inc.', 'Gone', 'closed', 'left', now()),
        ('${ids.linkNameVendorId}', 'product', 'Link Inc.', 'shop.example.com', 'under_review', null, null),
        ('${ids.setupStoreVendorId}', 'product', 'Pho Corner Inc.', 'Pho Corner', 'applied', null, null),
        ('${ids.setupTradeVendorId}', 'service', 'Fix It Inc.', 'Fix It', 'under_review', null, null);
      insert into vendors.vendor_categories (vendor_id, category) values
        ('${ids.storeVendorId}', 'groceries'), ('${ids.tradeVendorId}', 'plumbing'),
        ('${ids.linkNameVendorId}', 'groceries');
      insert into vendors.vendor_locations (id, vendor_id, line1, line2, city, province, postal_code,
        geom, timezone, pickup_enabled, delivery_enabled, delivery_radius_m) values
        ('${ids.storeLocationId}', '${ids.storeVendorId}', '1 Main St', 'Unit 4', 'Winnipeg', 'MB',
          'R3C 1A1', 'SRID=4326;POINT(-97.1384 49.9041)', 'America/Winnipeg', true, true, 8000),
        ('${ids.tradeLocationId}', '${ids.tradeVendorId}', '3 Main St', null, 'Winnipeg', 'MB',
          'R3C 1A3', 'SRID=4326;POINT(-97.1484 49.8951)', 'America/Winnipeg', false, false, 0),
        ('${ids.pausedLocationId}', '${pausedVendorId}', '2 Main St', null, 'Winnipeg', 'MB',
          'R3C 1A2', 'SRID=4326;POINT(-97.1384 49.9001)', 'America/Winnipeg', true, true, 8000),
        ('${ids.appliedLocationId}', '${appliedVendorId}', '5 Main St', null, 'Winnipeg', 'MB',
          'R3C 1A5', null, 'America/Winnipeg', false, false, 0),
        ('${ids.setupStoreLocationId}', '${ids.setupStoreVendorId}', '6 Main St', null, 'Winnipeg', 'MB',
          'R3C 1A6', null, 'America/Winnipeg', false, false, 0),
        ('${ids.setupTradeLocationId}', '${ids.setupTradeVendorId}', '7 Main St', null, 'Winnipeg', 'MB',
          'R3C 1A7', null, 'America/Winnipeg', false, false, 0);
      -- The closed store has two, in two timezones: the older one, whose id sorts last, is its first.
      insert into vendors.vendor_locations (id, vendor_id, line1, line2, city, province, postal_code,
        geom, timezone, pickup_enabled, delivery_enabled, delivery_radius_m, created_at) values
        ('00000000-0000-7000-8000-0000000000c1', '${ids.closedVendorId}', '8 Main St', null, 'Winnipeg', 'MB',
          'R3C 1A8', null, 'America/Winnipeg', false, false, 0, now()),
        ('ffffffff-ffff-7fff-bfff-ffffffffffc2', '${ids.closedVendorId}', '9 Main St', null, 'Halifax', 'NS',
          'B3J 1A1', null, 'America/Halifax', false, false, 0, now() - interval '1 day');
      insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role, location_ids, phone_e164,
        phone_verified_at) values
        ('${ids.storeOwnerStaffId}', '${ids.storeVendorId}', '${owner}', 'owner', '{}', '${ids.storeOwnerPhone}', now()),
        ('${ids.storeManagerStaffId}', '${ids.storeVendorId}', '${manager}', 'manager',
          '{${ids.storeLocationId}}', '${ids.storeManagerPhone}', now()),
        ('${randomUUID()}', '${ids.tradeVendorId}', '${tradeOwner}', 'owner', '{}', null, null),
        ('${randomUUID()}', '${ids.unverifiedVendorId}', '${unverifiedOwner}', 'owner', '{}', null, null),
        ('${randomUUID()}', '${ids.rejectedVendorId}', '${rejectedOwner}', 'owner', '{}', null, null),
        ('${randomUUID()}', '${ids.closedVendorId}', '${closedOwner}', 'owner', '{}', null, null),
        ('${randomUUID()}', '${ids.linkNameVendorId}', '${linkOwner}', 'owner', '{}', '+12045550102', now()),
        ('${ids.setupStoreOwnerStaffId}', '${ids.setupStoreVendorId}', '${setupOwner}', 'owner', '{}', null, null),
        ('${ids.setupTradeManagerStaffId}', '${ids.setupTradeVendorId}', '${setupManager}', 'manager',
          '{${ids.setupTradeLocationId}}', null, null);
      insert into vendors.staff_phones (phone_e164, auth_user_id) values
        ('${ids.storeOwnerPhone}', '${owner}'), ('${ids.storeManagerPhone}', '${manager}'),
        ('+12045550102', '${linkOwner}');
      insert into vendors.calendar_slots (id, vendor_id, starts_at, ends_at) values
        ('${randomUUID()}', '${ids.tradeVendorId}', '${ids.slotStartsAt}', '${ids.slotEndsAt}'),
        ${ids.bookingSlotStarts
          .map(
            (start) =>
              `('${randomUUID()}', '${ids.tradeVendorId}', '${start}', '${new Date(Date.parse(start) + 3_600_000).toISOString()}')`,
          )
          .join(",\n        ")};
    `);

    project.provide("integration", {
      vendorDb: `postgres://svc_vendor_app:${venPassword}@127.0.0.1:${port}/postgres`,
      inspectDb: `postgres://it_inspect:${inspectPassword}@127.0.0.1:${port}/postgres`,
      authOrigin,
      authToken,
      secretKey: `sb_secret_${hex(16)}`,
      ids,
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
