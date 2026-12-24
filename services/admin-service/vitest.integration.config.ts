import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: this Worker with its real configuration against the real stack
 * (test/integration/global-setup.ts): Postgres with every migration, connected as
 * `svc_admin_app`, and the local CONFIG_KV. Bindings for the tests alone: INSPECT_DB
 * (a superuser connection, to look at what the Worker did) and a producer on each queue it consumes. Without Docker the tests are skipped
 * with the reason. Run with `pnpm test:integration` (needs Docker; not part of `pnpm test`).
 */
export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      if (it.skip !== undefined) return { wrangler: { configPath: "./wrangler.jsonc" } };
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: { HYPERDRIVE: it.adminDb, INSPECT_DB: it.inspectDb },
          // The other end of the queues wrangler.jsonc consumes, for the tests to send on.
          queueProducers: {
            INBOX: { queueName: "heydovo-local-admin-service" },
            FROM_AUTH_SECURITY: { queueName: "heydovo-local-admin-service-from-auth-security" },
            FROM_WALLET: { queueName: "heydovo-local-admin-service-from-wallet" },
          },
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
    testTimeout: 60_000,
    hookTimeout: 300_000,
  },
});
