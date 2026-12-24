import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { unstable_readConfig } from "wrangler";
import { defineConfig } from "vitest/config";

import { stripeOutbound, stripeTestKey } from "./test/bindings/stripe-gate";
import { sandboxKeys, tokenClientIs } from "./test/bindings/uber-gate";

/**
 * This Worker with its real bindings (scripts/test-pg.sh): Hyperdrive to a real Postgres as
 * svc_orders_app, and the merged services it calls as their real Workers, each built from its
 * source (`wrangler build`, by scripts/test-pg.sh) and run beside it on the same database as its own
 * role: delivery-service (DELIVERY), auth-security-service (AUTH, its OrderBookingApi),
 * vendor-service (VENDORS, its OrderBookingApi), catalogue-quotes-service (CATALOGUE, its
 * OrderBookingApi), user-service (USERS, its OrderBookingApi; test
 * only: USER_AGENT, its AgentApi, through which the flows save a first name as the agent does) and
 * wallet-payments-service (WALLET, its OrderBookingApi; test only: WALLET_WEBHOOK, its Stripe
 * webhook; WALLET_DB, its outbox read as its own role; WALLET_EMBEDDED, a second wallet Worker
 * with PAY_LINK_MODE=embedded, D-152; AUTH_DB, auth-security's links as its own role). Uber Direct is called only in Uber's sandbox, and
 * only with the Test app's TEST_UBER_DIRECT_* keys in the environment; without them delivery-service holds no
 * provider, as deployed without secrets. Stripe only in the owner's test account, in test mode
 * (test/bindings/stripe-gate.ts); without a test key the wallet reaches no Stripe. Nothing else
 * leaves the machine.
 */
const env = (name: string): string => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`Set ${name} (scripts/test-pg.sh)`);
  return value;
};
/**
 * Uber is called only with the Test app's keys: both the customer id and the client id must equal
 * the Test app's (test/bindings/uber-gate.ts), checked before any request; otherwise no keys reach
 * the delivery Worker and the Uber tests are skipped; keys that are not the Test app's fail the run.
 */
const uber = sandboxKeys(process.env) ?? {};
const sandbox = Object.keys(uber).length > 0;
const testApp = uber["UBER_DIRECT_CUSTOMER_ID"];
const testClient = uber["UBER_DIRECT_CLIENT_ID"] ?? "";

/**
 * Uber's two hosts only, only with the sandbox keys; everything else is refused. Two test-only rules on the way
 * (owner, 2026-12-04): a delivery created from a test asks for Uber's robo courier, and every
 * answer must be the Test app's: `live_mode: false` (a quote carries no live_mode, so it must
 * only never say true); one that does not is refused, so its test fails.
 * Anything a test creates it cancels itself.
 */
async function uberSandbox(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (
    url.protocol !== "https:" ||
    !["auth.uber.com", "api.uber.com"].includes(url.hostname) ||
    !sandbox
  ) {
    return new Response("outbound blocked in tests", { status: 599 });
  }
  // Only the Test app's customer, whatever the delivery Worker asks.
  const customer = /\/v1\/customers\/([^/]+)/.exec(url.pathname)?.[1];
  if (customer !== undefined && decodeURIComponent(customer) !== testApp) {
    return new Response("refused in tests: not the Test app's customer", { status: 599 });
  }
  // Re-sent from Node as plain parts (the runtime's Request is not Node's).
  let body: string | null = request.method === "GET" ? null : await request.text();
  // A token is asked for only with the Test app's client id, in the form body.
  if (
    url.hostname === "auth.uber.com" &&
    (request.headers.has("authorization") || !tokenClientIs(body, testClient))
  ) {
    return new Response("refused in tests: not the Test app's client", { status: 599 });
  }
  if (request.method === "POST" && /\/v1\/customers\/[^/]+\/deliveries$/.test(url.pathname)) {
    const asked = JSON.parse(body ?? "{}") as Record<string, unknown>;
    body = JSON.stringify({
      ...asked,
      test_specifications: { robo_courier_specification: { mode: "auto" } },
    });
  }
  // The body may have been rewritten above: its length is the new body's, never the old header's.
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  // Never followed off-host (as delivery-service itself asks: redirect manual).
  const response = await fetch(url, {
    method: request.method,
    headers,
    body,
    redirect: "manual",
  });
  if (url.hostname === "api.uber.com") {
    const answer = (await response
      .clone()
      .json()
      .catch(() => undefined)) as { live_mode?: unknown } | undefined;
    // What each answer said (the endpoint's last word and live_mode only; never ids or keys).
    const audit = process.env["UBER_AUDIT_FILE"];
    if (audit !== undefined) {
      const kind = url.pathname.endsWith("/delivery_quotes")
        ? "quote"
        : url.pathname.endsWith("/cancel")
          ? "cancel"
          : url.pathname.includes("/deliveries")
            ? "delivery"
            : "other";
      appendFileSync(audit, `${kind} ${response.status} live_mode=${String(answer?.live_mode)}\n`);
    }
    // A delivery's answer must say live_mode false; a quote's carries no live_mode (Uber's
    // delivery_quote object has none), so it is held to never saying anything else.
    const delivery = /\/deliveries(\/|$)/.test(url.pathname);
    if (delivery ? answer?.live_mode !== false : (answer?.live_mode ?? false) !== false) {
      return new Response("refused in tests: an Uber answer not in test mode", { status: 599 });
    }
  }
  return response;
}

