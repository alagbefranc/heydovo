import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import { FAKE_MAPS_API_KEY } from "./test/fake-token";

/**
 * A local .dev.vars may hold a real Mapbox token (gitignored): the tests replace it with an obvious
 * fake, and every geocoding test passes its own fake fetch (test/no-network.test.ts proves the
 * suite makes no real call to api.mapbox.com).
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: { MAPS_API_KEY: FAKE_MAPS_API_KEY },
        // Every outbound fetch from the Worker under test ends here: nothing leaves the machine.
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    exclude: ["test/integration/**"],
    // The Workers runtime starts inside the first test of each file; slower while other packages run.
    testTimeout: 30_000,
    // Consent, the verified condition and erasure: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
