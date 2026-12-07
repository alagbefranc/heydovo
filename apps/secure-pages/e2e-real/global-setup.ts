import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { seedLink, seedUser } from "./db";

/**
 * The real stack for e2e-real (D-126, no fakes):
 * - a throwaway Supabase Postgres in Docker (the image scripts/db-test.sh pins), every migration
 *   applied by scripts/db-migrate.sh, passwords set on the runtime roles the Workers use;
 * - api-gateway, auth-security-service and user-service as their real Workers, each under its
 *   own Wrangler dev session from its own folder and committed config (its `dev` script), beside
 *   this app's real Worker build (`e2e:real:serve`); the sessions bind to each other through
 *   Wrangler's local dev registry, so API_GATEWAY and the gateway's bindings are real. Nothing is
 *   uploaded and no Cloudflare credential reaches a child;
 * - Turnstile's documented test keys: the browser loads Cloudflare's real widget with the
 *   always-pass site key, and the gateway calls the real siteverify with the always-pass secret,
 *   which it accepts only in `local` (services/api-gateway/src/turnstile.ts).
 * Seeds (users, links) go in as the image's superuser, as the services' own integration suites do:
 * no service method creates a user or texts a link without messaging-gateway.
 * Without Docker every test is skipped with the reason (E2E_REAL_SKIP); in CI that is an error.
 */

const IMAGE =
  "supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92";
const here = dirname(fileURLToPath(import.meta.url));
const app = resolve(here, "..");
const root = resolve(app, "../..");
/** Must match playwright.real.config.ts. */
export const REAL_PORT = 8799;
const LIMIT_MS = 600_000;
const hex = (bytes: number) => randomBytes(bytes).toString("hex");
/** Cloudflare's documented always-pass Turnstile secret (local only; the gateway refuses it elsewhere). */
// Cloudflare's published Turnstile test secret ("always passes"), not a credential; api-gateway
// refuses it outside local (src/config.ts).
// nosemgrep: generic.secrets.security.detected-generic-secret.detected-generic-secret
const TURNSTILE_TEST_SECRET = "1x0000000000000000000000000000000AA";