/** Stripe's test mode for the wallet Worker, only with the test key (test/bindings/stripe-gate.ts). */
const stripeKey = stripeTestKey(process.env);
const stripe = stripeKey === undefined ? undefined : stripeOutbound(stripeKey);
/** The webhook's signing secret for this run only (the tests sign Stripe's events with it). */
const webhookSecret = `whsec_${randomBytes(24).toString("hex")}`;

/** Every Worker's outbound fetches: Stripe's API through its gate, all else through Uber's. */
function outbound(request: Request): Promise<Response> {
  if (new URL(request.url).hostname === "api.stripe.com") {
    return stripe === undefined
      ? Promise.resolve(new Response("outbound blocked in tests", { status: 599 }))
      : stripe(request);
  }
  return uberSandbox(request);
}

/** wrangler.jsonc's unconfirmed tax table (D-138 item 1), as this Worker gets it locally. */
function taxTable(): string {
  const value = unstable_readConfig({ config: "./wrangler.jsonc" }, { hideWarnings: true }).vars[
    "TAX_RATES_UNCONFIRMED"
  ];
  if (typeof value !== "string") throw new Error("TAX_RATES_UNCONFIRMED missing in wrangler.jsonc");
  return value;
}

/** A service as `wrangler build` bundles it: its script and any WebAssembly module beside it. */
function peer(service: string, options: { db: string; bindings?: Record<string, string> }) {
  const dist = resolve(import.meta.dirname, "..", service, "dist");
  if (!existsSync(resolve(dist, "index.js"))) {
    throw new Error(`Build ${service} first (scripts/test-pg.sh does)`);
  }
  return {
    name: `heydovo-${service}`,
    modulesRoot: dist,
    modules: [
      { type: "ESModule" as const, path: resolve(dist, "index.js") },
      ...readdirSync(dist)
        .filter((f) => f.endsWith(".wasm"))
        .map((f) => ({ type: "CompiledWasm" as const, path: resolve(dist, f) })),
    ].map((m) => ({ ...m, contents: readFileSync(m.path) })),
    compatibilityDate: "2026-11-01",
    compatibilityFlags: ["nodejs_compat"],
    bindings: {
      SERVICE_NAME: service,
      ENVIRONMENT: "local",
      LOG_LEVEL: "warn",
      ...options.bindings,
    },
    hyperdrives: { HYPERDRIVE: env(options.db) },
    // Each Worker's own outbound fetches pass the same gate as this one's.
    outboundService: outbound,
  };
}

