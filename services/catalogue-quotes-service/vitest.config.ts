import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

/**
 * The tests reach no network: the vendor and delivery services are packages/sdk typed fakes, the
 * embedder a deterministic fake, and every outbound fetch from the Worker under test ends at the
 * stub below.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Every outbound fetch from the Worker under test ends here: nothing leaves the machine.
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // The Workers runtime starts inside the first test of each file; slower while other packages run.
    testTimeout: 30_000,
    // Quotes (the user's own only) and erasure: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
