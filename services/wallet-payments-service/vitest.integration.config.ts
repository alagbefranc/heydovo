import { dirname } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration (D-126): the wallet's own code against the real stack
 * (test/integration/global-setup.ts): Postgres with every migration (as `svc_wallet_app`),
 * auth-security-service's real Worker behind the wallet's real AUTH_SECURITY binding (as
 * `svc_auth_app`), vendor-service's behind its VENDOR_SERVICE binding (as `svc_vendor_app`, with
 * Supabase Auth for its owners' emails: its outbound fetch does only what Supabase's gateway does,
 * as in vendor-service's own real tests, and refuses anything else), the wallet's own bundle (WALLET_IT), and Stripe's TEST mode over the network. Nothing is faked.
 * Without Docker the tests are skipped with the reason, and without a Stripe test key the Stripe
 * suite alone (in CI they fail). Run with `pnpm test:integration` (not part of `pnpm test`).
 */
const SUPABASE_URL = "https://auth.supabase.test";

export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      if (it.skip !== undefined) {
        // Nothing runs: the other Workers are not started, so their bindings answer nothing.
        return {
          wrangler: { configPath: "./wrangler.jsonc" },
          miniflare: {
            serviceBindings: {
              AUTH_SECURITY: () => new Response("not running", { status: 503 }),
              VENDOR_SERVICE: () => new Response("not running", { status: 503 }),
            },
          },
        };
      }
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: { HYPERDRIVE: it.walletDb, SEED: it.seedDb },
          serviceBindings: {
            WALLET_IT: "heydovo-wallet-payments-service-it",
            WALLET_IT_RK: "heydovo-wallet-payments-service-it-rk",
            // Test only: the bundled wallet's vendor portal door, as api-gateway binds it.
            WALLET_PORTAL: {
              name: "heydovo-wallet-payments-service-it-rk",
              entrypoint: "VendorPortalApi",
            },
            // Test only (no wrangler.jsonc binding): resolves our pay_link as api-gateway would.
            AUTH_PAGES: { name: "heydovo-auth-security-service", entrypoint: "SecurePagesApi" },
          },
          workers: [
            {
              // The name the AUTH_SECURITY binding in wrangler.jsonc names; its local values.
              name: "heydovo-auth-security-service",
              // The bundle and its Argon2 (PIN hashing) WebAssembly module beside it.
              modules: [
                { type: "ESModule", path: it.authScript },
                ...it.authWasm.map((path) => ({ type: "CompiledWasm" as const, path })),
              ],
              modulesRoot: dirname(it.authScript),
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat"],
              bindings: {
                SERVICE_NAME: "auth-security-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "info",
                SUPABASE_URL: "http://127.0.0.1:54321",
                SUPABASE_JWKS_URL: "http://127.0.0.1:54321/auth/v1/.well-known/jwks.json",
                // Where a pay_link's token goes (the wallet mints them, D-152).
                SECURE_LINK_BASE_URL: "https://heydovo.com/l/",
              },
              hyperdrives: { HYPERDRIVE: it.authDb },
              // user-service is not part of these tests (redeeming approvals never asks it).
              serviceBindings: {
                USER_SERVICE: () => new Response("user-service not running", { status: 503 }),
              },
            },
            {
              // The name the VENDOR_SERVICE binding in wrangler.jsonc names; its local values.
              name: "heydovo-vendor-service",
              modules: true,
              scriptPath: it.vendorScript,
              modulesRoot: dirname(it.vendorScript),
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat"],
              bindings: {
                SERVICE_NAME: "vendor-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "info",
                SUPABASE_URL,
                SUPABASE_SECRET_KEY: it.supabaseKey,
              },
              hyperdrives: { HYPERDRIVE: it.vendorDb },
              // The `/auth/v1` prefix off, the `sb_secret_` key turned into the service-role token.
              outboundService: (request: Request) => {
                const url = new URL(request.url);
                if (
                  url.origin !== SUPABASE_URL ||
                  !url.pathname.startsWith("/auth/v1/") ||
                  request.method !== "GET" ||
                  request.headers.get("apikey") !== it.supabaseKey ||
                  request.headers.get("authorization") !== `Bearer ${it.supabaseKey}`
                ) {
                  return new Response("outbound blocked in tests", { status: 599 });
                }
                return fetch(
                  `${it.supabaseOrigin}${url.pathname.slice("/auth/v1".length)}${url.search}`,
                  { headers: { authorization: `Bearer ${it.supabaseToken}` } },
                );
              },
              r2Buckets: ["DOCS_BUCKET"],
              // r2-backup is not part of these tests (no vendor document is read or erased here).
              serviceBindings: {
                DOCS_COPIES: () => new Response("r2-backup not running", { status: 503 }),
              },
            },
            {
              // The wallet as Wrangler deploys it, with a made-up secret key (`sk_test_`), as `local`: refused (only staging takes one, D-140).
              name: "heydovo-wallet-payments-service-it",
              modules: true,
              scriptPath: it.walletScript,
              modulesRoot: dirname(it.walletScript),
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat"],
              bindings: {
                SERVICE_NAME: "wallet-payments-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "info",
                SECURE_PAGES_URL: "https://heydovo.com",
                VENDOR_PORTAL_URL: "https://vendors.heydovo.com",
                STRIPE_SECRET_KEY: `sk_test_${"0".repeat(24)}`,
                STRIPE_WEBHOOK_SECRET: `whsec_it${"0".repeat(24)}`,
                STRIPE_CONNECT_WEBHOOK_SECRET: `whsec_it${"1".repeat(24)}`,
              },
              hyperdrives: { HYPERDRIVE: it.walletDb },
              serviceBindings: {
                AUTH_SECURITY: { name: "heydovo-auth-security-service", entrypoint: "WalletApi" },
                VENDOR_SERVICE: { name: "heydovo-vendor-service", entrypoint: "WalletApi" },
              },
            },
            {
              // The control: the same, with a made-up restricted key (`rk_test_`): serves /health.
              name: "heydovo-wallet-payments-service-it-rk",
              modules: true,
              scriptPath: it.walletScript,
              modulesRoot: dirname(it.walletScript),
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat"],
              bindings: {
                SERVICE_NAME: "wallet-payments-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "info",
                SECURE_PAGES_URL: "https://heydovo.com",
                VENDOR_PORTAL_URL: "https://vendors.heydovo.com",
                PAYOUT_SETUP_ENABLED: "true",
                STRIPE_SECRET_KEY: `rk_test_${"0".repeat(24)}`,
                STRIPE_WEBHOOK_SECRET: `whsec_it${"0".repeat(24)}`,
                STRIPE_CONNECT_WEBHOOK_SECRET: `whsec_it${"1".repeat(24)}`,
              },
              hyperdrives: { HYPERDRIVE: it.walletDb },
              serviceBindings: {
                AUTH_SECURITY: { name: "heydovo-auth-security-service", entrypoint: "WalletApi" },
                VENDOR_SERVICE: { name: "heydovo-vendor-service", entrypoint: "WalletApi" },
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
    testTimeout: 90_000,
    hookTimeout: 300_000,
  },
});
