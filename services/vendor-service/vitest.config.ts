import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

/**
 * Every test passes its own fakes (database, Supabase, R2, r2-backup, auth-security); a local
 * .dev.vars is never needed, and every outbound fetch of the Worker under test is blocked.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // r2-backup does not run in these tests: its binding is a stub that answers nothing over
        // RPC; the tests that need answers use fakes.
        serviceBindings: {
          DOCS_COPIES: () => new Response("not running in tests", { status: 503 }),
        },
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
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
    // Vendor access, staff phones and the approval flow: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
