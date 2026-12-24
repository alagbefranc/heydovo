import { dirname } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: user-service's real Worker (its Wrangler bundle) against the real stack
 * (test/integration/global-setup.ts): Postgres with every migration, connected as `svc_user_app`.
 * The test Worker reaches it only through real service bindings: AGENT_API to its `AgentApi`
 * entrypoint, as agent-orchestrator will (D-128 item 2), ORDER_BOOKING_API to `OrderBookingApi`,
 * as order-booking-service will (D-131 item 1), and MESSAGING_API to `MessagingErasureApi`, as
 * messaging-gateway will (D-119). INSPECT_DB (a superuser connection, tests only) reads the outbox
 * and seeds what no AgentApi method writes. Without Docker the tests are skipped with the reason.
 * Run with `pnpm test:integration` (needs Docker; not part of `pnpm test`).
 */
export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      if (it.skip !== undefined) return { wrangler: { configPath: "./wrangler.jsonc" } };
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: { HYPERDRIVE: it.userDb, INSPECT_DB: it.inspectDb },
          serviceBindings: {
            AGENT_API: { name: "heydovo-user-service-bundle", entrypoint: "AgentApi" },
            ORDER_BOOKING_API: {
              name: "heydovo-user-service-bundle",
              entrypoint: "OrderBookingApi",
            },
            MESSAGING_API: {
              name: "heydovo-user-service-bundle",
              entrypoint: "MessagingErasureApi",
            },
          },
          // No outbound fetch leaves the machine.
          outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
          workers: [
            {
              // The bundle Wrangler deploys. Keep the date and flags equal to wrangler.jsonc's;
              // LOG_LEVEL is info (not its debug) to keep the run quiet. No MAPS_API_KEY: no test
              // calls Mapbox, so addAddress over the binding fails closed (UNAVAILABLE).
              name: "heydovo-user-service-bundle",
              modules: true,
              scriptPath: it.userScript,
              modulesRoot: dirname(it.userScript),
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat"],
              bindings: { SERVICE_NAME: "user-service", ENVIRONMENT: "local", LOG_LEVEL: "info" },
              hyperdrives: { HYPERDRIVE: it.userDb },
              outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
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
