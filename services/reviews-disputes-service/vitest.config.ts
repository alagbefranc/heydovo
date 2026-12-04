import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // r2-backup does not run in tests: the logic tests use a fake (test/helpers.ts).
        serviceBindings: {
          EVIDENCE_COPIES: () => new Response("not running in tests", { status: 503 }),
        },
        // Every outbound fetch from the Worker under test ends here: nothing leaves the machine.
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // The real stack's tests run on their own (vitest.integration.config.ts, needs Docker).
    exclude: ["test/integration/**"],
    // The Workers runtime starts inside the first test of each file; slower while other packages run.
    testTimeout: 30_000,
    // Refund outcomes and their approvals, eligibility, erasure: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
