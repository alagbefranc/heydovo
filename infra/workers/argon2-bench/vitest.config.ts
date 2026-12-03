import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // A made-up token for the tests only; staging's is set by deploy-staging.yml for the day.
      miniflare: { bindings: { BENCH_TOKEN: "test-bench-token-0123456789abcdef0123456789" } },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // The Workers runtime starts inside the first test of each file, and each request hashes three
    // times at 19 MiB: well past Vitest's 5 s default on a busy CI runner.
    testTimeout: 30_000,
    coverage: { thresholds: coverageThresholds.standard },
  },
});
