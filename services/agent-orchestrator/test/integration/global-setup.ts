import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { TestProject } from "vitest/node";

/**
 * The real stack for test/integration (no fakes, D-126), as catalogue-quotes-service's:
 * - a throwaway Supabase Postgres in Docker (the image scripts/db-test.sh pins) with every
 *   migration, so messaging-gateway's relay keeps its budgets and kill switch as
 *   `svc_messaging_app` under RLS;
 * - messaging-gateway's real Worker, bundled by Wrangler (dry run, no Cloudflare credentials),
 *   run beside this one behind the real MESSAGING_GATEWAY binding (AgentOrchestratorRelayApi).
 *   Nothing consumes its outbound queue and its outbound fetch reaches only Telnyx's inference
 *   endpoint (vitest.integration.config.ts), so no text or call can be sent.
 * The model is real only when TELNYX_STAGING_KEY_FILE names a file holding the staging key (read
 * in Node, never printed, never passed to the tests); otherwise the model tests are skipped with
 * the reason. Without Docker everything is skipped with the reason; in CI that is a failure.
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
      gatewayScript: string;
      /** For the kill-switch control in vitest.integration.config.ts (Node side only). */
      control: { bin: string; port: string; password: string };
      /** Why the live-model tests are skipped, or undefined when the staging key is there. */
      liveSkip?: string;
      /** A file the Node side counts Telnyx inference calls in. */
      counter: string;
    };

const IMAGE =
  "supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92";
const here = dirname(fileURLToPath(import.meta.url));
const service = resolve(here, "../..");
const root = resolve(service, "../..");
const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const LIMIT_MS = 600_000;

function docker(args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", env, timeout: LIMIT_MS });
}

export default function setup(project: TestProject): () => void {
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    if (process.env["CI"] !== undefined) throw new Error("Docker is not available in CI");
    project.provide("integration", { skip: "Docker is not available on this machine" });
    return () => undefined;
  }
  const container = `heydovo-agent-it-${hex(4)}`;
  const work = mkdtempSync(join(tmpdir(), "agent-it-"));
  const counter = join(work, "telnyx-calls");
  writeFileSync(counter, "");
  const cleanup = () => {
    const calls = existsSync(counter)
      ? execFileSync("wc", ["-l", counter], { encoding: "utf8" }).trim().split(/\s+/)[0]
      : "0";
    // The count of real Telnyx inference calls this run made (the brief asks for it).
    process.stdout.write(
      `\n[agent-orchestrator integration] Telnyx inference calls: ${calls ?? "0"}\n`,
    );
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    rmSync(work, { recursive: true, force: true });
  };
  try {
    const password = hex(16);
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
    execFileSync("psql", ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"], {
      env: { ...env, PGUSER: "supabase_admin" },
      input: `alter role svc_messaging_app password '${appPassword}';`,
      stdio: "pipe",
      timeout: LIMIT_MS,
    });

    const childEnv = { ...process.env, CI: "1" };
    for (const name of Object.keys(childEnv)) {
      if (/^(?:CLOUDFLARE_|CF_|TELNYX_)/.test(name)) Reflect.deleteProperty(childEnv, name);
    }
    const out = join(work, "messaging-gateway");
    execFileSync(
      join(service, "node_modules/.bin/wrangler"),
      [
        "deploy",
        "--dry-run",
        "--outdir",
        out,
        "--config",
        join(root, "services/messaging-gateway/wrangler.jsonc"),
      ],
      {
        cwd: join(root, "services/messaging-gateway"),
        stdio: "pipe",
        env: childEnv,
        timeout: LIMIT_MS,
      },
    );

    const keyFile = process.env["TELNYX_STAGING_KEY_FILE"];
    const liveSkip =
      keyFile === undefined || keyFile === ""
        ? "TELNYX_STAGING_KEY_FILE is not set: no live model calls"
        : existsSync(keyFile)
          ? undefined
          : "TELNYX_STAGING_KEY_FILE names no file: no live model calls";

    project.provide("integration", {
      messagingDb: `postgres://svc_messaging_app:${appPassword}@127.0.0.1:${port}/postgres`,
      gatewayScript: join(out, "index.js"),
      control: { bin, port, password },
      ...(liveSkip === undefined ? {} : { liveSkip }),
      counter,
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
