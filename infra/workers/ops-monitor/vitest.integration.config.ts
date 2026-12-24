import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: this Worker with its real configuration against a real Postgres with every
 * migration (test/integration/global-setup.ts), connected as `svc_monitor_app`. One binding exists
 * for the tests alone, INSPECT_DB (a superuser connection), to write the services' outboxes.
 * Without Docker they are skipped with the reason. Run with `pnpm test:integration` (needs Docker;
 * not part of `pnpm test`).
 */
export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      if (it.skip !== undefined) return { wrangler: { configPath: "./wrangler.jsonc" } };
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: { HYPERDRIVE: it.monitorDb, INSPECT_DB: it.inspectDb },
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
