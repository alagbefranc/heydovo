import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

/**
 * The tests reach no network: the vendor and delivery services are packages/sdk typed fakes, the
 * embedder a deterministic fake, and every outbound fetch from the Worker under test ends at the
 * stub below. The real vendor-service Worker and Postgres run in test/integration
 * (vitest.integration.config.ts).
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Every outbound fetch from the Worker under test ends here: nothing leaves the machine.
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
        // vendor-service does not run here: its binding (wrangler.jsonc) answers nothing over RPC,
        // so the Worker's real configuration fails closed (test/entrypoints.test.ts).
        serviceBindings: {
          VENDOR_SERVICE: () => new Response("not running in tests", { status: 503 }),
        },
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // test/integration needs Docker: vitest.integration.config.ts (`pnpm test:integration`).
    exclude: ["test/integration/**"],
    // The Workers runtime starts inside the first test of each file; slower while other packages run.
    testTimeout: 30_000,
    // Quotes (the user's own only) and erasure: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
