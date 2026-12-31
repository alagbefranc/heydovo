import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";
import { unstable_readConfig } from "wrangler";

import { stripeOutbound, stripeTestKey } from "../order-booking-service/test/bindings/stripe-gate";
import type { Integration } from "./test/integration/global-setup";
import { recordingIntents } from "./test/integration/stripe-cleanup";

/**
 * test/integration: this Worker with its real configuration against messaging-gateway's real
 * Worker (the relay) and a real Postgres (test/integration/global-setup.ts). Run with
 * `pnpm test:integration` (needs Docker; not part of `pnpm test`). For the live model, set
 * TELNYX_STAGING_KEY_FILE to a file holding the staging Telnyx key: it is read here, in Node,
 * and given only to the gateway Worker as its TELNYX_API_KEY secret, never printed.
 *
 * Safety (shared Telnyx account): the gateway's outbound fetch reaches only
 * POST https://api.telnyx.com/v2/ai/openai/chat/completions (inference); every other request,
 * a message send or a number lookup included, is refused here. Nothing consumes the gateway's
 * inbound queue, so a `message.send` this Worker emits is never delivered.
 */

const notRunning = (name: string) => () =>
  new Response(`${name} is not running in these tests`, { status: 503 });

/** A peer's real Worker as Wrangler bundled it (global-setup.ts), on its own database role. */
const peer = (service: string, p: { db: string; script: string }) => ({
  name: `heydovo-${service}`,
  modulesRoot: dirname(p.script),
  // The bundle and any WebAssembly beside it (auth-security's argon2).
  modules: [
    { type: "ESModule" as const, path: p.script },
    ...readdirSync(dirname(p.script))
      .filter((f) => f.endsWith(".wasm"))
      .map((f) => ({ type: "CompiledWasm" as const, path: join(dirname(p.script), f) })),
  ].map((m) => ({ ...m, contents: readFileSync(m.path) })),
  compatibilityDate: "2026-11-01",
  compatibilityFlags: ["nodejs_compat"],
  bindings: { SERVICE_NAME: service, ENVIRONMENT: "local", LOG_LEVEL: "warn" },
  hyperdrives: { HYPERDRIVE: p.db },
});

const INFERENCE = "https://api.telnyx.com/v2/ai/openai/chat/completions";

/** order-booking's unconfirmed staging tax table from its own wrangler.jsonc (D-138 item 1). */
function orderBookingTaxTable(): string {
  const value = unstable_readConfig(
    { config: "../order-booking-service/wrangler.jsonc" },
    { hideWarnings: true },
  ).vars["TAX_RATES_UNCONFIRMED"];
  if (typeof value !== "string") throw new Error("TAX_RATES_UNCONFIRMED missing");
  return value;
}

/**
 * The Uber Direct test app (UBER_DIRECT_TEST_APP_FILE: lines `NAME=value`, the owner's test-app
 * file), for delivery-service's quotes only; without it delivery-service has no Uber keys and
 * answers UNAVAILABLE. Its outbound fetch reaches only Uber's token and quote URLs, and an answer
 * that is not test mode (`live_mode` other than false) is refused.
 */
function uberTestApp(): Record<string, string> {
  const file = process.env["UBER_DIRECT_TEST_APP_FILE"];
  if (file === undefined || file === "") return {};
  const lines = readFileSync(file, "utf8").split("\n");
  const value = (name: string) =>
    lines
      .find((l) => l.startsWith(`${name}=`))
      ?.slice(name.length + 1)
      .trim();
  const out: Record<string, string> = {};
  for (const name of [
    "UBER_DIRECT_CLIENT_ID",
    "UBER_DIRECT_CLIENT_SECRET",
    "UBER_DIRECT_CUSTOMER_ID",
  ]) {
    const v = value(name);
    if (v !== undefined) out[name] = v;
  }
  return Object.keys(out).length === 3 ? out : {};
}

async function uberQuotesOnly(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const allowed =
    request.method === "POST" &&
    ((url.hostname === "auth.uber.com" && url.pathname === "/oauth/v2/token") ||
      (url.hostname === "api.uber.com" &&
        /^\/v1\/customers\/[^/]+\/delivery_quotes$/.test(url.pathname)));
  if (!allowed) return new Response("blocked in tests", { status: 599 });
  // Forwarded with a buffered body (as the inference proxy does); only a status is ever logged.
  const response = await fetch(request.url, {
    method: "POST",
    headers: request.headers,
    body: await request.text(),
    redirect: "manual",
  }).catch(() => new Response("uber unreachable", { status: 502 }));
  if (!response.ok) process.stderr.write(`[uber] HTTP ${String(response.status)}\n`);
  if (url.hostname === "api.uber.com") {
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => undefined);
    if (
      body !== null &&
      typeof body === "object" &&
      "live_mode" in body &&
      body.live_mode !== false
    )
      return new Response("not the test app", { status: 599 });
  }
  return response;
}

