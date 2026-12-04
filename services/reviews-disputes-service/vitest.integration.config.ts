import { dirname, join } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: this Worker with its real configuration against the real stack
 * (test/integration/global-setup.ts): Postgres with every migration, connected as
 * `svc_reviews_app`, and r2-backup's real Worker behind the EVIDENCE_COPIES binding, sharing the
 * local `evidence` and `evidence-backup` buckets. Two bindings exist for the tests alone, to look
 * at what the Worker did: INSPECT_DB (a superuser connection) and EVIDENCE_BACKUP_INSPECT (the
 * backup bucket). Without Docker the tests are skipped with the reason. Run with
 * `pnpm test:integration` (needs Docker; not part of `pnpm test`).
 */
export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      if (it.skip !== undefined) return { wrangler: { configPath: "./wrangler.jsonc" } };
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          hyperdrives: { HYPERDRIVE: it.reviewsDb, INSPECT_DB: it.inspectDb },
          r2Buckets: {
            EVIDENCE_BUCKET: "local-evidence",
            EVIDENCE_BACKUP_INSPECT: "local-evidence-backup",
          },
          // No outbound fetch leaves the machine.
          outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
          workers: [
            {
              // The name the binding in wrangler.jsonc names. Keep the date, buckets and KV equal to
              // infra/workers/r2-backup/wrangler.jsonc's top level (its local values).
              name: "heydovo-r2-backup",
              // The entry that re-exports the bundle's handlers, then the bundle itself.
              modulesRoot: dirname(it.backupScript),
              modules: [
                { type: "ESModule", path: it.backupScript },
                { type: "ESModule", path: join(dirname(it.backupScript), "index.js") },
              ],
              compatibilityDate: "2026-11-01",
              r2Buckets: {
                DOCS: "local-docs",
                EVIDENCE: "local-evidence",
                DOCS_BACKUP: "local-docs-backup",
                EVIDENCE_BACKUP: "local-evidence-backup",
              },
              kvNamespaces: { OPS_KV: "local-ops" },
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
