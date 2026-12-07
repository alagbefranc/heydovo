import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { unstable_readConfig } from "wrangler";
import { defineConfig } from "vitest/config";

import { withoutCredentials } from "./test/integration/global-setup";
import type { Integration } from "./test/integration/global-setup";
import { MADE_UP } from "./test/integration/made-up";
import { blocked, gatewayOutbound, siteverify, stripeOutbound } from "./test/integration/outbound";

/**
 * test/integration (D-126, D-157): a test Worker sends a page's requests over HTTP to the gateway's
 * real Worker, bundled by Wrangler (test/integration/global-setup.ts), which calls auth-security's,
 * wallet-payments-service's and user-service's real Workers over the service bindings wrangler.jsonc
 * declares, each on its own role against one real Postgres. Turnstile runs in its test mode through
 * Cloudflare's real siteverify; the wallet reaches Stripe's test mode (api.stripe.com only) only
 * when a test key is set. Run with `pnpm test:integration` (needs Docker; not part of `pnpm test`).
 */

/** Every line the Workers printed, so a test can check no secret reached a log. */
let printed = "";
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
  const decoder = new TextDecoder();
  stream.write = (chunk: unknown, ...rest: unknown[]) => {
    printed += typeof chunk === "string" ? chunk : decoder.decode(chunk as Uint8Array);
    return write(chunk, ...rest);
  };
}

const notRunning = () => new Response("service not running in these tests", { status: 503 });

/** Cloudflare's dummy Turnstile secrets: siteverify passes every token, or refuses every token. */
const TURNSTILE_PASSES = "1x0000000000000000000000000000000AA";
const TURNSTILE_REFUSES = "2x0000000000000000000000000000000AA";

interface WorkerConfig {
  name: string;
  compatibility_date: string;
  compatibility_flags: string[];
  vars: Record<string, unknown>;
  services?: { binding: string; service: string; entrypoint?: string }[];
  ratelimits?: { name: string; namespace_id: string; simple: { limit: number; period: 10 | 60 } }[];
}
/** A Worker's wrangler.jsonc, as Wrangler reads it (top level: local). */
const configOf = (path: string): WorkerConfig =>
  unstable_readConfig({ config: path }, { hideWarnings: true }) as unknown as WorkerConfig;
const gateway = configOf("./wrangler.jsonc");
const authConfig = configOf("../auth-security-service/wrangler.jsonc");
const walletConfig = configOf("../wallet-payments-service/wrangler.jsonc");
const userConfig = configOf("../user-service/wrangler.jsonc");
/** The Workers that run, by the service name the gateway's wrangler.jsonc binds. */
const RUNNING = new Set([authConfig.name, walletConfig.name, userConfig.name]);
/** Each Worker runs on its own compatibility date and flags, as deployed. */
const compatibility = (config: WorkerConfig) => ({
  compatibilityDate: config.compatibility_date,
  compatibilityFlags: config.compatibility_flags,
});

