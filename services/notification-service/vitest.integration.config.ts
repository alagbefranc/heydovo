import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

/**
 * The real-dependency tests (test/integration), run by scripts/integration.sh, which starts the
 * database and builds the other Workers: this Worker as configured in wrangler.jsonc, its database
 * a real Postgres with every migration (as svc_notify_app), and vendor-service and user-service as
 * real Workers from their own bundles, each on its own role, behind the service bindings
 * wrangler.jsonc declares. Email Service is Miniflare's local one (nothing is delivered); any
 * other outbound fetch is blocked. Without the script's variables it refuses to start.
 */

function need(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(
      `${name} is missing: run sh services/notification-service/scripts/integration.sh`,
    );
  }
  return value;
}

const peer = (name: string, scriptPath: string, service: string, db: string) => ({
  name,
  modules: true,
  scriptPath,
  compatibilityDate: "2026-11-01",
  compatibilityFlags: ["nodejs_compat"],
  bindings: { SERVICE_NAME: service, ENVIRONMENT: "local", LOG_LEVEL: "error" },
  hyperdrives: { HYPERDRIVE: db },
});

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        hyperdrives: { HYPERDRIVE: need("NOTIFY_DB_URL") },
        // The flag is on here: these tests exercise the alert path end to end.
        // A made-up hash key, never a real one.
        bindings: {
          NEW_ORDER_ALERTS: "on",
          LOG_LEVEL: "error",
          ADMIN_DB_URL: need("ADMIN_DB_URL"),
          EMAIL_HASH_KEY_V1: "a-made-up-email-hash-key-for-integration-v1-0000",
          // The queue Email Service's event subscription would deliver to (a made-up local name).
          EMAIL_EVENTS_QUEUE: "heydovo-local-email-events",
        },
        workers: [
          {
            ...peer(
              "heydovo-vendor-service",
              need("VENDOR_BUNDLE"),
              "vendor-service",
              need("VENDOR_DB_URL"),
            ),
            r2Buckets: ["DOCS_BUCKET"],
            serviceBindings: {
              DOCS_COPIES: () => new Response("r2-backup is not running here", { status: 503 }),
            },
          },
          peer("heydovo-user-service", need("USER_BUNDLE"), "user-service", need("USER_DB_URL")),
        ],
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/integration/**/*.int.test.ts"],
    testTimeout: 60_000,
    // One database: files run one after another.
    fileParallelism: false,
  },
});
