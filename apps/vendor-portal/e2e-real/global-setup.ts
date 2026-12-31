import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type Server, createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { REAL_PORT, signInByApi } from "./stack";
import { seedVendorPerson } from "./db";

/**
 * The real stack for e2e-real (D-126, no fakes):
 * - a throwaway Supabase Postgres in Docker (the image scripts/db-test.sh pins), every migration
 *   applied by scripts/db-migrate.sh, passwords set on the runtime roles the Workers use;
 * - Supabase Auth itself (GoTrue, pinned by digest as services/vendor-service's integration suite
 *   pins it) on that database, signing with an ES256 key (as staging's project, D-082), with
 *   Turnstile as its captcha (Cloudflare's always-pass test secret) and TOTP MFA on;
 * - in front of it, what Supabase's API gateway does and only that: `/auth/v1/*` to GoTrue, and an
 *   `apikey` header required (the publishable key). A small Node server here;
 * - api-gateway, auth-security-service, vendor-service, order-booking-service and
 *   wallet-payments-service as their real Workers, each under its own `wrangler dev` from its own folder and committed config, beside
 *   this app's real Worker build; they bind through Wrangler's local dev registry. No Cloudflare credential reaches a child.
 * The browser loads Cloudflare's real Turnstile widget with the always-pass site key.
 * Without Docker every test is skipped with the reason (E2E_REAL_SKIP); in CI that is an error.
 */

const PG_IMAGE =
  "supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92";
// Supabase Auth v2.198.0, the digest services/vendor-service/test/integration pins.
const AUTH_IMAGE =
  "supabase/gotrue:v2.198.0@sha256:ba8c0c82c574756c835c696df2a2c698020cc408a42034013d3712e34de7964d";
const here = dirname(fileURLToPath(import.meta.url));
const app = resolve(here, "..");
const root = resolve(app, "../..");
const LIMIT_MS = 600_000;
const hex = (bytes: number) => randomBytes(bytes).toString("hex");
// Cloudflare's published Turnstile test secret ("always passes"), not a credential; GoTrue here
// is a throwaway local server.
// nosemgrep: generic.secrets.security.detected-generic-secret.detected-generic-secret
const TURNSTILE_TEST_SECRET = "1x0000000000000000000000000000000AA";
// Cloudflare's published always-fail test secret, not a credential: every token is refused (H2).
// nosemgrep: generic.secrets.security.detected-generic-secret.detected-generic-secret
const TURNSTILE_FAIL_SECRET = "2x0000000000000000000000000000000AA";

/** A service-role JWT (HS256, the legacy secret) for GoTrue's admin API, as Supabase's gateway sends. */
function serviceToken(secret: string, kid: string): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = part({ alg: "HS256", typ: "JWT", kid });
  const body = part({
    role: "service_role",
    iss: "supabase",
    exp: Math.floor(Date.now() / 1000) + 7200,
  });
  const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

/**
 * Supabase's API gateway, for `/auth/v1` only: requires the publishable key or the secret key
 * (except on the public signing keys, which Supabase serves to anyone), strips the prefix, and
 * swaps the `sb_secret_` key for a service-role token, as Supabase does (vendor-service's `apply`
 * writes the new owner's `app_metadata` with it, D-023).
 */
function authGateway(
  target: string,
  publishableKey: string,
  secret: { key: string; token: () => string },
): Promise<{ server: Server; origin: string }> {
  const upstream = new URL(target);
  const server = createServer((req, res) => {
    const url = req.url ?? "/";
    const open = url === "/auth/v1/.well-known/jwks.json";
    const isSecret = req.headers["apikey"] === secret.key;
    if (
      !url.startsWith("/auth/v1/") ||
      (!open && !isSecret && req.headers["apikey"] !== publishableKey)
    ) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end('{"message":"Invalid API key"}');
      return;
    }
    const headers = { ...req.headers, host: upstream.host };
    Reflect.deleteProperty(headers, "apikey");
    if (isSecret) headers.authorization = `Bearer ${secret.token()}`;
    const out = httpRequest(
      {
        host: upstream.hostname,
        port: upstream.port,
        path: url.slice("/auth/v1".length),
        method: req.method,
        headers,
      },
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
  return new Promise((resolveServer) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolveServer({ server, origin: `http://127.0.0.1:${String(port)}` });
    });
  });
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
  throw new Error(`${url} did not start`);
}

