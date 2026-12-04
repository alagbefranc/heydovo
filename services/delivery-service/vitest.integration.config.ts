import { dirname } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration (D-126): delivery-service's real Worker, bundled by Wrangler, behind the
 * DELIVERY_IT binding of the test Worker, both against a real Postgres (every migration, as
 * `svc_delivery_app`) and Uber Direct's test app over the network (test/integration/global-setup.ts).
 * Nothing is faked. Without Docker or the test app's credentials the tests are skipped with the
 * reason. Run with `pnpm test:integration` (not part of `pnpm test`); services/delivery-service
 * CLAUDE.md says how the credentials are given.
 */
export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      if (it.skip !== undefined) return { wrangler: { configPath: "./wrangler.jsonc" } };
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: { HYPERDRIVE: it.deliveryDb },
          serviceBindings: { DELIVERY_IT: "heydovo-delivery-service-it" },
          workers: [
            {
              name: "heydovo-delivery-service-it",
              modules: true,
              scriptPath: it.deliveryScript,
              // Without its folder as the root, workerd cannot load the bundle.
              modulesRoot: dirname(it.deliveryScript),
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat"],
              bindings: {
                SERVICE_NAME: "delivery-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "info",
                UBER_DIRECT_CLIENT_ID: it.uber.clientId,
                UBER_DIRECT_CLIENT_SECRET: it.uber.clientSecret,
                UBER_DIRECT_CUSTOMER_ID: it.uber.customerId,
              },
              hyperdrives: { HYPERDRIVE: it.deliveryDb },
              // The same namespace as the test Worker's (wrangler.jsonc), so a test can seed it.
              kvNamespaces: { CONFIG_KV: "local-config" },
              queueProducers: {
                TO_AGENT_ORCHESTRATOR: "heydovo-local-agent-orchestrator",
                TO_ORDER_BOOKING: "heydovo-local-order-booking-service",
                TO_USER_SERVICE: "heydovo-local-user-service",
              },
            },
          ],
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
