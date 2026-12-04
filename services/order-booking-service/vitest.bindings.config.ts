import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * This Worker with its real bindings (scripts/test-pg.sh): Hyperdrive to a real Postgres as
 * svc_orders_app, and DELIVERY bound to the real delivery-service Worker, built from its source
 * (`wrangler build`, by scripts/test-pg.sh) and run beside it on the same database as svc_delivery_app. Its Uber Direct calls go only
 * to Uber's sandbox, and only with UBER_DIRECT_* sandbox keys in the environment; without them
 * delivery-service holds no provider, as deployed without secrets. Nothing else leaves the machine.
 */
const orders = process.env["ORDERS_TEST_DATABASE_URL"];
const delivery = process.env["DELIVERY_TEST_DATABASE_URL"];
if (orders === undefined || delivery === undefined) {
  throw new Error(
    "Set ORDERS_TEST_DATABASE_URL and DELIVERY_TEST_DATABASE_URL (scripts/test-pg.sh)",
  );
}
// delivery-service as `wrangler build` bundles it (scripts/test-pg.sh builds it first).
const bundle = resolve(import.meta.dirname, "../delivery-service/dist/index.js");
if (!existsSync(bundle)) {
  throw new Error("Build delivery-service first (scripts/test-pg.sh does)");
}
const uber = Object.fromEntries(
  ["UBER_DIRECT_CLIENT_ID", "UBER_DIRECT_CLIENT_SECRET", "UBER_DIRECT_CUSTOMER_ID"].flatMap((k) => {
    const v = process.env[k];
    return v === undefined ? [] : [[k, v]];
  }),
);

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        hyperdrives: { HYPERDRIVE: orders },
        bindings: { UBER_SANDBOX: Object.keys(uber).length === 3 ? "1" : "0" },
        workers: [
          {
            name: "heydovo-delivery-service",
            // The bundle as one module script (its Node imports are the runtime's, nodejs_compat).
            modules: true,
            script: readFileSync(bundle, "utf8"),
            compatibilityDate: "2026-11-01",
            compatibilityFlags: ["nodejs_compat"],
            bindings: {
              SERVICE_NAME: "delivery-service",
              ENVIRONMENT: "local",
              LOG_LEVEL: "warn",
              ...uber,
            },
            hyperdrives: { HYPERDRIVE: delivery },
            kvNamespaces: ["CONFIG_KV"],
          },
        ],
        outboundService: (request: Request) =>
          /(^|\.)uber\.com$/.test(new URL(request.url).hostname) && Object.keys(uber).length === 3
            ? fetch(request)
            : new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    include: ["test/bindings/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