export default async function setup(): Promise<() => void> {
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    if (process.env["CI"] !== undefined) throw new Error("Docker is not available in CI");
    process.env["E2E_REAL_SKIP"] = "Docker is not available on this machine";
    return () => undefined;
  }
  const container = `heydovo-secure-pages-e2e-${hex(4)}`;
  const work = mkdtempSync(join(tmpdir(), "secure-pages-e2e-"));
  const children: ChildProcess[] = [];
  const cleanup = () => {
    // Each server is started in its own process group (detached), so this reaches wrangler and
    // workerd under pnpm too; killing only pnpm left them holding their ports.
    for (const child of children) {
      if (child.pid === undefined) continue;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    rmSync(work, { recursive: true, force: true });
  };
  try {
    const password = hex(16);
    execFileSync(
      "docker",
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
      { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: "pipe", timeout: LIMIT_MS },
    );
    const port = execFileSync("docker", ["port", container, "5432/tcp"], { encoding: "utf8" })
      .trim()
      .split("\n")[0]
      ?.split(":")
      .pop();
    if (port === undefined || port === "") throw new Error("no port for the test database");

    // psql runs inside the container (this machine may have none); scripts/db-migrate.sh calls it.
    const bin = join(work, "bin");
    mkdirSync(bin);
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
    const authPassword = hex(16);
    const userPassword = hex(16);
    execFileSync("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1"], {
      env: { ...env, PGUSER: "supabase_admin" },
      input: `alter role svc_auth_app password '${authPassword}';
              alter role svc_user_app password '${userPassword}';`,
      stdio: "pipe",
    });
    const db = (role: string, pass: string) =>
      `postgres://${role}:${pass}@127.0.0.1:${port}/postgres`;

    // Each Worker runs under its own `wrangler dev`, from its own folder and its own committed
    // config (its package's `dev` script), the way a developer runs it; the sessions find each
    // other through Wrangler's local dev registry (a shared home), so every service binding is
    // real. Only what differs from that config comes from here: the database (Hyperdrive's local
    // connection string, by environment variable) and the test-only values (an env file).
    // The children get no Cloudflare credential: no CLOUDFLARE_, CF_ or WRANGLER_ variable and a
    // home with no `wrangler login`.
    const baseEnv: NodeJS.ProcessEnv = { ...process.env, HOME: work, XDG_CONFIG_HOME: work };
    for (const name of Object.keys(baseEnv)) {
      if (/^(?:CLOUDFLARE_|CF_|WRANGLER_|STRIPE_|TEST_STRIPE_)/.test(name)) {
        Reflect.deleteProperty(baseEnv, name);
      }
    }
    baseEnv["WRANGLER_SEND_METRICS"] = "false";
    const log = process.env["E2E_REAL_LOG"] === "1" ? "inherit" : "ignore";
    const pepper = () => randomBytes(32).toString("base64");
    const origin = `http://localhost:${String(REAL_PORT)}`;
    const envFile = (name: string, values: Record<string, string>): string => {
      const path = join(work, `${name}.env`);
      writeFileSync(
        path,
        Object.entries(values)
          .map(([key, value]) => `${key}=${value}\n`)
          .join(""),
        { mode: 0o600 },
      );
      return path;
    };
    const services: [string, number, Record<string, string>, string | undefined][] = [
      [
        "api-gateway",
        REAL_PORT + 1,
        {
          ALLOWED_ORIGINS: `secure_pages=${origin}`,
          TURNSTILE_SECRET_KEY: TURNSTILE_TEST_SECRET,
          LOG_LEVEL: "info",
        },
        undefined,
      ],
      [
        "auth-security-service",
        REAL_PORT + 2,
        {
          PIN_PEPPER_V1: pepper(),
          OTP_PEPPER: pepper(),
          EMAIL_HASH_KEY_V1: pepper(),
          LOG_LEVEL: "info",
        },
        db("svc_auth_app", authPassword),
      ],
      ["user-service", REAL_PORT + 3, { LOG_LEVEL: "info" }, db("svc_user_app", userPassword)],
    ];
    for (const [service, servicePort, values, database] of services) {
      const env: NodeJS.ProcessEnv = { ...baseEnv };
      if (database !== undefined) {
        env["CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE"] = database;
      }
      children.push(
        spawn(
          "pnpm",
          [
            "--dir",
            join(root, "services", service),
            "dev",
            "--port",
            String(servicePort),
            "--ip",
            "127.0.0.1",
            "--inspector-port",
            String(servicePort + 100),
            "--env-file",
            envFile(service, values),
          ],
          { env, stdio: log, detached: true },
        ),
      );
    }

    // This app's Worker build, as the fake-backed E2E serves it, with Turnstile's always-pass key.
    execFileSync("pnpm", ["build:worker"], {
      cwd: app,
      stdio: "pipe",
      env: {
        ...baseEnv,
        ENVIRONMENT: "local",
        NEXT_PUBLIC_TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      timeout: LIMIT_MS,
    });
    children.push(
      spawn("pnpm", ["e2e:real:serve"], { cwd: app, env: baseEnv, stdio: log, detached: true }),
    );

    // Ready once the gateway resolves a real link end to end (every Worker up and bound): a
    // seeded `not_me` link answers its view, never a 503 from a binding not yet connected.
    process.env["E2E_REAL_DB_CONTAINER"] = container;
    const deadline = Date.now() + 240_000;
    for (;;) {
      if (children.some((child) => child.exitCode !== null)) {
        throw new Error("a wrangler dev session exited; run with E2E_REAL_LOG=1");
      }
      const answer = await fetch(`${origin}/l/api/auth-security-service/resolveLink`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          // A new link each try: the gateway counts each link's user.
          "x-link-token": seedLink(seedUser(), "not_me").token,
          "x-turnstile-token": "XXXX.DUMMY.TOKEN.XXXX",
        },
        body: "{}",
        signal: AbortSignal.timeout(20_000),
      }).then(
        async (r) => JSON.stringify(await r.json()),
        (error: unknown) => String(error),
      );
      if (answer.includes('"purpose":"not_me"')) break;
      if (Date.now() > deadline) throw new Error(`the stack did not start (last: ${answer})`);
      await new Promise((r) => setTimeout(r, 2_000));
    }
    process.env["E2E_REAL_BASE_URL"] = origin;
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
