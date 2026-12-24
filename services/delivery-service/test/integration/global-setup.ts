import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { TestProject } from "vitest/node";

import { couriersBusy } from "./uber-busy";

/**
 * The real stack for test/integration (no fakes, D-126):
 * - a throwaway Supabase Postgres in Docker (the image scripts/db-test.sh pins) with every
 *   migration applied by scripts/db-migrate.sh and a password on `svc_delivery_app`, so the Worker
 *   connects as its own role under RLS;
 * - delivery-service's real Worker, bundled by a Wrangler dry run into an output folder (D-126 item 2:
 *   no upload, no Cloudflare credentials) and run beside the test Worker;
 * - Uber Direct's test app, its credentials from this process's environment only and checked
 *   against the test app's ids before any request (`uberCredentials` below). No value is printed.
 * Without Docker or the credentials the tests are skipped with the reason; in CI they fail. One
 * exception (D-137): when Uber answers that all couriers are busy on the test route, the suite is
 * skipped with that reason, in CI too, and a warning says so.
 * test/integration/postgres.test.ts asks Uber nothing: it needs only the database, so it runs
 * wherever Docker does, whatever is said above about Uber.
 */

declare module "vitest" {
  interface ProvidedContext {
    integration: Integration;
    postgres: PostgresOnly;
  }
}

/** The database alone, as `svc_delivery_app`, or why there is none. */
export type PostgresOnly = { skip: string } | { skip?: undefined; url: string };

export interface UberCredentials {
  clientId: string;
  clientSecret: string;
  customerId: string;
  /** The test app's customer id (UBER_DIRECT_TEST_APP_FILE, or the CI variable). */
  testAppCustomerId: string;
}

export type Integration =
  | { skip: string }
  | {
      skip?: undefined;
      deliveryDb: string;
      deliveryScript: string;
      uber: UberCredentials;
      /** Made up for this run: seals the token (UBER_DIRECT_TOKEN_KEY) and signs webhooks. */
      tokenKey: string;
      webhookKey: string;
    };

const IMAGE =
  "supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92";
const here = dirname(fileURLToPath(import.meta.url));
const service = resolve(here, "../..");
const root = resolve(service, "../..");

const hex = (bytes: number) => randomBytes(bytes).toString("hex");

/** This process's environment without Uber's or Cloudflare's credentials: for every child. */
function childEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(?:CLOUDFLARE_|CF_|UBER_|TEST_UBER_)/.test(name)) Reflect.deleteProperty(env, name);
  }
  return env;
}

/** Every child process is bounded: a stalled pull or bundle fails the run instead of hanging it. */
const LIMIT_MS = 600_000;

function docker(args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", env, timeout: LIMIT_MS });
}

/**
 * The Uber test app's credentials, or why there are none. Checked before anything is sent to Uber,
 * without printing any value; a mismatch throws (never a skip):
 * - in CI (GitHub environment `test-providers`): the secrets TEST_UBER_DIRECT_CUSTOMER_ID,
 *   TEST_UBER_DIRECT_CLIENT_ID and TEST_UBER_DIRECT_CLIENT_SECRET, and the environment
 *   variables TEST_UBER_DIRECT_EXPECTED_CUSTOMER_ID and TEST_UBER_DIRECT_EXPECTED_CLIENT_ID, which
 *   the customer id and the client id must equal (the production app's are others, so swapped
 *   credentials stop here);
 * - locally: UBER_DIRECT_CUSTOMER_ID, UBER_DIRECT_CLIENT_ID and UBER_DIRECT_CLIENT_SECRET, and
 *   UBER_DIRECT_TEST_APP_FILE (the owner's test-app file, lines `NAME=value`), whose customer id
 *   and client id they must equal.
 */
export function uberCredentials(env: NodeJS.ProcessEnv): UberCredentials | string {
  const ci = env["CI"] !== undefined;
  const prefix = ci ? "TEST_UBER_DIRECT_" : "UBER_DIRECT_";
  // GitHub renders a missing secret or variable as "", so "" counts as not set.
  const read = (name: string): string | undefined => (env[name] === "" ? undefined : env[name]);
  const clientId = read(`${prefix}CLIENT_ID`);
  const clientSecret = read(`${prefix}CLIENT_SECRET`);
  const customerId = read(`${prefix}CUSTOMER_ID`);
  if (clientId === undefined || clientSecret === undefined || customerId === undefined) {
    return `the Uber Direct test app's credentials (${prefix}*) are not set`;
  }
  if (ci) {
    const expected = read("TEST_UBER_DIRECT_EXPECTED_CUSTOMER_ID");
    if (expected === undefined || expected !== customerId) {
      throw new Error(
        "TEST_UBER_DIRECT_CUSTOMER_ID is not TEST_UBER_DIRECT_EXPECTED_CUSTOMER_ID (the test app's)",
      );
    }
    // The client id too (it, not the customer id, tells the test app's keys from production's).
    if (read("TEST_UBER_DIRECT_EXPECTED_CLIENT_ID") !== clientId) {
      throw new Error(
        "TEST_UBER_DIRECT_CLIENT_ID is not TEST_UBER_DIRECT_EXPECTED_CLIENT_ID (the test app's)",
      );
    }
    return { clientId, clientSecret, customerId, testAppCustomerId: expected };
  }
  const file = env["UBER_DIRECT_TEST_APP_FILE"];
  if (file === undefined) {
    throw new Error("UBER_DIRECT_TEST_APP_FILE is not set: the customer id cannot be checked");
  }
  const lines = readFileSync(file, "utf8").split("\n");
  const value = (name: string) =>
    lines
      .find((l) => l.startsWith(`${name}=`))
      ?.slice(name.length + 1)
      .trim();
  const testAppCustomerId = value("UBER_DIRECT_CUSTOMER_ID");
  if (testAppCustomerId === undefined || testAppCustomerId !== customerId) {
    throw new Error("UBER_DIRECT_CUSTOMER_ID is not the Uber Direct test app's customer id");
  }
  if (value("UBER_DIRECT_CLIENT_ID") !== clientId) {
    throw new Error("UBER_DIRECT_CLIENT_ID is not the Uber Direct test app's client id");
  }
  return { clientId, clientSecret, customerId, testAppCustomerId };
}

