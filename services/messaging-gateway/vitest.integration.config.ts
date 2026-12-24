import { dirname } from "node:path";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import {
  FAKE_OPT_OUT_HASH_KEY,
  FAKE_OUR_NUMBER,
  FAKE_PROFILE_ID,
  FAKE_TELNYX_API_KEY,
  FAKE_TELNYX_PUBLIC_KEY,
} from "./test/fake-keys";
import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: this Worker as wrangler.jsonc configures it (its queue consumer, R2 and the
 * USER_SERVICE binding) against the real stack (test/integration/global-setup.ts): Postgres with
 * every migration as `svc_messaging_app`, and user-service's real Worker as `svc_user_app`, behind
 * the binding and consuming its own inbox. INSPECT_DB (a superuser connection) and INBOX (the
 * producer user-service will have) are for the tests only. Fake keys; no outbound fetch leaves the
 * machine. Without Docker the tests are skipped with the reason. Run with `pnpm test:integration`
 * (needs Docker; not part of `pnpm test`).
 */
const blocked = () => new Response("outbound blocked in tests", { status: 599 });

export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      const bindings = {
        TELNYX_PUBLIC_KEY: FAKE_TELNYX_PUBLIC_KEY,
        OPT_OUT_HASH_KEY: FAKE_OPT_OUT_HASH_KEY,
        TELNYX_API_KEY: FAKE_TELNYX_API_KEY,
        HEYDOVO_NUMBER_E164: FAKE_OUR_NUMBER,
        TELNYX_MESSAGING_PROFILE_ID: FAKE_PROFILE_ID,
        LOG_LEVEL: "info",
      };
      if (it.skip !== undefined) {
        // Nothing runs, but the Worker's binding must still lead somewhere.
        const miniflare = { bindings, serviceBindings: { USER_SERVICE: blocked } };
        return { wrangler: { configPath: "./wrangler.jsonc" }, miniflare };
      }
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings,
          hyperdrives: { HYPERDRIVE: it.messagingDb, INSPECT_DB: it.inspectDb },
          queueProducers: { INBOX: { queueName: "heydovo-local-messaging-gateway" } },
          outboundService: blocked,
          workers: [
            {
              // The bundle Wrangler deploys, under the name wrangler.jsonc binds. Keep the date and
              // flags equal to its own wrangler.jsonc's.
              name: "heydovo-user-service",
              modules: true,
              scriptPath: it.userScript,
              modulesRoot: dirname(it.userScript),
              compatibilityDate: "2026-11-01",
              compatibilityFlags: ["nodejs_compat"],
              bindings: { SERVICE_NAME: "user-service", ENVIRONMENT: "local", LOG_LEVEL: "info" },
              hyperdrives: { HYPERDRIVE: it.userDb },
              queueConsumers: { "heydovo-local-user-service": { maxBatchTimeout: 1 } },
              outboundService: blocked,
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
