import { dirname } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: this Worker with its real configuration against the real stack
 * (test/integration/global-setup.ts): Postgres with every migration, connected as
 * `svc_catalogue_app`, and vendor-service's real Worker behind the VENDOR_SERVICE binding,
 * connected as `svc_vendor_app`. Nothing is faked; without Docker the tests are skipped with the
 * reason. Run with `pnpm test:integration` (needs Docker; not part of `pnpm test`).
 */
export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      if (it.skip !== undefined) return { wrangler: { configPath: "./wrangler.jsonc" } };
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: { HYPERDRIVE: it.catalogueDb },
          workers: [
            {
              // The name the binding in wrangler.jsonc names; its config's local values.
              name: "heydovo-vendor-service",
              modules: true,
              scriptPath: it.vendorScript,
              // Without its folder as the root, workerd cannot load the bundle.
              modulesRoot: dirname(it.vendorScript),
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat"],
              bindings: { SERVICE_NAME: "vendor-service", ENVIRONMENT: "local", LOG_LEVEL: "info" },
              hyperdrives: { HYPERDRIVE: it.vendorDb },
              r2Buckets: ["DOCS_BUCKET"],
              // r2-backup is not part of these tests (no vendor document is uploaded here).
              serviceBindings: {
                DOCS_COPIES: () => new Response("r2-backup not running", { status: 503 }),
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
