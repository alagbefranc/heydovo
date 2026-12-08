import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";
import { unstable_readConfig } from "wrangler";

const stagingTaxTable = unstable_readConfig(
  { config: "./wrangler.jsonc", env: "staging" },
  { hideWarnings: true },
).vars["TAX_RATES_UNCONFIRMED"];
if (typeof stagingTaxTable !== "string") throw new Error("the staging block has no tax table");

// Each environment's queue producers (binding name and queue), for test/publisher.test.ts.
const producerBindings = Object.fromEntries(
  (["local", "staging"] as const).map((name) => [
    name,
    (
      unstable_readConfig(
        { config: "./wrangler.jsonc", ...(name === "staging" ? { env: "staging" } : {}) },
        { hideWarnings: true },
      ).queues.producers ?? []
    ).map((p) => ({ binding: p.binding, queue: p.queue })),
  ]),
);

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // No database here (test/pg and test/bindings have a real one): a closed local port, so
        // a developer's own local database is never swept by these tests.
        hyperdrives: { HYPERDRIVE: "postgres://nobody:none@127.0.0.1:9/none" },
        // The services themselves run in vitest.bindings.config.ts (scripts/test-pg.sh).
        serviceBindings: {
          DELIVERY: () => new Response("not running in these tests", { status: 503 }),
          AUTH: () => new Response("not running in these tests", { status: 503 }),
          VENDORS: () => new Response("not running in these tests", { status: 503 }),
          USERS: () => new Response("not running in these tests", { status: 503 }),
          CATALOGUE: () => new Response("not running in these tests", { status: 503 }),
          WALLET: () => new Response("not running in these tests", { status: 503 }),
        },
        // Test only: the staging block's tax table, so test/tax.test.ts checks it too (D-138).
        bindings: {
          STAGING_TAX_RATES: stagingTaxTable,
          // Test only: each environment's queue producer binding names (test/publisher.test.ts).
          WRANGLER_PRODUCERS: JSON.stringify(producerBindings),
        },
        // Every outbound fetch from the Worker under test ends here: nothing leaves the machine.
        outboundService: () => new Response("outbound blocked in tests", { status: 599 }),
      },
    }),
  ],
  test: {
    ...baseTest,
    // test/pg runs against a real Postgres (vitest.pg.config.ts, scripts/test-pg.sh).
    include: ["test/*.test.ts"],
    testTimeout: 30_000,
    // Order state and money: the critical floor (docs/TESTING.md).
    coverage: { thresholds: coverageThresholds.critical },
  },
});
