import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: this Worker with its real configuration against a real Postgres with every
 * migration (test/integration/global-setup.ts), connected as `svc_analytics_app` under RLS. One
 * binding exists for the tests alone, INSPECT_DB (a superuser connection), to look at what the
 * Worker stored and to empty the tables between runs. No queue is bound yet (CLAUDE.md, Open
 * items): the tests hand messages to the real `queue` handler. Without Docker they are skipped with
 * the reason. Run with `pnpm test:integration` (needs Docker; not part of `pnpm test`).
 */
export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      if (it.skip !== undefined) return { wrangler: { configPath: "./wrangler.jsonc" } };
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: { PSEUDONYM_KEY_V1: "integration-test-only-pseudonym-key-one" },
          hyperdrives: { HYPERDRIVE: it.analyticsDb, INSPECT_DB: it.inspectDb },
          // No outbound fetch leaves the machine.
          outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
        },
      };
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/integration/**/*.test.ts"],
    globalSetup: ["./test/integration/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
