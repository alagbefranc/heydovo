import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

/**
 * The tests that must run alone (test/isolated): the argon2id reference vectors, up to 256 MiB and
 * seconds of CPU each. `pnpm test` runs them after the main suite, one file at a time, so this
 * package's peak memory and CPU stay low while other packages' tests run.
 */
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  test: {
    ...baseTest,
    include: ["test/isolated/**/*.test.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 120_000,
  },
});