/**
 * Stripe for wallet-payments-service's real Worker: only the owner's test account in test mode,
 * through order-booking's gate (TEST_STRIPE_SECRET_KEY, or TEST_STRIPE_KEY_FILE locally; read here
 * in Node, never printed). Without a key the wallet reaches no Stripe and the link tests skip. The
 * PaymentIntents the run made are cancelled when it ends (global-setup.ts).
 */
const stripeKey = stripeTestKey(process.env);
const stripe = stripeKey === undefined ? undefined : stripeOutbound(stripeKey);
const blocked = () => Promise.resolve(new Response("blocked in tests", { status: 599 }));

// Test-only values in the gateway's own formats; never real.
const FAKE = {
  TELNYX_PUBLIC_KEY: "DXVQdU4IAKXSN+71gmA1dmubPloVhoqUCrKJlYeI47A=",
  OPT_OUT_HASH_KEY: "fake-opt-out-hash-key-for-agent-tests-0000",
  TELNYX_API_KEY: "KEYfakefakefakefakefakefakefake0000",
  HEYDOVO_NUMBER_E164: "+12045550100",
  TELNYX_MESSAGING_PROFILE_ID: "00000000-0000-4000-8000-0000000000aa",
};

export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      if (it.skip !== undefined) return { wrangler: { configPath: "./wrangler.jsonc" } };
      const keyFile = process.env["TELNYX_STAGING_KEY_FILE"];
      const apiKey =
        it.liveSkip === undefined && keyFile !== undefined
          ? readFileSync(keyFile, "utf8").trim()
          : FAKE.TELNYX_API_KEY;
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // STRIPE_SANDBOX: whether the wallet reaches Stripe's test mode (the link tests skip if not).
          // VAULT_ENABLED: the Vault link and offer (step 7c), as on staging.
          bindings: {
            AGENT_ENABLED: "true",
            VAULT_ENABLED: "true",
            // Trades offered, as on staging (D-177).
            BOOKINGS_ENABLED: "true",
            // The "ready for pickup" text, as on staging (D-250).
            PICKUP_READY_ENABLED: "true",
            STRIPE_SANDBOX: stripe === undefined ? "0" : "1",
          },
          // Test only: auth-security's links as its own role, to use a `pay_link` link up (D-152).
          hyperdrives: { HYPERDRIVE: it.agentDb, AUTH_DB: it.peers.auth.db },
          // Test only: the wallet as order-booking calls it, for a link whose answer was lost; and
          // vendor-service as order-booking calls it, for another booking's hold on a slot.
          serviceBindings: {
            WALLET_IT: { name: "heydovo-wallet-payments-service", entrypoint: "OrderBookingApi" },
            VENDORS_IT: { name: "heydovo-vendor-service", entrypoint: "OrderBookingApi" },
          },
          kvNamespaces: { DELIVERY_CONFIG_IT: "delivery-config" },
          // The tests' only door out: flipping the relay's kill switch in the test database, as
          // an operator would (no method flips it on by hand yet). Everything else is refused.
          outboundService: (request: Request) => {
            const url = new URL(request.url);
            if (url.hostname === "test-control.invalid" && url.pathname === "/kill-switch") {
              execFileSync("psql", ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"], {
                env: {
                  ...process.env,
                  PATH: `${it.control.bin}:${process.env["PATH"] ?? ""}`,
                  PGHOST: "127.0.0.1",
                  PGPORT: it.control.port,
                  PGUSER: "supabase_admin",
                  PGDATABASE: "postgres",
                  PGPASSWORD: it.control.password,
                  PGSSLMODE: "disable",
                },
                input:
                  "insert into messaging.relay_flags (key, at, reason) values ('kill_switch', now(), 'test') on conflict do nothing;",
                stdio: "pipe",
                timeout: 60_000,
              });
              return new Response("ok");
            }
            return new Response("blocked in tests", { status: 599 });
          },
          workers: [
            {
              ...peer("catalogue-quotes-service", it.peers.catalogue),
              serviceBindings: {
                VENDOR_SERVICE: { name: "heydovo-vendor-service", entrypoint: "CatalogueApi" },
              },
            },
            {
              ...peer("vendor-service", it.peers.vendor),
              r2Buckets: ["DOCS_BUCKET"],
              // r2-backup is not part of these tests.
              serviceBindings: { DOCS_COPIES: notRunning("r2-backup") },
            },
            {
              ...peer("order-booking-service", it.peers.orders),
              // The unconfirmed staging tax table, as its wrangler.jsonc gives it (D-138 item 1).
              bindings: {
                SERVICE_NAME: "order-booking-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "warn",
                TAX_RATES_UNCONFIRMED: orderBookingTaxTable(),
                // As staging: bookings run here (D-173 item 10, N2 refuses a booking with it off).
                BOOKINGS_LIFECYCLE_ENABLED: "true",
              },
              serviceBindings: {
                DELIVERY: "heydovo-delivery-service",
                AUTH: { name: "heydovo-auth-security-service", entrypoint: "OrderBookingApi" },
                VENDORS: { name: "heydovo-vendor-service", entrypoint: "OrderBookingApi" },
                USERS: { name: "heydovo-user-service", entrypoint: "OrderBookingApi" },
                CATALOGUE: {
                  name: "heydovo-catalogue-quotes-service",
                  entrypoint: "OrderBookingApi",
                },
                WALLET: { name: "heydovo-wallet-payments-service", entrypoint: "OrderBookingApi" },
              },
            },
            {
              // Links on our pay page (PAY_LINK_MODE=embedded, D-152), as staging after the flip.
              ...peer("wallet-payments-service", it.peers.wallet),
              bindings: {
                SERVICE_NAME: "wallet-payments-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "warn",
                PAY_LINK_MODE: "embedded",
                SECURE_PAGES_URL: "https://heydovo.test",
                VENDOR_PORTAL_URL: "https://vendors.heydovo.test",
                // Made up for this run: the Worker takes only `rk_test_`, and the gate puts the
                // test key on its calls to Stripe. No webhook is sent in these tests.
                STRIPE_SECRET_KEY: `rk_test_${"0".repeat(24)}`,
                STRIPE_WEBHOOK_SECRET: `whsec_${randomBytes(24).toString("hex")}`,
                STRIPE_CONNECT_WEBHOOK_SECRET: `whsec_${randomBytes(24).toString("hex")}`,
              },
              serviceBindings: {
                AUTH_SECURITY: { name: "heydovo-auth-security-service", entrypoint: "WalletApi" },
              },
              // Each PaymentIntent the wallet makes is recorded (its id only), so the run cancels
              // what it made when it ends (global-setup.ts, test/integration/stripe-cleanup.ts).
              outboundService:
                stripe === undefined
                  ? blocked
                  : recordingIntents(stripe, (id) => {
                      appendFileSync(it.stripeIntents, `${id}\n`);
                    }),
            },
            peer("user-service", it.peers.users),
            {
              ...peer("delivery-service", it.peers.delivery),
              bindings: {
                SERVICE_NAME: "delivery-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "warn",
                ...uberTestApp(),
                // Made up for this run: seals Uber's token in its Durable Object.
                UBER_DIRECT_TOKEN_KEY: randomBytes(32).toString("base64"),
              },
              // Shared with the test Worker's DELIVERY_CONFIG_IT, so a test seeds its settings.
              kvNamespaces: { CONFIG_KV: "delivery-config" },
              durableObjects: { UBER_TOKEN: "UberTokenObject" },
              queueProducers: {
                TO_AGENT_ORCHESTRATOR: "heydovo-it-unused-1",
                TO_ORDER_BOOKING: "heydovo-it-unused-2",
                TO_USER_SERVICE: "heydovo-it-unused-3",
              },
              outboundService: uberQuotesOnly,
            },
            {
              ...peer("auth-security-service", it.peers.auth),
              // Made-up local values (its wrangler.jsonc's and its unit tests'): no Supabase is
              // called; links are made under a test host.
              bindings: {
                SERVICE_NAME: "auth-security-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "warn",
                SUPABASE_URL: "http://127.0.0.1:54321",
                SUPABASE_JWKS_URL: "http://127.0.0.1:54321/auth/v1/.well-known/jwks.json",
                SECURE_LINK_BASE_URL: "https://heydovo.test/l/",
              },
              serviceBindings: {
                USER_SERVICE: {
                  name: "heydovo-user-service",
                  entrypoint: "AuthSecurityProfileApi",
                },
              },
            },
            {
              name: "heydovo-messaging-gateway",
              modules: true,
              scriptPath: it.gatewayScript,
              modulesRoot: dirname(it.gatewayScript),
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat"],
              bindings: {
                SERVICE_NAME: "messaging-gateway",
                ENVIRONMENT: "local",
                LOG_LEVEL: "warn",
                ...FAKE,
                TELNYX_API_KEY: apiKey,
              },
              hyperdrives: { HYPERDRIVE: it.messagingDb },
              kvNamespaces: ["OPS_KV"],
              r2Buckets: ["MEDIA_BUCKET"],
              outboundService: async (request: Request) => {
                if (
                  request.method === "POST" &&
                  request.url === INFERENCE &&
                  it.liveSkip === undefined
                ) {
                  appendFileSync(it.counter, "call\n");
                  // Forwarded with a buffered body; only the status (never a header) is logged.
                  try {
                    const response = await fetch(request.url, {
                      method: "POST",
                      headers: request.headers,
                      body: await request.text(),
                      redirect: "manual",
                    });
                    if (!response.ok)
                      process.stderr.write(`[inference] HTTP ${String(response.status)}\n`);
                    return response;
                  } catch (error) {
                    process.stderr.write(
                      `[inference] ${error instanceof Error ? error.name : "error"}\n`,
                    );
                    return new Response("inference unreachable", { status: 502 });
                  }
                }
                return new Response("blocked in tests", { status: 599 });
              },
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
    testTimeout: 180_000,
    hookTimeout: 600_000,
  },
});