/**
 * One quote for the suite's own made-up route (CN Tower to the ROM), asked before anything starts:
 * true when Uber answers that all couriers are busy there (D-137). One token request; the answer
 * is read only for its code, and nothing is printed but that.
 */
async function uberCouriersBusy(uber: UberCredentials): Promise<boolean> {
  const form = new URLSearchParams({
    client_id: uber.clientId,
    client_secret: uber.clientSecret,
    grant_type: "client_credentials",
    scope: "eats.deliveries",
  });
  const token = await fetch("https://auth.uber.com/oauth/v2/token", {
    method: "POST",
    body: form,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!token.ok) return false; // the suite then fails on its own, as before
  // Never quote a token body in an error: a malformed one reads as no token.
  const parsed: { access_token?: string } = await token
    .json<{ access_token?: string }>()
    .catch(() => ({}));
  const accessToken = parsed.access_token;
  const address = (street: string, zip: string) =>
    JSON.stringify({
      street_address: [street],
      city: "Toronto",
      state: "ON",
      zip_code: zip,
      country: "CA",
    });
  const quote = await fetch(
    `https://api.uber.com/v1/customers/${encodeURIComponent(uber.customerId)}/delivery_quotes`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken ?? ""}`, "content-type": "application/json" },
      body: JSON.stringify({
        pickup_address: address("290 Bremner Blvd", "M5V 3L9"),
        dropoff_address: address("100 Queens Park", "M5S 2C6"),
        pickup_latitude: 43.6426,
        pickup_longitude: -79.3871,
        dropoff_latitude: 43.6677,
        dropoff_longitude: -79.3948,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  );
  const body: unknown = await quote.json().catch(() => null);
  // D-127: an answer that says live mode stops the run, the probe's too.
  if (
    typeof body === "object" &&
    body !== null &&
    "live_mode" in body &&
    body.live_mode !== false
  ) {
    throw new Error("Uber answered in live mode: stopped before anything ran (D-127)");
  }
  return couriersBusy(body);
}

export default async function setup(project: TestProject): Promise<() => void> {
  const uber = uberCredentials(process.env);
  const noDocker =
    spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0
      ? "Docker is not available on this machine"
      : undefined;
  let skip = noDocker ?? (typeof uber === "string" ? uber : undefined);
  // In CI a missing dependency is a broken runner, never a green run with nothing tested.
  if (skip !== undefined && process.env["CI"] !== undefined) {
    throw new Error(`integration tests cannot run: ${skip}`);
  }
  if (noDocker !== undefined) {
    project.provide("integration", { skip: noDocker });
    project.provide("postgres", { skip: noDocker });
    return () => undefined;
  }
  // Uber's own "all couriers are busy" (D-137, the owner 2026-12-04): skipped with that reason,
  // in CI too; every other condition runs the suite as before.
  // A network error or timeout here runs the suite, which fails or passes on its own (D-137);
  // only the live-mode stop is thrown.
  const busy =
    typeof uber !== "string" &&
    (await uberCouriersBusy(uber).catch((error: unknown) => {
      if (error instanceof Error && error.message.includes("live mode")) throw error;
      return false;
    }));
  if (busy) {
    skip = "Uber's test app answers that all couriers are currently busy on the test route (D-137)";
    // Printed (a warning annotation in CI): a skipped file shows no title, so the reason goes here.
    process.stderr.write(
      `${process.env["CI"] === undefined ? "" : "::warning::"}skipped: ${skip}\n`,
    );
  }
  const container = `heydovo-delivery-it-${hex(4)}`;
  const work = mkdtempSync(join(tmpdir(), "delivery-it-"));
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
      { ...childEnvironment(), POSTGRES_PASSWORD: password },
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
      ...childEnvironment(),
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      PGHOST: "127.0.0.1",
      PGPORT: port,
      PGUSER: "postgres",
      PGDATABASE: "postgres",
      PGPASSWORD: password,
      PGSSLMODE: "disable",
    };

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
    const appPassword = hex(16);
    execFileSync("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1"], {
      env: { ...env, PGUSER: "supabase_admin" },
      input: `alter role svc_delivery_app password '${appPassword}';`,
      stdio: "pipe",
      timeout: LIMIT_MS,
    });

    const url = `postgres://svc_delivery_app:${appPassword}@127.0.0.1:${port}/postgres`;
    project.provide("postgres", { url });
    if (skip !== undefined || typeof uber === "string") {
      project.provide("integration", { skip: skip ?? "no credentials" });
      return cleanup;
    }

    // The real Worker, bundled as Wrangler deploys it. `--dry-run` uploads nothing, and the child
    // gets no Cloudflare or Uber credentials (D-126 item 2).
    const childEnv = { ...childEnvironment(), CI: "1" };
    const out = join(work, "delivery-service");
    execFileSync(
      join(service, "node_modules/.bin/wrangler"),
      ["deploy", "--dry-run", "--outdir", out, "--config", join(service, "wrangler.jsonc")],
      { cwd: service, stdio: "pipe", env: childEnv, timeout: LIMIT_MS },
    );

    project.provide("integration", {
      deliveryDb: url,
      deliveryScript: join(out, "index.js"),
      uber,
      tokenKey: randomBytes(32).toString("base64"),
      webhookKey: hex(32),
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
