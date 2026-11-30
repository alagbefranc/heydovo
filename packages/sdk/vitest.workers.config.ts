import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

// The sdk's tests that need the real Workers runtime (real RPC stubs, real error serialization).
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./test/workers/wrangler.jsonc" } })],
  test: {
    ...baseTest,
    include: ["test/**/*.workers.test.ts"],
    testTimeout: 20_000,
  },
});
