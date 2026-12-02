import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // The Workers runtime starts inside the first test of each file; while other packages' tests
    // run in parallel (pnpm check, CI) that can take longer than Vitest's 5 s default.
    testTimeout: 20_000,
    // auth-security proves sessions and links: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
