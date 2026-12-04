import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

/**
 * Every Uber Direct test passes its own fake fetch. The Worker under test holds no Uber
 * credentials, and every outbound fetch from it ends at the stub below (test/worker.test.ts).
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // test/integration needs Docker and the Uber Direct test app: vitest.integration.config.ts.
    exclude: ["test/integration/**"],
    // The Workers runtime starts inside the first test of each file; slower while other packages run.
    testTimeout: 30_000,
    // Booking, cancelling and the booked fee are order state: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
