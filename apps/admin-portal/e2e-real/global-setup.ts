import { execFileSync, spawnSync } from "node:child_process";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { seedPerson } from "./db";
import { ORIGIN, accessToken, call, signInByApi } from "./stack";
import { startWorkers } from "./workers";

/**
 * The real stack for e2e-real (D-126, no fakes), as the vendor portal's:
 * - a throwaway Supabase Postgres in Docker (the image scripts/db-test.sh pins) with every migration
 *   applied by scripts/db-migrate.sh;
 * - Supabase Auth itself (GoTrue, pinned by digest) on that database, signing with an ES256 key
 *   (D-082), with Turnstile as its captcha (Cloudflare's always-pass test secret), TOTP on and
 *   sign-up off: a staff account is made by the owner;
 * - in front of it what Supabase's API gateway does and only that: `/auth/v1/*`, and an `apikey`;
 * - this portal's build, api-gateway and auth-security-service as real Workers (workers.ts), with
 *   the keys of Cloudflare Access answered by a stand-in: the one thing here that is not real.
 * Without Docker every test is skipped with the reason (E2E_REAL_SKIP); in CI that is an error.
 */

const PG_IMAGE =
  "supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92";
// Supabase Auth v2.198.0, the digest the vendor portal's suite pins.
const AUTH_IMAGE =
  "supabase/gotrue:v2.198.0@sha256:ba8c0c82c574756c835c696df2a2c698020cc408a42034013d3712e34de7964d";
const app = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(app, "../..");
const LIMIT_MS = 600_000;
const hex = (bytes: number): string => randomBytes(bytes).toString("hex");
const pepper = (): string => randomBytes(32).toString("base64");
// Cloudflare's published Turnstile test secret ("always passes"), not a credential.
// nosemgrep: generic.secrets.security.detected-generic-secret.detected-generic-secret
const TURNSTILE_TEST_SECRET = "1x0000000000000000000000000000000AA";

/** A service-role JWT (HS256) for GoTrue's admin API. */
function serviceToken(secret: string, kid: string): string {
  const part = (o: object): string => Buffer.from(JSON.stringify(o)).toString("base64url");
  const body = `${part({ alg: "HS256", typ: "JWT", kid })}.${part({
    ...{ role: "service_role", iss: "supabase", exp: Math.floor(Date.now() / 1000) + 7_200 },
  })}`;
  return `${body}.${createHmac("sha256", secret).update(body).digest("base64url")}`;
}

