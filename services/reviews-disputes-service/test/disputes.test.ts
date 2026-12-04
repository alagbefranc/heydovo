import { describe, expect, it } from "vitest";

import { addBusinessDays } from "../src/disputes";

/**
 * The business-day count is pure code, tested here on its own. Everything a dispute does through
 * the store (windows, evidence, the thread, the timers, the decision and its approvals) is tested
 * against the real Worker, Postgres and R2 in test/integration/disputes.test.ts (D-126 item 3).
 */

describe("SLA business days", () => {
  it("counts 3 business days, skipping the weekend", () => {
    // Wednesday noon → Monday noon; Friday → Wednesday; Saturday → Wednesday.
    expect(addBusinessDays(new Date("2026-12-02T12:00:00Z"), 3).toISOString()).toBe(
      "2026-12-07T12:00:00.000Z",
    );
    expect(addBusinessDays(new Date("2026-12-04T09:00:00Z"), 3).toISOString()).toBe(
      "2026-12-09T09:00:00.000Z",
    );
    expect(addBusinessDays(new Date("2026-12-05T09:00:00Z"), 3).toISOString()).toBe(
      "2026-12-09T09:00:00.000Z",
    );
  });
});
