import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { TestProject } from "vitest/node";

/**
 * The real stack for test/integration (no fakes, D-126):
 * - a throwaway Supabase Postgres in Docker (the image scripts/db-test.sh pins) with every
 *   migration applied by scripts/db-migrate.sh and passwords on `svc_wallet_app`, `svc_auth_app`
 *   and `svc_vendor_app`, so each Worker connects as its own role under RLS; and a test-only
 *   superuser (`it_seed`) the tests use to seed what no wallet method creates (a PIN approval,
 *   staff approvals, a Connect account, a store and its locations) and to read what they assert;
 * - auth-security-service's real Worker (WalletApi: redeemApproval, redeemStaffApprovals), bundled
 *   by a Wrangler dry run into an output folder (D-126 item 2: nothing uploaded, no Cloudflare
 *   credentials), behind the wallet's real AUTH_SECURITY binding; vendor-service's (WalletApi:
 *   getVendorTimezone) behind its VENDOR_SERVICE binding; and the wallet's own bundle;
 * - Stripe's TEST mode, with the key from this process's environment only: TEST_STRIPE_SECRET_KEY
 *   (CI, from the GitHub secret), or TEST_STRIPE_KEY_FILE naming a file of `NAME=value` lines with
 *   STRIPE_SECRET_KEY (a local run). Before anything starts the key must be a test key (`sk_test_`),
 *   Stripe must answer `livemode: false` for it, and the account must be the owner's test account;
 *   otherwise the run stops (a mismatch is never skipped). No key value is ever printed.
 * Without Docker everything is skipped with the reason, and without a key the Stripe suite alone;
 * in CI either one fails instead.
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
      walletDb: string;
      authDb: string;
      vendorDb: string;
      seedDb: string;
      authScript: string;
      /** The WebAssembly modules Wrangler wrote beside auth-security's bundle. */
      authWasm: string[];
      vendorScript: string;
      walletScript: string;
      /** Undefined without one: only the Stripe suite is skipped, with `stripeSkip`. */
      stripeKey: string | undefined;
      stripeSkip: string | undefined;
    };

/** The owner's Stripe test account (2026-12-04): the only account these tests may touch. */
export const TEST_ACCOUNT = "acct_1UiDqELPeZc9Td8x";

const IMAGE =
  "supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92";
const here = dirname(fileURLToPath(import.meta.url));
const service = resolve(here, "../..");
const root = resolve(service, "../..");

const hex = (bytes: number) => randomBytes(bytes).toString("hex");

/** This process's environment without Stripe's or Cloudflare's credentials: for every child. */
function childEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(?:CLOUDFLARE_|CF_|STRIPE_|TEST_STRIPE_)/.test(name)) Reflect.deleteProperty(env, name);
  }
  return env;
}

/** Every child process is bounded: a stalled pull or bundle fails the run instead of hanging it. */
const LIMIT_MS = 600_000;

function docker(args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", env, timeout: LIMIT_MS });
}

/** The Stripe test key from the environment, or why there is none. Never printed. */
export function stripeKeyFrom(env: NodeJS.ProcessEnv): { key: string } | string {
  let key = env["TEST_STRIPE_SECRET_KEY"];
  const file = env["TEST_STRIPE_KEY_FILE"];
  if ((key === undefined || key === "") && file !== undefined && file !== "") {
    key = readFileSync(file, "utf8")
      .split("\n")
      .find((l) => l.startsWith("STRIPE_SECRET_KEY="))
      ?.slice("STRIPE_SECRET_KEY=".length)
      .trim();
  }
  if (key === undefined || key === "") {
    return "no Stripe test key (TEST_STRIPE_SECRET_KEY or TEST_STRIPE_KEY_FILE) is set";
  }
  return { key };
}

/**
 * The hard gate: a test key, test mode at Stripe, the owner's test account. Throws (never skips)
 * on any mismatch; the error names what failed, never the key.
 */
