import { dirname } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";
import { unstable_readConfig } from "wrangler";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: this Worker with its real configuration against the real stack
 * (test/integration/global-setup.ts): Postgres with every migration, connected as
 * `svc_catalogue_app`, and vendor-service's real Worker behind the VENDOR_SERVICE binding,
 * connected as `svc_vendor_app`. Nothing is faked; without Docker the tests are skipped with the
 * reason. Run with `pnpm test:integration` (needs Docker; not part of `pnpm test`).
 *
 * The queues are the local ones wrangler.jsonc names (Miniflare's). INBOX sends to this Worker's
 * inbox, as another service's publisher does. user-service's real Worker reads its own inbox; the
 * other consumers do not run here, so a small sink Worker reads theirs and the tests see what
 * arrived through SINK (test/integration/erasure.test.ts).
 */
const wrangler = unstable_readConfig({ config: "./wrangler.jsonc" }, { hideWarnings: true });
const USER_INBOX = "heydovo-local-user-service";
const others = ((wrangler.queues.producers ?? []) as { queue: string }[])
  .map((p) => p.queue)
  .filter((queue) => queue !== USER_INBOX);
const arrived: { queue: string; envelope: unknown }[] = [];
async function sink(request: Request): Promise<Response> {
  if (request.method === "GET") return Response.json(arrived);
  arrived.push(await request.json<(typeof arrived)[number]>());
  return new Response(null, { status: 204 });
}
const SINK_WORKER = `export default {
  async queue(batch, env) {
    for (const m of batch.messages) {
      const body = JSON.stringify({ queue: batch.queue, envelope: m.body });
      await env.SINK.fetch("http://sink/", { method: "POST", body });
      m.ack();
    }
  },
};`;

export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      if (it.skip !== undefined) return { wrangler: { configPath: "./wrangler.jsonc" } };
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // INSPECT_DB: a superuser, for the tests alone (src never reads it).
          hyperdrives: { HYPERDRIVE: it.catalogueDb, INSPECT_DB: it.inspectDb },
          queueProducers: { INBOX: { queueName: "heydovo-local-catalogue-quotes-service" } },
          serviceBindings: { SINK: sink },
          workers: [
            {
              name: "queue-sink",
              modules: true,
              script: SINK_WORKER,
              compatibilityDate: "2026-11-01",
              serviceBindings: { SINK: sink },
              queueConsumers: Object.fromEntries(others.map((q) => [q, { maxBatchTimeout: 1 }])),
            },
            {
              name: "heydovo-user-service",
              modules: true,
              scriptPath: it.userScript,
              modulesRoot: dirname(it.userScript),
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat"],
              bindings: { SERVICE_NAME: "user-service", ENVIRONMENT: "local", LOG_LEVEL: "info" },
              hyperdrives: { HYPERDRIVE: it.userDb },
              queueConsumers: { [USER_INBOX]: { maxBatchTimeout: 1 } },
            },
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