export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      const runner = compatibility(gateway);
      if (it.skip !== undefined) return { miniflare: runner };

      /** psql inside the container as the superuser: the test Worker's seeding (test only). */
      const run = promisify(execFile);
      const db = async (request: Request): Promise<Response> => {
        const { sql, vars } = await request.json<{
          sql: string;
          vars?: Record<string, string>;
        }>();
        const args = ["exec", "-i", "-e", "PGPASSWORD", "-e", "PGHOST=127.0.0.1", it.container];
        args.push("psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-U", "supabase_admin");
        args.push("-d", "postgres");
        for (const [name, value] of Object.entries(vars ?? {})) args.push("-v", `${name}=${value}`);
        const child = run("docker", args, {
          env: { ...withoutCredentials(), PGPASSWORD: it.superPassword },
          timeout: 60_000,
        });
        child.child.stdin?.end(sql);
        try {
          return Response.json({ out: (await child).stdout });
        } catch (error) {
          const stderr = (error as { stderr?: unknown }).stderr;
          return new Response(typeof stderr === "string" ? stderr : "psql failed", { status: 500 });
        }
      };

      const withStripe = it.stripe.skip === undefined;
      /**
       * The gateway as wrangler.jsonc declares it locally: its variables, its rate limits, the
       * three running Workers on its real bindings, and every other service it binds answering 503
       * (none of their routes is called). A Turnstile dummy secret, which only a local gateway
       * accepts.
       */
      const gatewayWorker = (name: string, turnstileSecret: string) => ({
        name,
        modules: [{ type: "ESModule" as const, path: join(it.gatewayRoot, "index.js") }],
        modulesRoot: it.gatewayRoot,
        ...compatibility(gateway),
        bindings: {
          ...Object.fromEntries(
            Object.entries(gateway.vars).map(([key, value]) => [key, String(value)]),
          ),
          TURNSTILE_SECRET_KEY: turnstileSecret,
        },
        ratelimits: Object.fromEntries(
          (gateway.ratelimits ?? []).map((r) => [
            r.name,
            { namespace_id: r.namespace_id, simple: r.simple },
          ]),
        ),
        serviceBindings: Object.fromEntries(
          (gateway.services ?? []).map((s) => [
            s.binding,
            RUNNING.has(s.service)
              ? {
                  name: s.service,
                  ...(s.entrypoint === undefined ? {} : { entrypoint: s.entrypoint }),
                }
              : notRunning,
          ]),
        ),
        outboundService: gatewayOutbound,
      });
      /** The same gateway, with the dummy secret siteverify refuses every token for. */
      const REFUSING = `${gateway.name}-turnstile-refuses`;

      return {
        miniflare: {
          ...runner,
          serviceBindings: {
            // A page's requests, by HTTP only.
            GATEWAY: { name: gateway.name },
            GATEWAY_TURNSTILE_REFUSES: { name: REFUSING },
            // What the gateway is not: the callers that make the links a page is opened with,
            // each on the entrypoint that caller binds (infra/bindings/allow-list.json).
            AUTH_AGENT: { name: authConfig.name, entrypoint: "AgentApi" },
            AUTH_ORDERS: { name: authConfig.name, entrypoint: "OrderBookingApi" },
            WALLET_AGENT: { name: walletConfig.name, entrypoint: "AgentApi" },
            // Stripe's signed events reach the wallet's webhook (its default export).
            WALLET_HTTP: { name: walletConfig.name },
            DB: db,
            CAPTURE: () => Response.json({ printed, siteverify }),
          },
          workers: [
            gatewayWorker(gateway.name, TURNSTILE_PASSES),
            gatewayWorker(REFUSING, TURNSTILE_REFUSES),
            {
              // wrangler.jsonc's name and its local variables, plus a made-up link base, PIN
              // pepper, OTP pepper, email key and passkey host (test only). user-service's real
              // Worker for the phone (the weak-PIN rule); no code is texted (MESSAGING_CODE 503).
              name: authConfig.name,
              modulesRoot: it.authRoot,
              modules: it.authModules,
              ...compatibility(authConfig),
              bindings: {
                SERVICE_NAME: "auth-security-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "info",
                SUPABASE_URL: "http://127.0.0.1:54321",
                SUPABASE_JWKS_URL: "http://127.0.0.1:54321/auth/v1/.well-known/jwks.json",
                SECURE_LINK_BASE_URL: "https://links.example.test/l/",
                OTP_PEPPER: MADE_UP.otpPepper,
                PIN_PEPPER_V1: MADE_UP.pinPepper,
                EMAIL_HASH_KEY_V1: MADE_UP.emailHashKey,
                WEBAUTHN_ORIGIN: "https://links.example.test",
                WEBAUTHN_RP_ID: "links.example.test",
              },
              hyperdrives: { HYPERDRIVE: it.authDb },
              serviceBindings: {
                USER_SERVICE: {
                  name: userConfig.name,
                  entrypoint: "AuthSecurityProfileApi",
                },
                MESSAGING_CODE: notRunning,
              },
              outboundService: blocked,
            },
            {
              // The wallet as Wrangler deploys it. With a Stripe test key: as staging, the one
              // environment that takes a secret test key (D-140), so its Stripe calls reach test
              // mode. Without one: as local, with a made-up restricted key and no way out, for the
              // tests that never reach Stripe. Made-up webhook secrets (test only). With the key,
              // its outbound reaches api.stripe.com and nothing else.
              name: walletConfig.name,
              modules: true,
              scriptPath: join(it.walletRoot, "index.js"),
              modulesRoot: it.walletRoot,
              ...compatibility(walletConfig),
              bindings: {
                SERVICE_NAME: "wallet-payments-service",
                ENVIRONMENT: withStripe ? "staging" : "local",
                LOG_LEVEL: "info",
                SECURE_PAGES_URL: "https://heydovo.com",
                VENDOR_PORTAL_URL: "https://vendors.heydovo.com",
                STRIPE_SECRET_KEY:
                  it.stripe.skip === undefined ? it.stripe.key : `rk_test_${"0".repeat(24)}`,
                STRIPE_WEBHOOK_SECRET: MADE_UP.stripeWebhookSecret,
                STRIPE_CONNECT_WEBHOOK_SECRET: MADE_UP.stripeConnectWebhookSecret,
              },
              hyperdrives: { HYPERDRIVE: it.walletDb },
              serviceBindings: {
                AUTH_SECURITY: { name: authConfig.name, entrypoint: "WalletApi" },
              },
              outboundService: withStripe ? stripeOutbound : blocked,
            },
            {
              name: userConfig.name,
              modules: [{ type: "ESModule" as const, path: join(it.userRoot, "index.js") }],
              modulesRoot: it.userRoot,
              ...compatibility(userConfig),
              bindings: { SERVICE_NAME: "user-service", ENVIRONMENT: "local", LOG_LEVEL: "info" },
              hyperdrives: { HYPERDRIVE: it.userDb },
              outboundService: blocked,
            },
          ],
        },
      };
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/integration/**/*.test.ts"],
    globalSetup: ["./test/integration/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 600_000,
  },
});