/** The wallet Worker on its own role and Stripe's test mode; `vars` adds to its bindings. */
const walletPeer = (vars: Record<string, string> = {}) => ({
  ...peer("wallet-payments-service", {
    db: "WALLET_TEST_DATABASE_URL",
    // A made-up restricted key (the Worker takes only `rk_test_`); Stripe gets the test
    // key from the gate above. The two webhook secrets are this run's.
    bindings: {
      SECURE_PAGES_URL: "https://heydovo.test",
      VENDOR_PORTAL_URL: "https://vendors.heydovo.test",
      STRIPE_SECRET_KEY: `rk_test_${"0".repeat(24)}`,
      STRIPE_WEBHOOK_SECRET: webhookSecret,
      STRIPE_CONNECT_WEBHOOK_SECRET: `whsec_${randomBytes(24).toString("hex")}`,
      ...vars,
    },
  }),
  serviceBindings: {
    AUTH_SECURITY: { name: "heydovo-auth-security-service", entrypoint: "WalletApi" },
  },
});

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        hyperdrives: {
          HYPERDRIVE: env("ORDERS_TEST_DATABASE_URL"),
          // Test only: the wallet's outbox, read as its own role (it has no publisher yet).
          WALLET_DB: env("WALLET_TEST_DATABASE_URL"),
          // Test only: auth-security's links, as its own role, to use up a `pay_link` link (D-152).
          AUTH_DB: env("AUTH_TEST_DATABASE_URL"),
          // Test only: vendor-service's slots, as its own role, to book a slot as its
          // `booking.confirmed` consumer does (no queue consumer is bound here) and to read it.
          VENDOR_DB: env("VENDOR_TEST_DATABASE_URL"),
        },
        // Test only: the same namespace as delivery-service's CONFIG_KV, to write its settings.
        kvNamespaces: { DELIVERY_CONFIG_KV: "delivery-config" },
        bindings: {
          UBER_SANDBOX: sandbox ? "1" : "0",
          STRIPE_SANDBOX: stripe === undefined ? "0" : "1",
          STRIPE_TEST_WEBHOOK_SECRET: webhookSecret,
        },
        serviceBindings: {
          // Test only: user-service's AgentApi, as agent-orchestrator saves a first name (D-129).
          USER_AGENT: { name: "heydovo-user-service", entrypoint: "AgentApi" },
          // Test only: the wallet's Stripe webhook (POST /webhooks/stripe), as Stripe calls it.
          WALLET_WEBHOOK: "heydovo-wallet-payments-service",
          // Test only: the wallet on our pay page (PAY_LINK_MODE=embedded, D-152).
          WALLET_EMBEDDED: {
            name: "heydovo-wallet-payments-service-embedded",
            entrypoint: "OrderBookingApi",
          },
          // This service's own bundle, reached through its doors as its callers will (D-131 item 2).
          AGENT_DOOR: { name: "heydovo-order-booking-service-bundle", entrypoint: "AgentApi" },
          MCP_DOOR: { name: "heydovo-order-booking-service-bundle", entrypoint: "McpApi" },
          SECURE_DOOR: {
            name: "heydovo-order-booking-service-bundle",
            entrypoint: "SecurePagesApi",
          },
          // api-gateway's ORDER_BOOKING_VENDOR_PORTAL (D-199).
          VENDOR_DOOR: {
            name: "heydovo-order-booking-service-bundle",
            entrypoint: "VendorPortalApi",
          },
        },
        workers: [
          {
            ...peer("delivery-service", { db: "DELIVERY_TEST_DATABASE_URL", bindings: uber }),
            // admin-service's settings, as it publishes them (test/bindings/setup.ts writes them).
            kvNamespaces: { CONFIG_KV: "delivery-config" },
          },
          peer("auth-security-service", {
            db: "AUTH_TEST_DATABASE_URL",
            // Made-up local values (its wrangler.jsonc's): no Supabase is called by these tests.
            bindings: {
              SUPABASE_URL: "http://127.0.0.1:54321",
              SUPABASE_JWKS_URL: "http://127.0.0.1:54321/auth/v1/.well-known/jwks.json",
              SECURE_LINK_BASE_URL: "https://heydovo.test/l/",
            },
          }),
          {
            ...peer("vendor-service", { db: "VENDOR_TEST_DATABASE_URL" }),
            r2Buckets: ["DOCS_BUCKET"],
          },
          {
            ...peer("catalogue-quotes-service", { db: "CATALOGUE_TEST_DATABASE_URL" }),
            serviceBindings: {
              VENDOR_SERVICE: { name: "heydovo-vendor-service", entrypoint: "CatalogueApi" },
            },
          },
          // No MAPS_API_KEY: nothing here geocodes (addAddress would answer UNAVAILABLE).
          peer("user-service", { db: "USER_TEST_DATABASE_URL" }),
          walletPeer(),
          {
            // The same wallet with links on our pay page (D-152), for the LINK_EXPIRED flow.
            ...walletPeer({ PAY_LINK_MODE: "embedded" }),
            name: "heydovo-wallet-payments-service-embedded",
          },
          {
            // This Worker as `wrangler build` bundles it, on the same database and peers.
            ...peer("order-booking-service", {
              db: "ORDERS_TEST_DATABASE_URL",
              // The unconfirmed staging tax table, as wrangler.jsonc gives it (D-138 item 1).
              bindings: {
                TAX_RATES_UNCONFIRMED: taxTable(),
                // Made up for this run: the hand-over needs one (D-127 item 5).
                PICKUP_ATTEMPT_KEY: randomBytes(24).toString("hex"),
                // As staging: with it off no booking can be drafted (D-173, follow-up N2).
                BOOKINGS_LIFECYCLE_ENABLED: "true",
              },
            }),
            name: "heydovo-order-booking-service-bundle",
            kvNamespaces: { OPS_KV: "local-ops" },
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
        ],
        outboundService: outbound,
      },
    }),
  ],
  test: {
    include: ["test/bindings/**/*.test.ts"],
    setupFiles: ["test/bindings/setup.ts"],
    testTimeout: 30_000,
    fileParallelism: false,
  },
});
