import { defineConfig } from "@playwright/test";

import base from "./playwright.config";

/**
 * e2e/vault-closed.spec.ts against the Worker build with the Vault page off, the default
 * (src/lib/vault-page.ts; D-156 owner amendment 2026-12-07, item 4). The usual server
 * (`e2e:serve`) turns it on, so this one serves the build `e2e:serve` already made, without the
 * `--var`: run `pnpm test:e2e` first (CI does), or `pnpm build:worker` with e2e:serve's variables.
 * The same six projects as the main suite.
 */
/** Must match the port in package.json's `e2e:serve:vault-off`. */
const PORT = 8797;
const baseURL = `http://127.0.0.1:${String(PORT)}`;

export default defineConfig({
  ...base,
  testMatch: "vault-closed.spec.ts",
  // Its own folder: every run empties its outputDir first, so a shared one would lose the main
  // suite's failures before CI uploads them.
  outputDir: "test-results/vault-off",
  use: { ...base.use, baseURL },
  webServer: {
    // A package script with literal arguments (scripts/check-bindings.mjs reads them).
    command: "pnpm e2e:serve:vault-off",
    url: `${baseURL}/l/healthcheck-not-a-token`,
    reuseExistingServer: !process.env["CI"],
    timeout: 120_000,
  },
});