export async function stripeGate(key: string): Promise<void> {
  if (!/^sk_test_[A-Za-z0-9]{10,250}$/.test(key)) {
    throw new Error("the Stripe key is not a test secret key (sk_test_): nothing runs");
  }
  const get = async (path: string): Promise<Record<string, unknown>> => {
    const response = await fetch(`https://api.stripe.com${path}`, {
      headers: { authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) {
      throw new Error(`Stripe answered ${String(response.status)} to GET ${path}: nothing runs`);
    }
    return await response.json<Record<string, unknown>>();
  };
  if ((await get("/v1/balance"))["livemode"] !== false) {
    throw new Error("Stripe did not answer livemode false for this key: nothing runs");
  }
  if ((await get("/v1/account"))["id"] !== TEST_ACCOUNT) {
    throw new Error("the Stripe key is not the owner's test account's: nothing runs");
  }
}

export default async function setup(project: TestProject): Promise<() => void> {
  const found = stripeKeyFrom(process.env);
  const [stripeKey, stripeSkip] =
    typeof found === "string" ? [undefined, found] : [found.key, undefined];
  const skip =
    spawnSync("docker", ["info"], { stdio: "ignore", env: childEnvironment() }).status !== 0
      ? "Docker is not available on this machine"
      : undefined;
  // In CI a missing dependency is a broken runner, never a green run with nothing tested.
  const missing = skip ?? stripeSkip;
  if (missing !== undefined && process.env["CI"] !== undefined)
    throw new Error(`integration tests cannot run: ${missing}`);
  if (skip !== undefined) {
    project.provide("integration", { skip });
    return () => undefined;
  }
  if (stripeKey !== undefined) await stripeGate(stripeKey);

  const container = `heydovo-wallet-it-${hex(4)}`;
  const work = mkdtempSync(join(tmpdir(), "wallet-it-"));
  const cleanup = () => {
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore", env: childEnvironment() });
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
    const port = docker(["port", container, "5432/tcp"], childEnvironment())
      .trim()
      .split("\n")[0]
      ?.split(":")
      .pop();
    if (port === undefined || port === "") throw new Error("no port for the test database");

    // psql runs inside the container (this machine may have none); scripts/db-migrate.sh calls it.
    const bin = join(work, "bin");
    execFileSync("mkdir", ["-p", bin], { env: childEnvironment() });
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
      if (ready < 3) execFileSync("sleep", ["2"], { env });
    }
    if (ready < 3) throw new Error("the test database did not start");

    execFileSync("sh", [join(root, "scripts/db-migrate.sh"), join(root, "infra/db/migrations")], {
      env,
      stdio: "pipe",
      timeout: LIMIT_MS,
    });
    const walletPassword = hex(16);
    const authPassword = hex(16);
    const vendorPassword = hex(16);
    const seedPassword = hex(16);
    execFileSync("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1"], {
      env: { ...env, PGUSER: "supabase_admin" },
      input: `alter role svc_wallet_app password '${walletPassword}';
        alter role svc_auth_app password '${authPassword}';
        alter role svc_vendor_app password '${vendorPassword}';
        create role it_seed login superuser password '${seedPassword}';`,
      stdio: "pipe",
      timeout: LIMIT_MS,
    });

    // The real Workers, bundled as Wrangler deploys them. `--dry-run` uploads nothing, and the
    // child gets no Cloudflare or Stripe credentials (D-126 item 2).
    const childEnv = { ...childEnvironment(), CI: "1" };
    const bundle = (name: string, folder: string) => {
      const out = join(work, name);
      execFileSync(
        join(service, "node_modules/.bin/wrangler"),
        ["deploy", "--dry-run", "--outdir", out, "--config", join(folder, "wrangler.jsonc")],
        { cwd: folder, stdio: "pipe", env: childEnv, timeout: LIMIT_MS },
      );
      return join(out, "index.js");
    };
    const authScript = bundle(
      "auth-security-service",
      join(root, "services/auth-security-service"),
    );
    const vendorScript = bundle("vendor-service", join(root, "services/vendor-service"));
    const walletScript = bundle("wallet-payments-service", service);

    const at = `@127.0.0.1:${port}/postgres`;
    project.provide("integration", {
      walletDb: `postgres://svc_wallet_app:${walletPassword}${at}`,
      authDb: `postgres://svc_auth_app:${authPassword}${at}`,
      vendorDb: `postgres://svc_vendor_app:${vendorPassword}${at}`,
      seedDb: `postgres://it_seed:${seedPassword}${at}`,
      authScript,
      authWasm: readdirSync(dirname(authScript))
        .filter((f) => f.endsWith(".wasm"))
        .map((f) => join(dirname(authScript), f)),
      vendorScript,
      walletScript,
      stripeKey,
      stripeSkip,
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
