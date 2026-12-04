import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * This Worker with its real bindings (scripts/test-pg.sh): Hyperdrive to a real Postgres as
 * svc_orders_app, and the merged services it calls as their real Workers, each built from its
 * source (`wrangler build`, by scripts/test-pg.sh) and run beside it on the same database as its own
 * role: delivery-service (DELIVERY), auth-security-service (AUTH, its OrderBookingApi) and
 * vendor-service (VENDORS, its OrderBookingApi). Uber Direct is called only in Uber's sandbox, and
 * only with UBER_DIRECT_* sandbox keys in the environment; without them delivery-service holds no
 * provider, as deployed without secrets. Nothing else leaves the machine.
 */
const env = (name: string): string => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`Set ${name} (scripts/test-pg.sh)`);
  return value;
};
const uber = Object.fromEntries(
  ["UBER_DIRECT_CLIENT_ID", "UBER_DIRECT_CLIENT_SECRET", "UBER_DIRECT_CUSTOMER_ID"].flatMap((k) => {
    const v = process.env[k];
    return v === undefined ? [] : [[k, v]];
  }),
);

/** A service as `wrangler build` bundles it: its script and any WebAssembly module beside it. */
function peer(service: string, options: { db: string; bindings?: Record<string, string> }) {
  const dist = resolve(import.meta.dirname, "..", service, "dist");
  if (!existsSync(resolve(dist, "index.js"))) {
    throw new Error(`Build ${service} first (scripts/test-pg.sh does)`);
  }
  return {
    name: `heydovo-${service}`,
    modulesRoot: dist,
    modules: [
      { type: "ESModule" as const, path: resolve(dist, "index.js") },
      ...readdirSync(dist)
        .filter((f) => f.endsWith(".wasm"))
        .map((f) => ({ type: "CompiledWasm" as const, path: resolve(dist, f) })),
    ].map((m) => ({ ...m, contents: readFileSync(m.path) })),
    compatibilityDate: "2026-11-01",
    compatibilityFlags: ["nodejs_compat"],
    bindings: {
      SERVICE_NAME: service,
      ENVIRONMENT: "local",
      LOG_LEVEL: "warn",
      ...options.bindings,
    },
    hyperdrives: { HYPERDRIVE: env(options.db) },
  };
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        hyperdrives: { HYPERDRIVE: env("ORDERS_TEST_DATABASE_URL") },
        bindings: { UBER_SANDBOX: Object.keys(uber).length === 3 ? "1" : "0" },
        workers: [
          {
            ...peer("delivery-service", { db: "DELIVERY_TEST_DATABASE_URL", bindings: uber }),
            kvNamespaces: ["CONFIG_KV"],
          },
          peer("auth-security-service", {
            db: "AUTH_TEST_DATABASE_URL",
            // Made-up local values (its wrangler.jsonc's): no Supabase is called by these tests.
            bindings: {
              SUPABASE_URL: "http://127.0.0.1:54321",
              SUPABASE_JWKS_URL: "http://127.0.0.1:54321/auth/v1/.well-known/jwks.json",
              SECURE_LINK_BASE_URL: "https://heydovo.test/l/",
            },
          }),
          {
            ...peer("vendor-service", { db: "VENDOR_TEST_DATABASE_URL" }),
            r2Buckets: ["DOCS_BUCKET"],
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
    fileParallelism: false,
  },
});
