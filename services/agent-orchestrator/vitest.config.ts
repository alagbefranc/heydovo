import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

/**
 * Unit and Worker tests on workerd with this Worker's real configuration. Nothing here calls the
 * model: the relay is messaging-gateway's real Worker, reached only by test/integration
 * (vitest.integration.config.ts). Every outbound fetch from the Worker under test ends at a stub.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: { AGENT_ENABLED: "true" },
        // The relay is not running in these tests: a call to it fails closed (UNAVAILABLE).
        // The other services are not running either: every call fails closed (UNAVAILABLE). The
        // real ones are in test/integration. HYPERDRIVE points at a closed local port: logging fails
        // and the turn still answers.
        serviceBindings: {
          MESSAGING_GATEWAY: () => new Response("relay not running in unit tests", { status: 503 }),
          CATALOGUE: () => new Response("not running in unit tests", { status: 503 }),
          ORDER_BOOKING: () => new Response("not running in unit tests", { status: 503 }),
          USER_SERVICE: () => new Response("not running in unit tests", { status: 503 }),
          AUTH_SECURITY: () => new Response("not running in unit tests", { status: 503 }),
          VENDOR_SERVICE: () => new Response("not running in unit tests", { status: 503 }),
          DELIVERY: () => new Response("not running in unit tests", { status: 503 }),
          WALLET: () => new Response("not running in unit tests", { status: 503 }),
        },
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/*.test.ts"],
    testTimeout: 30_000,
    // The confirmation guard and the reply filter: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
