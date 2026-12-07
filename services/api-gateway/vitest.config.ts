import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

interface ServiceBinding {
  binding: string;
  service: string;
  entrypoint?: string;
}

/** wrangler.jsonc as JSON: line comments and trailing commas removed, strings left alone. */
function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += text.charAt(i + 1);
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
    } else if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && text.charAt(i + 1) === "/") {
      while (i < text.length && text.charAt(i) !== "\n") i += 1;
      out += "\n";
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const config = parseJsonc(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "wrangler.jsonc"), "utf8"),
) as { services?: ServiceBinding[]; env?: { staging?: { services?: ServiceBinding[] } } };
const services = config.services ?? [];
const stagingServices = config.env?.staging?.services ?? [];

/**
 * The services the gateway binds do not run in its tests: each binding declared in wrangler.jsonc
 * is replaced by a stub that answers nothing over RPC, so a call through the real config env fails
 * closed. Tests that need answers build their own env with packages/sdk fakes (test/helpers.ts).
 * The rate limiting bindings come from wrangler.jsonc; a made-up Turnstile secret is added here.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        serviceBindings: Object.fromEntries(
          services.map((service) => [
            service.binding,
            () => new Response("not running in tests", { status: 503 }),
          ]),
        ),
        bindings: { TURNSTILE_SECRET_KEY: "test-turnstile-secret-not-real" },
      },
    }),
  ],
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // The real tests have their own config (vitest.integration.config.ts, `pnpm test:integration`).
    exclude: ["test/integration/**"],
    // The Workers runtime starts inside the first test of each file; while other packages' tests
    // run in parallel (pnpm check, CI) that can take longer than Vitest's 5 s default.
    testTimeout: 20_000,
    provide: { wranglerServices: services, wranglerStagingServices: stagingServices },
    // The gateway enforces auth for every web request: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
