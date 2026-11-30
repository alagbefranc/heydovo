import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
    // These need the Workers runtime: vitest.workers.config.ts runs them.
    exclude: ["test/**/*.workers.test.ts"],
  },
});
