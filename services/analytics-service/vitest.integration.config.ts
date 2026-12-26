import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: this Worker with its real configuration against a real Postgres with every
 * migration (test/integration/global-setup.ts), connected as `svc_analytics_app` under RLS, reading
 * its two local queues. Bindings for the tests alone: INSPECT_DB (a superuser connection), to look
 * at what the Worker stored and to empty the tables between runs; a producer on each queue it
 * consumes; and SINK, what reached user-service's inbox. Without Docker the tests are skipped with
 * the reason. Run with `pnpm test:integration` (needs Docker; not part of `pnpm test`).
 */

/** What reached user-service's inbox: a Worker of its own reads that queue and hands it over. */
const arrived: unknown[] = [];
const sink = async (request: Request): Promise<Response> => {
  if (request.method === "GET") return Response.json(arrived);
  arrived.push(await request.json());
  return new Response(null, { status: 204 });
};
const SINK_WORKER = `export default {
  async queue(batch, env) {
    for (const m of batch.messages) {
      await env.SINK.fetch("http://sink/", { method: "POST", body: JSON.stringify(m.body) });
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
          bindings: { PSEUDONYM_KEY_V1: "integration-test-only-pseudonym-key-one" },
          hyperdrives: { HYPERDRIVE: it.analyticsDb, INSPECT_DB: it.inspectDb },
          queueProducers: {
            INBOX: { queueName: "heydovo-local-analytics-service" },
            FROM_WALLET: { queueName: "heydovo-local-analytics-service-from-wallet" },
          },
          serviceBindings: { SINK: sink },
          workers: [
            {
              name: "user-service-inbox",
              modules: true,
              script: SINK_WORKER,
              compatibilityDate: "2026-11-01",
              serviceBindings: { SINK: sink },
              queueConsumers: { "heydovo-local-user-service": { maxBatchTimeout: 1 } },
            },
          ],
          // No outbound fetch leaves the machine.
          outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
        },
      };
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/integration/**/*.test.ts"],
    globalSetup: ["./test/integration/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
