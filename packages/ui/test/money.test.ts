import { describe, expect, it } from "vitest";

import { formatCad, sumCents } from "../src/money";

const NBSP = "\u00A0";

describe("formatCad", () => {
  it("formats English Canadian dollars", () => {
    expect(formatCad(1499, "en-CA")).toBe("$14.99");
    expect(formatCad(250, "en-CA")).toBe("$2.50");
    expect(formatCad(0, "en-CA")).toBe("$0.00");
    expect(formatCad(123456, "en-CA")).toBe("$1,234.56");
  });

  it("formats French Canadian dollars with a comma and the sign after (research.md §5.5)", () => {
    expect(formatCad(1499, "fr-CA")).toBe(`14,99${NBSP}$`);
    expect(formatCad(250, "fr-CA")).toBe(`2,50${NBSP}$`);
  });

  it("rejects amounts that are not integer cents", () => {
    expect(() => formatCad(14.99, "en-CA")).toThrow(RangeError);
    expect(() => formatCad(Number.NaN, "en-CA")).toThrow(RangeError);
    expect(() => formatCad(Number.MAX_SAFE_INTEGER + 1, "en-CA")).toThrow(RangeError);
  });
});

describe("sumCents", () => {
  it("adds integer cents exactly", () => {
    expect(sumCents([1499, 398, 249, 199, 396, 799, 250, 136])).toBe(3926);
    expect(sumCents([])).toBe(0);
  });

  it("rejects a fractional amount", () => {
    expect(() => sumCents([100, 0.5])).toThrow(RangeError);
  });
});