export default async function setup(): Promise<() => Promise<void>> {
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    if (process.env["CI"] !== undefined) throw new Error("Docker is not available in CI");
    process.env["E2E_REAL_SKIP"] = "Docker is not available on this machine";
    return () => Promise.resolve();
  }
  const container = `heydovo-vendor-portal-e2e-${hex(4)}`;
  const auth = `${container}-auth`;
  const refuse = `${container}-refuse`;
  const work = mkdtempSync(join(tmpdir(), "vendor-portal-e2e-"));
  const children: ChildProcess[] = [];
  let gateway: Server | undefined;
  const cleanup = (): Promise<void> => {
    for (const child of children) {
      if (child.pid === undefined) continue;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // already gone
      }
    }
    spawnSync("docker", ["rm", "-f", auth, refuse, container], { stdio: "ignore" });
    rmSync(work, { recursive: true, force: true });
    return new Promise((r) => {
      if (gateway === undefined) r();
      else
        gateway.close(() => {
          r();
        });
    });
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
        "-p",
        "127.0.0.1::9999",
        "-p",
        "127.0.0.1::9998",
        PG_IMAGE,
      ],
      { env: { ...process.env, POSTGRES_PASSWORD: password }, stdio: "pipe", timeout: LIMIT_MS },
    );
    const portOf = (p: string): string => {
      const port = execFileSync("docker", ["port", container, `${p}/tcp`], { encoding: "utf8" })
        .trim()
        .split("\n")[0]
        ?.split(":")
        .pop();
      if (port === undefined || port === "") throw new Error(`no port for ${p}`);
      return port;
    };
    const port = portOf("5432");
    const authPort = portOf("9999");
    const refusePort = portOf("9998");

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
    const authSvcPassword = hex(16);
    const vendorPassword = hex(16);
    const ordersPassword = hex(16);
    const walletPassword = hex(16);
    const cataloguePassword = hex(16);
    const authDbPassword = hex(16);
    execFileSync("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1"], {
      env: { ...env, PGUSER: "supabase_admin" },
      input: `alter role svc_auth_app password '${authSvcPassword}';
              alter role svc_vendor_app password '${vendorPassword}';
              alter role svc_orders_app password '${ordersPassword}';
              alter role svc_wallet_app password '${walletPassword}';
              alter role svc_catalogue_app password '${cataloguePassword}';
              alter role supabase_auth_admin password '${authDbPassword}';`,
      stdio: "pipe",
    });
    // The emails Supabase Auth would send (D-203): its Send Email hook calls this function instead
    // of a mail server, so sign-up's real 6-digit code can be read by the tests (e2e-real/db.ts).
    execFileSync("psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1"], {
      env: { ...env, PGUSER: "supabase_admin" },
      input: `create table public.e2e_sent_emails
                (id bigserial primary key, email text not null, kind text not null, token text not null);
              create function public.e2e_catch_email(event jsonb) returns jsonb
                language plpgsql security definer set search_path = '' as $$
              begin
                insert into public.e2e_sent_emails (email, kind, token)
                  values (event->'user'->>'email', event->'email_data'->>'email_action_type',
                          event->'email_data'->>'token');
                return '{}'::jsonb;
              end $$;
              revoke execute on function public.e2e_catch_email(jsonb) from public;
              grant execute on function public.e2e_catch_email(jsonb) to supabase_auth_admin;`,
      stdio: "pipe",
    });
    const db = (role: string, pass: string) =>
      `postgres://${role}:${pass}@127.0.0.1:${port}/postgres`;

    // Supabase Auth, signing with its own ES256 key (made here, thrown away with the container).
    const publishableKey = `sb_publishable_${hex(12)}`;
    const secretKey = `sb_secret_${hex(16)}`;
    const jwtSecret = hex(32);
    const legacyKid = hex(8);
    const { origin: supabaseOrigin, server } = await authGateway(
      `http://127.0.0.1:${authPort}`,
      publishableKey,
      { key: secretKey, token: () => serviceToken(jwtSecret, legacyKid) },
    );
    gateway = server;
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = {
      ...privateKey.export({ format: "jwk" }),
      kid: hex(8),
      alg: "ES256",
      use: "sig",
      key_ops: ["sign", "verify"],
    };
    const gotrue: Record<string, string> = {
      GOTRUE_DB_DRIVER: "postgres",
      GOTRUE_DB_DATABASE_URL: `postgres://supabase_auth_admin:${authDbPassword}@127.0.0.1:5432/postgres?sslmode=disable`,
      GOTRUE_JWT_SECRET: jwtSecret,
      // The ES256 key signs; the legacy secret, as a verify-only key, admits the admin token.
      GOTRUE_JWT_KEYS: JSON.stringify([
        jwk,
        {
          kty: "oct",
          k: Buffer.from(jwtSecret).toString("base64url"),
          kid: legacyKid,
          alg: "HS256",
          key_ops: ["verify"],
        },
      ]),
      GOTRUE_JWT_ISSUER: `${supabaseOrigin}/auth/v1`,
      GOTRUE_JWT_EXP: "3600",
      GOTRUE_JWT_AUD: "authenticated",
      // As Supabase's hosted Auth: a signed-in person's token carries role "authenticated".
      GOTRUE_JWT_DEFAULT_GROUP_NAME: "authenticated",
      GOTRUE_JWT_ADMIN_ROLES: "service_role",
      GOTRUE_API_HOST: "0.0.0.0",
      PORT: "9999",
      API_EXTERNAL_URL: `${supabaseOrigin}/auth/v1`,
      GOTRUE_SITE_URL: `http://localhost:${String(REAL_PORT)}`,
      // Sign-up as the staging project has it (D-203): on, the address confirmed by a 6-digit
      // emailed code, 12 characters at least; the email goes to the hook above.
      GOTRUE_DISABLE_SIGNUP: "false",
      GOTRUE_EXTERNAL_EMAIL_ENABLED: "true",
      GOTRUE_MAILER_AUTOCONFIRM: "false",
      GOTRUE_PASSWORD_MIN_LENGTH: "12",
      GOTRUE_HOOK_SEND_EMAIL_ENABLED: "true",
      GOTRUE_HOOK_SEND_EMAIL_URI: "pg-functions://postgres/public/e2e_catch_email",
      GOTRUE_RATE_LIMIT_EMAIL_SENT: "10000",
      // One email per address every 2 seconds (60 by default), so "Send a new code" really
      // sends one in a test; a second ask inside the window is still answered "sent".
      GOTRUE_SMTP_MAX_FREQUENCY: "2s",
      GOTRUE_MFA_TOTP_ENROLL_ENABLED: "true",
      GOTRUE_MFA_TOTP_VERIFY_ENABLED: "true",
      GOTRUE_SECURITY_CAPTCHA_ENABLED: "true",
      GOTRUE_SECURITY_CAPTCHA_PROVIDER: "turnstile",
      GOTRUE_SECURITY_CAPTCHA_SECRET: TURNSTILE_TEST_SECRET,
      GOTRUE_SECURITY_REFRESH_TOKEN_ROTATION_ENABLED: "true",
      // Every test signs in from 127.0.0.1: the per-IP limits would trip, not what is tested.
      GOTRUE_RATE_LIMIT_TOKEN_REFRESH: "10000",
      GOTRUE_RATE_LIMIT_VERIFY: "10000",
      GOTRUE_MFA_RATE_LIMIT_CHALLENGE_AND_VERIFY: "10000",
    };
    execFileSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        auth,
        "--network",
        `container:${container}`,
        // Every value by name, from the environment (never on the command line).
        ...Object.keys(gotrue).flatMap((name) => ["-e", name]),
        AUTH_IMAGE,
      ],
      { env: { ...process.env, ...gotrue }, stdio: "pipe", timeout: LIMIT_MS },
    );
    await waitFor(`http://127.0.0.1:${authPort}/health`);
    // The same Auth on the same database, with the always-fail captcha secret: proof that
    // Supabase Auth itself refuses a sign-in whose Turnstile check fails (review H2).
    const refusing = {
      ...gotrue,
      PORT: "9998",
      GOTRUE_SECURITY_CAPTCHA_SECRET: TURNSTILE_FAIL_SECRET,
    };
    execFileSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        refuse,
        "--network",
        `container:${container}`,
        ...Object.keys(refusing).flatMap((name) => ["-e", name]),
        AUTH_IMAGE,
      ],
      { env: { ...process.env, ...refusing }, stdio: "pipe", timeout: LIMIT_MS },
    );
    await waitFor(`http://127.0.0.1:${refusePort}/health`);
    process.env["E2E_REAL_AUTH_REFUSING"] = `http://127.0.0.1:${refusePort}`;
    process.env["E2E_REAL_DB_CONTAINER"] = container;
    process.env["E2E_REAL_AUTH_ADMIN"] = `http://127.0.0.1:${authPort}`;
    process.env["E2E_REAL_AUTH_TOKEN"] = serviceToken(jwtSecret, legacyKid);
    process.env["E2E_REAL_SUPABASE"] = supabaseOrigin;
    process.env["E2E_REAL_SUPABASE_KEY"] = publishableKey;

    // The Workers, each from its own folder and committed config; only what differs comes from
    // here (the database by Hyperdrive's local variable, test values in an env file).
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
          .map(([k, v]) => `${k}=${v}\n`)
          .join(""),
        { mode: 0o600 },
      );
      return path;
    };
    const supabase = {
      SUPABASE_URL: supabaseOrigin,
      SUPABASE_PUBLISHABLE_KEY: publishableKey,
    };
    const services: [string, number, Record<string, string>, string | undefined][] = [
      [
        "api-gateway",
        REAL_PORT + 1,
        {
          ALLOWED_ORIGINS: `vendor_portal=${origin}`,
          TURNSTILE_SECRET_KEY: TURNSTILE_TEST_SECRET,
          LOG_LEVEL: "info",
        },
        undefined,
      ],
      [
        "auth-security-service",
        REAL_PORT + 2,
        {
          ...supabase,
          SUPABASE_JWKS_URL: `${supabaseOrigin}/auth/v1/.well-known/jwks.json`,
          PIN_PEPPER_V1: pepper(),
          OTP_PEPPER: pepper(),
          EMAIL_HASH_KEY_V1: pepper(),
          LOG_LEVEL: "info",
        },
        db("svc_auth_app", authSvcPassword),
      ],
      [
        "vendor-service",
        REAL_PORT + 3,
        // apply writes the new owner's app_metadata through Supabase Auth's admin API (D-023).
        { LOG_LEVEL: "info", SUPABASE_URL: supabaseOrigin, SUPABASE_SECRET_KEY: secretKey },
        db("svc_vendor_app", vendorPassword),
      ],
      [
        // The Orders page (D-198): the list and the vendor actions. Its peers delivery and
        // catalogue are not started: a courier it cannot book is left for the sweep (src/vendor.ts).
        // A seeded order has no hold in the wallet, so its money steps stay pending (src/settle.ts).
        "order-booking-service",
        REAL_PORT + 4,
        { LOG_LEVEL: "info", PICKUP_ATTEMPT_KEY: hex(32) },
        db("svc_orders_app", ordersPassword),
      ],
      [
        // Home's week (D-207): getVendorEarnings reads Postgres only. The Stripe values are made up,
        // of the shape the Worker checks at start: a press on "Continue to Stripe" (D-255), and
        // where the set-up of a store with an account stands (D-256), are the only things that ask
        // Stripe, which knows no such key.
        "wallet-payments-service",
        REAL_PORT + 5,
        {
          LOG_LEVEL: "info",
          STRIPE_SECRET_KEY: `rk_test_${hex(12)}`,
          STRIPE_WEBHOOK_SECRET: `whsec_${hex(12)}`,
          STRIPE_CONNECT_WEBHOOK_SECRET: `whsec_${hex(12)}`,
        },
        db("svc_wallet_app", walletPassword),
      ],
      [
        // Products, Menu and Services (D-210): its own bucket and Cloudflare Images are wrangler's
        // local ones, so a photo is really stored, resized and read back.
        "catalogue-quotes-service",
        REAL_PORT + 6,
        { LOG_LEVEL: "info" },
        db("svc_catalogue_app", cataloguePassword),
      ],
    ];
    for (const [service, servicePort, values, database] of services) {
      const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
      if (database !== undefined) {
        childEnv["CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE"] = database;
      }
      // Each service's own `dev` script (as secure-pages' real suite). The standalone pnpm build
      // (@pnpm/exe) takes `--env-file` as its own option: run this suite with the JS pnpm.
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
          { env: childEnv, stdio: log, detached: true },
        ),
      );
    }

    // This app's Worker build, with Turnstile's always-pass site key.
    execFileSync("pnpm", ["build:worker"], {
      cwd: app,
      stdio: "pipe",
      env: {
        ...baseEnv,
        ENVIRONMENT: "local",
        NEXT_PUBLIC_TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
        // The Orders page's flag (D-198), the catalogue's (D-210), "Add many at once"'s (D-224) and
        // Earnings' (D-228), on for the tests.
        NEXT_PUBLIC_VP_ORDERS_ENABLED: "true",
        NEXT_PUBLIC_VP_CATALOGUE_ENABLED: "true",
        NEXT_PUBLIC_VP_IMPORT_ENABLED: "true",
        NEXT_PUBLIC_VP_EARNINGS_ENABLED: "true",
        // The bank page's (D-255), which also opens "Confirm it's you".
        NEXT_PUBLIC_VP_PAYOUTS_ENABLED: "true",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      timeout: LIMIT_MS,
    });
    children.push(
      // `pnpm e2e:real:serve` (port 8790 = REAL_PORT), plus the env file.
      spawn("pnpm", ["e2e:real:serve", "--env-file", envFile("vendor-portal", supabase)], {
        cwd: app,
        env: baseEnv,
        stdio: log,
        detached: true,
      }),
    );

    // Ready once a real person signs in end to end and the landing read answers (every Worker up
    // and bound): password, code, then getVendor through the gateway.
    const deadline = Date.now() + 240_000;
    const person = await seedVendorPerson({ storeName: "Readiness Store" });
    for (;;) {
      if (children.some((child) => child.exitCode !== null)) {
        throw new Error("a wrangler dev session exited; run with E2E_REAL_LOG=1");
      }
      const answer = await signInByApi(origin, person).then(
        async (cookie) => {
          const res = await fetch(`${origin}/api/vendor-service/getVendor`, {
            method: "POST",
            headers: { origin, cookie, "content-type": "application/json" },
            body: "{}",
            signal: AbortSignal.timeout(20_000),
          });
          return `${String(res.status)} ${await res.text()}`;
        },
        (error: unknown) => String(error),
      );
      if (answer.includes("Readiness Store")) break;
      if (Date.now() > deadline)
        throw new Error(`the stack did not start (last: ${answer.slice(0, 300)})`);
      await new Promise((r) => setTimeout(r, 3_000));
    }
    process.env["E2E_REAL_BASE_URL"] = origin;
  } catch (error) {
    await cleanup();
    throw error;
  }
  return cleanup;
}
