import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

/**
 * Every outbound fetch from the Worker under test ends at a stub: nothing leaves the machine. Email
 * and user-service are faked in the logic tests (test/helpers.ts); no real email is ever sent.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // user-service does not run in these tests: its binding is a stub that answers nothing
        // over RPC, so the real configuration fails closed; the logic tests use fakes.
        serviceBindings: {
          USER_SERVICE: () => new Response("not running in tests", { status: 503 }),
          VENDOR_SERVICE: () => new Response("not running in tests", { status: 503 }),
        },
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // The real-dependency tests need a database and the other Workers: scripts/integration.sh.
    exclude: ["test/integration/**"],
    // The Workers runtime starts inside the first test of each file; slower while other packages run.
    testTimeout: 30_000,
    // The emailed security code: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
