import { describe, expect, it } from "vitest";

import { LEGAL_VERSION, legalVersionProblem } from "../src/config/legal";

describe("LEGAL_VERSION (docs/overnight D12)", () => {
  it("is never an invented version while the legal text is under review", () => {
    expect(LEGAL_VERSION).toBe("pending");
  });
  it("refuses a production build while the version is pending, draft or empty", () => {
    for (const v of ["pending", "Draft", " "])
      expect(legalVersionProblem("production", v)).toBeDefined();
    expect(legalVersionProblem("production", "x".repeat(21))).toBeDefined();
  });
  it("lets local and staging builds record `pending`, and production an approved version", () => {
    expect(legalVersionProblem("local", "pending")).toBeUndefined();
    expect(legalVersionProblem("staging", "pending")).toBeUndefined();
    expect(legalVersionProblem("production", "2027-01-15")).toBeUndefined();
  });
});