/** Supabase's API gateway for `/auth/v1`: the publishable key required, but for the public keys. */
async function authGateway(
  port: string,
  publishableKey: string,
): Promise<{ server: Server; origin: string }> {
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    const isOpen = url === "/auth/v1/.well-known/jwks.json";
    if (!url.startsWith("/auth/v1/") || (!isOpen && req.headers["apikey"] !== publishableKey)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end('{"message":"Invalid API key"}');
      return;
    }
    const headers = { ...req.headers, host: `127.0.0.1:${port}` };
    Reflect.deleteProperty(headers, "apikey");
    const path = url.slice("/auth/v1".length);
    const out = httpRequest(
      { host: "127.0.0.1", port, path, method: req.method, headers },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    out.on("error", () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(out);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no port");
  return { server, origin: `http://127.0.0.1:${String(address.port)}` };
}

async function waitFor(url: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`${url} did not start`);
}

export default async function setup(): Promise<() => Promise<void>> {
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    if (process.env["CI"] !== undefined) throw new Error("Docker is not available in CI");
    process.env["E2E_REAL_SKIP"] = "Docker is not available on this machine";
    return () => Promise.resolve();
  }
  const container = `heydovo-admin-portal-e2e-${hex(4)}`;
  const work = mkdtempSync(join(tmpdir(), "admin-portal-e2e-"));
  const ending: (() => Promise<unknown>)[] = [];
  const cleanup = async (): Promise<void> => {
    for (const end of ending.reverse()) await end().catch(() => undefined);
    spawnSync("docker", ["rm", "-f", `${container}-auth`, container], { stdio: "ignore" });
    rmSync(work, { recursive: true, force: true });
  };
  // No child process gets a credential of this machine's, or a home with a `wrangler login`.
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: work, XDG_CONFIG_HOME: work };
  for (const name of Object.keys(env)) {
    if (/^(?:CLOUDFLARE_|CF_|WRANGLER_|STRIPE_|TEST_STRIPE_)/.test(name)) {
      Reflect.deleteProperty(env, name);
    }
  }
  env["WRANGLER_SEND_METRICS"] = "false";
  env["NEXT_TELEMETRY_DISABLED"] = "1";

  try {
    const [password, authPassword, authDbPassword] = [hex(16), hex(16), hex(16)];
    const publish = ["5432", "9999"].flatMap((port) => ["-p", `127.0.0.1::${port}`]);
    execFileSync(
      "docker",
      ["run", "-d", "--rm", "--name", container, "-e", "POSTGRES_PASSWORD", ...publish, PG_IMAGE],
      { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: "pipe", timeout: LIMIT_MS },
    );
    const portOf = (port: string): string => {
      const line = execFileSync("docker", ["port", container, `${port}/tcp`], { encoding: "utf8" });
      const found = /:(\d+)\s*$/m.exec(line)?.[1];
      if (found === undefined) throw new Error(`no port for ${port}`);
      return found;
    };
    const [dbPort, authPort] = [portOf("5432"), portOf("9999")];

    // psql runs inside the container (this machine may have none); scripts/db-migrate.sh calls it.
    const bin = join(work, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "psql"),
      `#!/bin/sh\nexec docker exec -i -e PGPASSWORD -e PGUSER -e PGDATABASE -e PGSSLMODE ` +
        `-e PGHOST=127.0.0.1 -e PGPORT=5432 ${container} psql "$@"\n`,
    );
    chmodSync(join(bin, "psql"), 0o755);
    const dbEnv = {
      ...process.env,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      ...{ PGHOST: "127.0.0.1", PGPORT: dbPort, PGUSER: "postgres", PGDATABASE: "postgres" },
      ...{ PGPASSWORD: password, PGSSLMODE: "disable" },
    };
    // Ready three times in a row: the image restarts Postgres once while it sets itself up.
    let ready = 0;
    for (let i = 0; i < 90 && ready < 3; i++) {
      const asked = spawnSync("psql", ["-X", "-q", "-c", "select 1"], { env: dbEnv });
      ready = asked.status === 0 ? ready + 1 : 0;
      if (ready < 3) await new Promise((r) => setTimeout(r, 2_000));
    }
    if (ready < 3) throw new Error("the test database did not start");
    execFileSync("sh", [join(root, "scripts/db-migrate.sh"), join(root, "infra/db/migrations")], {
      ...{ env: dbEnv, stdio: "pipe", timeout: LIMIT_MS },
    });
    execFileSync("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1"], {
      env: { ...dbEnv, PGUSER: "supabase_admin" },
      input: `alter role svc_auth_app password '${authPassword}';
              alter role supabase_auth_admin password '${authDbPassword}';`,
      stdio: "pipe",
    });

    const publishableKey = `sb_publishable_${hex(12)}`;
    const [jwtSecret, legacyKid] = [hex(32), hex(8)];
    const { origin: supabase, server } = await authGateway(authPort, publishableKey);
    ending.push(
      () =>
        new Promise((done) => {
          server.close(done);
          server.closeAllConnections();
        }),
    );
    const signing = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
    const gotrue: Record<string, string> = {
      GOTRUE_DB_DRIVER: "postgres",
      GOTRUE_DB_DATABASE_URL: `postgres://supabase_auth_admin:${authDbPassword}@127.0.0.1:5432/postgres?sslmode=disable`,
      GOTRUE_JWT_SECRET: jwtSecret,
      // The ES256 key signs; the legacy secret, as a verify-only key, admits the admin token.
      GOTRUE_JWT_KEYS: JSON.stringify([
        {
          ...signing.export({ format: "jwk" }),
          ...{ kid: hex(8), alg: "ES256", use: "sig", key_ops: ["sign", "verify"] },
        },
        {
          ...{ kty: "oct", kid: legacyKid, alg: "HS256", key_ops: ["verify"] },
          k: Buffer.from(jwtSecret).toString("base64url"),
        },
      ]),
      GOTRUE_JWT_ISSUER: `${supabase}/auth/v1`,
      GOTRUE_JWT_EXP: "3600",
      GOTRUE_JWT_AUD: "authenticated",
      GOTRUE_JWT_DEFAULT_GROUP_NAME: "authenticated",
      GOTRUE_JWT_ADMIN_ROLES: "service_role",
      GOTRUE_API_HOST: "0.0.0.0",
      PORT: "9999",
      API_EXTERNAL_URL: `${supabase}/auth/v1`,
      GOTRUE_SITE_URL: ORIGIN,
      GOTRUE_DISABLE_SIGNUP: "true",
      GOTRUE_EXTERNAL_EMAIL_ENABLED: "true",
      GOTRUE_MFA_TOTP_ENROLL_ENABLED: "true",
      GOTRUE_MFA_TOTP_VERIFY_ENABLED: "true",
      GOTRUE_SECURITY_CAPTCHA_ENABLED: "true",
      GOTRUE_SECURITY_CAPTCHA_PROVIDER: "turnstile",
      GOTRUE_SECURITY_CAPTCHA_SECRET: TURNSTILE_TEST_SECRET,
      GOTRUE_SECURITY_REFRESH_TOKEN_ROTATION_ENABLED: "true",
      // Every test comes from 127.0.0.1: Supabase's own limits per IP are not what is tested.
      GOTRUE_RATE_LIMIT_TOKEN_REFRESH: "10000",
      GOTRUE_RATE_LIMIT_VERIFY: "10000",
      GOTRUE_MFA_RATE_LIMIT_CHALLENGE_AND_VERIFY: "10000",
    };
    // Every value by name, from the environment (never on the command line).
    const names = Object.keys(gotrue).flatMap((name) => ["-e", name]);
    const network = ["--network", `container:${container}`];
    execFileSync(
      "docker",
      ["run", "-d", "--rm", "--name", `${container}-auth`, ...network, ...names, AUTH_IMAGE],
      { env: { ...process.env, ...gotrue }, stdio: "pipe", timeout: LIMIT_MS },
    );
    await waitFor(`http://127.0.0.1:${authPort}/health`);

    // The portal's build, with its flag on and Turnstile's always-pass site key.
    execFileSync("pnpm", ["build:worker"], {
      cwd: app,
      stdio: "pipe",
      env: {
        ...env,
        ENVIRONMENT: "local",
        NEXT_PUBLIC_STAFF_PORTAL_ENABLED: "true",
        NEXT_PUBLIC_TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
      },
      timeout: LIMIT_MS,
    });
    const accessKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const printed = join(work, "printed.log");
    writeFileSync(printed, "");
    ending.push(
      await startWorkers({
        ...{ app, work, env, accessKey, printed },
        supabase: { origin: supabase, publishableKey },
        authDb: `postgres://svc_auth_app:${authPassword}@127.0.0.1:${dbPort}/postgres`,
        authBindings: {
          ...{ PIN_PEPPER_V1: pepper(), OTP_PEPPER: pepper(), EMAIL_HASH_KEY_V1: pepper() },
          LOG_LEVEL: "info",
        },
        gatewayBindings: {
          ALLOWED_ORIGINS: `admin_portal=${ORIGIN}`,
          TURNSTILE_SECRET_KEY: TURNSTILE_TEST_SECRET,
          LOG_LEVEL: "info",
        },
      }),
    );

    Object.assign(process.env, {
      E2E_REAL_DB_CONTAINER: container,
      E2E_REAL_AUTH_ADMIN: `http://127.0.0.1:${authPort}`,
      E2E_REAL_AUTH_TOKEN: serviceToken(jwtSecret, legacyKid),
      E2E_REAL_SUPABASE: supabase,
      E2E_REAL_SUPABASE_KEY: publishableKey,
      E2E_REAL_ACCESS_KEY: accessKey.export({ format: "pem", type: "pkcs8" }) as string,
      E2E_REAL_PRINTED: printed,
    });

    // Ready once a real person is let in end to end: password, code, then the staff check.
    const person = await seedPerson();
    const check = await call(
      "/auth/session",
      {},
      { jar: await signInByApi(person), ip: "ready", access: accessToken(person.email) },
    );
    if (check.status !== 200) {
      throw new Error(`the staff check answered ${JSON.stringify(check.body)}`);
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  return cleanup;
}
