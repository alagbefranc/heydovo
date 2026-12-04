import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import type { Integration } from "./test/integration/global-setup";

/**
 * test/integration: a test Worker (the runner) calls this service's real Worker, bundled by
 * Wrangler (test/integration/global-setup.ts), through a real service binding to its AgentApi
 * entrypoint, as agent-orchestrator will (D-128 item 2). The service connects to a real Postgres
 * with every migration as `svc_auth_app`. INSPECT_DB, a superuser connection, exists for the test
 * Worker alone, to look at rows and seed what AgentApi cannot make. Without Docker the tests are
 * skipped with the reason. Run with `pnpm test:integration` (needs Docker; not part of `pnpm test`).
 */
const COMPATIBILITY_DATE = "2026-11-01";

export default defineConfig({
  plugins: [
    cloudflareTest(({ inject }) => {
      const it: Integration = inject("integration");
      const runner = {
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: ["nodejs_compat"],
      };
      if (it.skip !== undefined) return { miniflare: runner };
      return {
        miniflare: {
          ...runner,
          hyperdrives: { INSPECT_DB: it.inspectDb },
          // The one binding agent-orchestrator gets (infra/bindings/allow-list.json).
          serviceBindings: {
            AGENT_API: { name: "heydovo-auth-security-service", entrypoint: "AgentApi" },
          },
          // No outbound fetch leaves the machine.
          outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
          workers: [
            {
              // wrangler.jsonc's name, date and flags; its local variables, plus a made-up link
              // base (no real host) so links are made. No pepper: nothing here hashes a PIN.
              name: "heydovo-auth-security-service",
              modulesRoot: it.authRoot,
              modules: it.authModules,
              compatibilityDate: COMPATIBILITY_DATE,
              compatibilityFlags: ["nodejs_compat"],
              bindings: {
                SERVICE_NAME: "auth-security-service",
                ENVIRONMENT: "local",
                LOG_LEVEL: "info",
                SUPABASE_URL: "http://127.0.0.1:54321",
                SUPABASE_JWKS_URL: "http://127.0.0.1:54321/auth/v1/.well-known/jwks.json",
                SECURE_LINK_BASE_URL: "https://links.example.test/l/",
              },
              hyperdrives: { HYPERDRIVE: it.authDb },
              // user-service is not needed by AgentApi's methods; its binding answers nothing.
              serviceBindings: {
                USER_SERVICE: () => new Response("user-service not running", { status: 503 }),
              },
              outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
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
    hookTimeout: 600_000,
  },
});
