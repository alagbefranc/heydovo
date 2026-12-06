import { describe, expect, it } from "vitest";

import { formatCad, sumCents } from "../src/lib/money";

describe("money in the example order", () => {
  it("formats integer cents for each language", () => {
    expect(formatCad(3431, "en-CA")).toBe("$34.31");
    expect(formatCad(3431, "fr-CA")).toBe("34,31 $");
    expect(formatCad(250, "en-CA")).toBe("$2.50");
  });

  it("sums exactly and refuses anything that is not integer cents", () => {
    expect(sumCents([629, 479, 349, 189, 599, 799, 250, 137])).toBe(3431);
    expect(() => formatCad(34.31, "en-CA")).toThrow(RangeError);
    expect(() => sumCents([100, 0.5])).toThrow(RangeError);
    expect(() => sumCents([Number.MAX_SAFE_INTEGER + 1])).toThrow(RangeError);
  });
});
