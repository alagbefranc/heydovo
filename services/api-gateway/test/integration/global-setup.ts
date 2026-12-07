import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { TestProject } from "vitest/node";

/**
 * The real stack for test/integration (D-126, no fakes; D-157: the gateway's real tests live here):
 * - a throwaway Supabase Postgres in Docker (the image scripts/db-test.sh pins), with every
 *   migration applied by scripts/db-migrate.sh and a password set on the runtime roles of the
 *   services that run (`svc_auth_app`, `svc_wallet_app`, `svc_user_app`), so each Worker connects as
 *   its own role under RLS. The test Worker seeds what no web route makes (a customer, a setup
 *   link's verified code, cards in the Vault) through psql inside the container, as the superuser.
 * - the gateway's real Worker and auth-security's, wallet-payments-service's and user-service's,
 *   each bundled by Wrangler from its wrangler.jsonc as it is deployed (D-126 item 2), bound to one
 *   another as deployed. The test Worker reaches the gateway only by HTTP, as a page does.
 * - Turnstile's test mode (Cloudflare's dummy secret, which passes every token) through the real
 *   siteverify, and Stripe's test mode with the key from this process's environment only:
 *   TEST_STRIPE_SECRET_KEY (CI), or TEST_STRIPE_KEY_FILE naming a file of `NAME=value` lines with
 *   STRIPE_SECRET_KEY (a local run). Before anything starts the key must be a test key
 *   (`sk_test_`), Stripe must answer `livemode: false` for it, and the account must be the owner's
 *   test account; otherwise the run stops. No key value is ever printed.
 * Without Docker nothing runs; without a Stripe key the tests that reach Stripe are skipped, each
 * with the reason. In CI either is a failure instead (never a green run with nothing tested).
 */

declare module "vitest" {
  interface ProvidedContext {
    integration: Integration;
  }
}

/** Stripe's test mode for the tests that reach it, or why they are skipped. */
export type StripeMode = { key: string; skip?: undefined } | { skip: string };

export type Integration =
  | { skip: string }
  | {
      skip?: undefined;
      /** psql runs inside this container, as the superuser, for the test Worker's seeding. */
      container: string;
      superPassword: string;
      authDb: string;
      walletDb: string;
      userDb: string;
      authRoot: string;
      authModules: Module[];
      walletRoot: string;
      userRoot: string;
      gatewayRoot: string;
      stripe: StripeMode;
    };

/** One file of a bundle: the entry first, then any `.wasm` it imports (auth-security's argon2). */
export interface Module {
  type: "ESModule" | "CompiledWasm";
  path: string;
}

const IMAGE =
  "supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92";
/** The owner's Stripe test account (the sandbox "heydovo sandbox", D-127 item 1). */
export const TEST_ACCOUNT = "acct_1UiDqELPeZc9Td8x";

const here = dirname(fileURLToPath(import.meta.url));
const service = resolve(here, "../..");
const root = resolve(service, "../..");

const hex = (bytes: number) => randomBytes(bytes).toString("hex");

/** Every child process is bounded: a stalled pull or bundle fails the run instead of hanging it. */
const LIMIT_MS = 600_000;

/**
 * This process's environment without any Stripe or Cloudflare credential: every child process
 * (docker, psql, the migration script, Wrangler) gets this, never `process.env` itself.
 */
export function withoutCredentials(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(?:CLOUDFLARE_|CF_|WRANGLER_|STRIPE_|TEST_STRIPE_)/.test(name)) {
      Reflect.deleteProperty(env, name);
    }
  }
  return env;
}

