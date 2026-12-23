import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // A made-up key: the real ones are Worker secrets (docs/ENV.md).
        bindings: { PSEUDONYM_KEY_V1: "unit-test-only-pseudonym-key-number-one" },
        // Every outbound fetch from the Worker under test ends here: nothing leaves the machine.
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // The real database's tests run on their own (vitest.integration.config.ts, needs Docker).
    exclude: ["test/integration/**"],
    // The Workers runtime starts inside the first test of each file; slower while other packages run.
    testTimeout: 30_000,
    coverage: { thresholds: coverageThresholds.standard },
  },
});
