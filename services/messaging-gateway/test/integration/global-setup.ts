import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { TestProject } from "vitest/node";

/**
 * The real stack for test/integration (D-126, no fakes):
 * - a throwaway Supabase Postgres in Docker (the image scripts/db-test.sh pins, as staging), with
 *   every migration applied by scripts/db-migrate.sh and passwords set on `svc_messaging_app` and
 *   `svc_user_app`, so each service connects as its own role under RLS; `it_inspect` (a superuser,
 *   tests only) seeds and reads the rows;
 * - user-service's real Worker, bundled by Wrangler as it deploys (`--dry-run`, D-126 item 2) and
 *   run beside the test Worker, which reaches it as wrangler.jsonc says: USER_SERVICE to its
 *   MessagingErasureApi entrypoint, and its inbox queue.
 * Without Docker nothing starts and the tests are skipped with the reason (never in CI).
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
      messagingDb: string;
      userDb: string;
      inspectDb: string;
      userScript: string;
    };

const IMAGE =
  "supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92";
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");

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
  const container = `heydovo-messaging-it-${hex(4)}`;
  const work = mkdtempSync(join(tmpdir(), "messaging-it-"));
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

    const messagingPassword = hex(16);
    const userPassword = hex(16);
    const inspectPassword = hex(16);
    psql(`
      alter role svc_messaging_app password '${messagingPassword}';
      alter role svc_user_app password '${userPassword}';
      create role it_inspect login superuser password '${inspectPassword}';
    `);

    // user-service's real Worker, bundled as Wrangler deploys it: the named exception of D-126
    // item 2 (infra/CLAUDE.md). `--dry-run` uploads nothing, and the child gets no Cloudflare
    // credentials: no CLOUDFLARE_, CF_ or WRANGLER_ variable, a home with no `wrangler login`, and
    // a working folder with no `.env` for Wrangler to load (the config is named by its path).
    const childEnv = { ...process.env, CI: "1", HOME: work, XDG_CONFIG_HOME: work };
    for (const name of Object.keys(childEnv)) {
      if (/^(?:CLOUDFLARE_|CF_|WRANGLER_)/.test(name)) Reflect.deleteProperty(childEnv, name);
    }
    Reflect.set(childEnv, "WRANGLER_SEND_METRICS", "false");
    const userService = join(root, "services/user-service");
    const out = join(work, "user-service");
    execFileSync(
      join(userService, "node_modules/.bin/wrangler"),
      ["deploy", "--dry-run", "--outdir", out, "--config", join(userService, "wrangler.jsonc")],
      { cwd: work, stdio: "pipe", env: childEnv, timeout: LIMIT_MS },
    );

    const db = (role: string, pw: string) => `postgres://${role}:${pw}@127.0.0.1:${port}/postgres`;
    project.provide("integration", {
      messagingDb: db("svc_messaging_app", messagingPassword),
      userDb: db("svc_user_app", userPassword),
      inspectDb: db("it_inspect", inspectPassword),
      userScript: join(out, "index.js"),
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
