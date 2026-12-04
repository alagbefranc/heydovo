import { defineConfig } from "vitest/config";

/**
 * The store against a real Postgres (test/pg): the repository's migrations applied, connected as
 * the service's own role svc_orders_app, so RLS, constraints and locks are Postgres's own.
 * scripts/test-pg.sh starts a throwaway database and runs this; without ORDERS_TEST_DATABASE_URL
 * every test here is skipped, and says why.
 */
export default defineConfig({
  test: {
    include: ["test/pg/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    fileParallelism: false,
  },
});
