import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import {
  FAKE_CONNECT_WEBHOOK_SECRET,
  FAKE_STRIPE_SECRET_KEY,
  FAKE_WEBHOOK_SECRET,
} from "./test/fake-keys";

/**
 * A local .dev.vars may hold a real Stripe test key (gitignored, never read here): the tests
 * replace every Stripe value with an obvious fake, every Stripe call in the tests goes through a
 * fake fetch, and every outbound fetch of the Worker under test ends at a stub (test/no-network).
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // auth-security and vendor-service do not run in these tests: each binding is a stub that
        // answers nothing over RPC, so the real configuration fails closed; the tests that need
        // answers use fakes.
        serviceBindings: {
          AUTH_SECURITY: () => new Response("not running in tests", { status: 503 }),
          VENDOR_SERVICE: () => new Response("not running in tests", { status: 503 }),
        },
        bindings: {
          STRIPE_SECRET_KEY: FAKE_STRIPE_SECRET_KEY,
          STRIPE_WEBHOOK_SECRET: FAKE_WEBHOOK_SECRET,
          STRIPE_CONNECT_WEBHOOK_SECRET: FAKE_CONNECT_WEBHOOK_SECRET,
        },
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // test/integration needs Docker and a Stripe test key: vitest.integration.config.ts.
    exclude: ["test/integration/**"],
    // The Workers runtime starts inside the first test of each file; slower while other packages run.
    testTimeout: 30_000,
    // The only service that moves money: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
