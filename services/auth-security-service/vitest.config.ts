import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

/**
 * The SHA-256 of the argon2 `.wasm` Wrangler bundles (the file `@phi-ag/argon2/argon2.wasm`
 * resolves to), computed here in Node because the Workers test runtime cannot read a binary file;
 * test/argon2.test.ts compares it with the committed argon2.wasm.sha256 (D-082 item 2).
 */
const wasmPath = createRequire(import.meta.url).resolve("@phi-ag/argon2/argon2.wasm");
const wasmSha256 = createHash("sha256").update(readFileSync(wasmPath)).digest("hex");

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // user-service does not run in these tests: its binding (wrangler.jsonc, D-104 item 3) is a
        // stub that answers nothing over RPC, so the real configuration fails closed; the tests
        // that need answers use fakes.
        serviceBindings: {
          USER_SERVICE: () => new Response("not running in tests", { status: 503 }),
          // messaging-gateway likewise (D-142 item 1): a stub, so no code is ever texted here.
          MESSAGING_CODE: () => new Response("not running in tests", { status: 503 }),
        },
        bindings: {
          // Made up for the tests only (never a real pepper): the Worker's real configuration
          // with one pepper, so the PIN methods are reachable in test/entrypoints.test.ts.
          PIN_PEPPER_V1: "test-pepper-not-real-0123456789abcdefghijklmnop",
          TEST_ARGON2_WASM_SHA256: wasmSha256,
        },
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // test/isolated runs alone, after this suite (vitest.isolated.config.ts); test/integration needs
    // Docker (vitest.integration.config.ts, `pnpm test:integration`).
    exclude: ["test/isolated/**", "test/integration/**"],
    // The Workers runtime starts inside the first test of each file; while other packages' tests
    // run in parallel (pnpm check, CI) that can take longer than Vitest's 5 s default.
    testTimeout: 30_000,
    // auth-security proves sessions and links: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
