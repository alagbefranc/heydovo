import { baseTest, coverageThresholds } from "@heydovo/config/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    ...baseTest,
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    environment: "node",
    coverage: { thresholds: coverageThresholds.standard },
  },
});
