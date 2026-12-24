import { dirname } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration, PostgresOnly } from "./test/integration/global-setup";

/**
 * test/integration (D-126): delivery-service's real Worker, bundled by Wrangler, behind the
 * DELIVERY_IT binding of the test Worker, both against a real Postgres (every migration, as
 * `svc_delivery_app`) and Uber Direct's test app over the network (test/integration/global-setup.ts).
 * Nothing is faked. Without Docker or the test app's credentials the tests are skipped with the
 * reason (in CI they fail); when Uber says all couriers are busy, skipped in CI too (D-137).
 * test/integration/postgres.test.ts asks Uber nothing and needs only Docker. Run with
 * `pnpm test:integration` (not part of `pnpm test`); services/delivery-service CLAUDE.md says how
 * the credentials are given.
 */
/**
 * Every outbound request of the bundled Workers (and of their Durable Object) passes through this
 * Worker to the network unchanged: it counts Uber's token requests and records any Uber answer that
 * carries `live_mode` other than false. Read by the tests over the COUNTER binding.
 */
const COUNTER = `import { WorkerEntrypoint } from "cloudflare:workers";
let tokens = 0;
let live = 0;
export default class extends WorkerEntrypoint {
  async fetch(request) {
    if (request.url === "https://auth.uber.com/oauth/v2/token") tokens += 1;
    const response = await fetch(request);
    if (request.url.startsWith("https://api.uber.com/")) {
      const body = await response.clone().json().catch(() => undefined);
      if (body !== null && typeof body === "object" && "live_mode" in body && body.live_mode !== false) live += 1;
    }
    return response;
  }
  tokenRequests() { return tokens; }
  liveAnswers() { return live; }
}`;

export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      if (it.skip !== undefined) {
        // test/integration/postgres.test.ts still has its database when only Uber is missing.
        const db: PostgresOnly = inject("postgres");
        return {
          wrangler: { configPath: "./wrangler.jsonc" },
          miniflare: db.skip === undefined ? { hyperdrives: { HYPERDRIVE: db.url } } : {},
        };
      }
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: { HYPERDRIVE: it.deliveryDb },
          serviceBindings: {
            DELIVERY_IT: "heydovo-delivery-service-it",
            DELIVERY_IT_2: "heydovo-delivery-service-it-2",
            COUNTER: "uber-counter",
          },
          // The bundled Worker's token object, for the handlers run in the test Worker.
          durableObjects: {
            UBER_TOKEN_IT: {
              className: "UberTokenObject",
              scriptName: "heydovo-delivery-service-it",
            },
          },
          workers: [
            {
              name: "uber-counter",
              modules: true,
              script: COUNTER,
              compatibilityDate: "2026-11-01",
            },
            ...["heydovo-delivery-service-it", "heydovo-delivery-service-it-2"].map((name, i) => ({
              // Two instances of the bundled Worker; the second uses the first's token object.
              name,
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
                UBER_DIRECT_TOKEN_KEY: it.tokenKey,
                UBER_DIRECT_WEBHOOK_SIGNING_KEY: it.webhookKey,
              },
              hyperdrives: { HYPERDRIVE: it.deliveryDb },
              // The same namespace as the test Worker's (wrangler.jsonc), so a test can seed it.
              kvNamespaces: { CONFIG_KV: "local-config" },
              durableObjects: {
                UBER_TOKEN:
                  i === 0
                    ? "UberTokenObject"
                    : { className: "UberTokenObject", scriptName: "heydovo-delivery-service-it" },
              },
              queueProducers: {
                TO_AGENT_ORCHESTRATOR: "heydovo-local-agent-orchestrator",
                TO_ORDER_BOOKING: "heydovo-local-order-booking-service",
                TO_USER_SERVICE: "heydovo-local-user-service",
              },
              outboundService: "uber-counter",
            })),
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
