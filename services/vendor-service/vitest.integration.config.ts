import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: this Worker with its real configuration against the real stack
 * (test/integration/global-setup.ts): Postgres with every migration, connected as
 * `svc_vendor_app`, and Supabase Auth (GoTrue) on that database. The Worker's outbound fetch does
 * only what Supabase's API gateway does in front of Auth: it takes the `/auth/v1` prefix off and
 * turns the `sb_secret_` key into the service-role token; anything else is refused. Nothing is
 * faked; without Docker the tests are skipped with the reason. `pnpm test:integration`.
 */
const SUPABASE_URL = "https://auth.supabase.test";

/**
 * The outbox publisher (D-197): a sink Worker consumes vendor-service's lane to auth-security, as wrangler.jsonc's
 * LANE_AUTH_SECURITY producer sends to it (a real Miniflare queue), and hands each message to Node,
 * which the test reads through INBOX.
 */
const inbox: unknown[] = [];
const SINK = `export default {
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
          hyperdrives: { HYPERDRIVE: it.vendorDb },
          bindings: { SUPABASE_URL, SUPABASE_SECRET_KEY: it.secretKey },
          // r2-backup is not part of these tests (no document is erased here).
          serviceBindings: {
            DOCS_COPIES: () => new Response("r2-backup not running", { status: 503 }),
            INBOX: () => Response.json(inbox),
          },
          workers: [
            {
              name: "auth-security-inbox-sink",
              modules: true,
              script: SINK,
              compatibilityDate: "2026-11-01",
              serviceBindings: {
                SINK: async (request: Request) => {
                  inbox.push(await request.json());
                  return new Response(null, { status: 204 });
                },
              },
              queueConsumers: {
                "heydovo-local-auth-security-service-from-vendor": { maxBatchTimeout: 1 },
              },
            },
          ],
          async outboundService(request: Request) {
            const url = new URL(request.url);
            if (
              url.origin !== SUPABASE_URL ||
              !url.pathname.startsWith("/auth/v1/") ||
              request.headers.get("apikey") !== it.secretKey ||
              request.headers.get("authorization") !== `Bearer ${it.secretKey}`
            ) {
              return new Response("outbound blocked in tests", { status: 599 });
            }
            const target = `${it.authOrigin}${url.pathname.slice("/auth/v1".length)}${url.search}`;
            return fetch(target, {
              method: request.method,
              headers: {
                authorization: `Bearer ${it.authToken}`,
                "content-type": request.headers.get("content-type") ?? "application/json",
              },
              ...(request.method === "GET" ? {} : { body: await request.text() }),
            });
          },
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
