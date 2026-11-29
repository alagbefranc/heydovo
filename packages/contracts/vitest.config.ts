import { baseTest } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts"],
  },
});