function docker(args: string[], env: NodeJS.ProcessEnv = withoutCredentials()): string {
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

/** Wrangler's environment: no credentials, and a home with no `wrangler login` in it. */
function childEnvironment(work: string): NodeJS.ProcessEnv {
  return {
    ...withoutCredentials(),
    CI: "1",
    HOME: work,
    XDG_CONFIG_HOME: work,
    WRANGLER_SEND_METRICS: "false",
  };
}

export default async function setup(project: TestProject): Promise<() => void> {
  const inCi = process.env["CI"] !== undefined;
  const found = stripeKeyFrom(process.env);
  // Read once, then gone from this process's environment before anything else, so no child it
  // starts later (Miniflare's workerd included, even when nothing runs) inherits the key; the tests
  // get it only through `provide`.
  Reflect.deleteProperty(process.env, "TEST_STRIPE_SECRET_KEY");
  Reflect.deleteProperty(process.env, "TEST_STRIPE_KEY_FILE");
  if (spawnSync("docker", ["info"], { stdio: "ignore", env: withoutCredentials() }).status !== 0) {
    // In CI a missing Docker is a broken runner, never a green run with nothing tested.
    if (inCi) throw new Error("Docker is not available in CI");
    project.provide("integration", { skip: "Docker is not available on this machine" });
    return () => undefined;
  }
  if (typeof found === "string" && inCi) {
    throw new Error(`the gateway's Stripe tests cannot run in CI: ${found}`);
  }
  const stripe: StripeMode = typeof found === "string" ? { skip: found } : found;
  if (stripe.skip === undefined) await stripeGate(stripe.key);

  const container = `heydovo-gateway-it-${hex(4)}`;
  const work = mkdtempSync(join(tmpdir(), "gateway-it-"));
  const cleanup = () => {
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore", env: withoutCredentials() });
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
      { ...withoutCredentials(), POSTGRES_PASSWORD: password },
    );
    const port = docker(["port", container, "5432/tcp"]).trim().split("\n")[0]?.split(":").pop();
    if (port === undefined || port === "") throw new Error("no port for the test database");

    // psql runs inside the container (this machine may have none); scripts/db-migrate.sh calls it.
    const bin = join(work, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "psql"),
      `#!/bin/sh\nexec docker exec -i -e PGPASSWORD -e PGUSER -e PGDATABASE -e PGSSLMODE ` +
        `-e PGHOST=127.0.0.1 -e PGPORT=5432 ${container} psql "$@"\n`,
    );
    chmodSync(join(bin, "psql"), 0o755);
    const env = {
      ...withoutCredentials(),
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

    // The image restarts Postgres once after its first-run setup: wait until it stays up.
    let ready = 0;
    for (let i = 0; i < 90 && ready < 3; i++) {
      const ok = spawnSync("psql", ["-X", "-q", "-c", "select 1"], { env, stdio: "ignore" });
      ready = ok.status === 0 ? ready + 1 : 0;
      if (ready < 3) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    }
    if (ready < 3) throw new Error("the test database did not start");

    execFileSync("sh", [join(root, "scripts/db-migrate.sh"), join(root, "infra/db/migrations")], {
      env,
      stdio: "pipe",
      timeout: LIMIT_MS,
    });

    const passwords = { auth: hex(16), wallet: hex(16), user: hex(16) };
    psql(`
      alter role svc_auth_app password '${passwords.auth}';
      alter role svc_wallet_app password '${passwords.wallet}';
      alter role svc_user_app password '${passwords.user}';
    `);

    // Each real Worker, bundled as Wrangler deploys it: the named exception of D-126 item 2
    // (infra/CLAUDE.md). `--dry-run` uploads nothing, and the child gets no Cloudflare or Stripe
    // credentials: no CLOUDFLARE_, CF_, WRANGLER_ or STRIPE_ variable, a home with no
    // `wrangler login`, and a working folder with no `.env` or `.dev.vars` for Wrangler to load
    // (the config is named by its path).
    const childEnv = childEnvironment(work);
    const bundle = (name: string): string => {
      const dir = resolve(root, "services", name);
      const out = join(work, name);
      execFileSync(
        join(dir, "node_modules/.bin/wrangler"),
        ["deploy", "--dry-run", "--outdir", out, "--config", join(dir, "wrangler.jsonc")],
        { cwd: work, stdio: "pipe", env: childEnv, timeout: LIMIT_MS },
      );
      return out;
    };
    const db = (role: string, pw: string) => `postgres://${role}:${pw}@127.0.0.1:${port}/postgres`;

    const authRoot = bundle("auth-security-service");
    const wasm = readdirSync(authRoot).filter((name) => name.endsWith(".wasm"));
    project.provide("integration", {
      container,
      superPassword: password,
      authDb: db("svc_auth_app", passwords.auth),
      walletDb: db("svc_wallet_app", passwords.wallet),
      userDb: db("svc_user_app", passwords.user),
      authRoot,
      authModules: [
        { type: "ESModule", path: join(authRoot, "index.js") },
        ...wasm.map((name) => ({ type: "CompiledWasm" as const, path: join(authRoot, name) })),
      ],
      walletRoot: bundle("wallet-payments-service"),
      userRoot: bundle("user-service"),
      gatewayRoot: bundle("api-gateway"),
      stripe,
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
