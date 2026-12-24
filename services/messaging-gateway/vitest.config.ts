import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

import {
  FAKE_OPT_OUT_HASH_KEY,
  FAKE_OUR_NUMBER,
  FAKE_PROFILE_ID,
  FAKE_TELNYX_API_KEY,
  FAKE_TELNYX_PUBLIC_KEY,
} from "./test/fake-keys";

/** Fake keys only (test/fake-keys.ts); every outbound fetch from the Worker under test ends at a stub. */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TELNYX_PUBLIC_KEY: FAKE_TELNYX_PUBLIC_KEY,
          OPT_OUT_HASH_KEY: FAKE_OPT_OUT_HASH_KEY,
          TELNYX_API_KEY: FAKE_TELNYX_API_KEY,
          HEYDOVO_NUMBER_E164: FAKE_OUR_NUMBER,
          TELNYX_MESSAGING_PROFILE_ID: FAKE_PROFILE_ID,
        },
        // user-service does not run in these tests: its binding answers nothing over RPC, so the
        // real configuration fails closed. test/integration runs its real Worker.
        serviceBindings: {
          USER_SERVICE: () => new Response("not running in unit tests", { status: 503 }),
        },
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    exclude: ["test/integration/**"],
    testTimeout: 30_000,
    // The webhook's signature check and the opt-out record: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
