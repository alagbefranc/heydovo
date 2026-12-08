import { describe, expect, it } from "vitest";

import { readVendor } from "../src/lib/vendor";

describe("readVendor: the landing page's part of getVendor's answer", () => {
  const answer = {
    vendorId: "0190a1b2-0000-7000-8000-000000000001",
    kind: "product",
    legalName: "Real Store Inc.",
    displayName: "Real Store",
    status: "approved",
    categories: ["groceries"],
    locations: [{ address: { city: "Winnipeg" }, paused: false }],
  };

  it("keeps the name, the status, the kind and the first location's city and pause", () => {
    expect(readVendor(answer)).toEqual({
      name: "Real Store",
      status: "approved",
      kind: "product",
      city: "Winnipeg",
      paused: false,
      hasHours: false,
      categories: ["groceries"],
    });
  });

  it("keeps the categories (they say which portal the store gets), only strings", () => {
    expect(readVendor({ ...answer, categories: ["restaurant", 4] })?.categories).toEqual([
      "restaurant",
    ]);
    expect(readVendor({ ...answer, categories: undefined })?.categories).toEqual([]);
  });

  it("knows when the first location has opening hours (Get started's step 2)", () => {
    const hours = [{ weekday: 1, opens: "09:00", closes: "17:00" }];
    const withHours = { ...answer, locations: [{ ...answer.locations[0], hours }] };
    expect(readVendor(withHours)?.hasHours).toBe(true);
  });

  it("works with no location", () => {
    expect(readVendor({ ...answer, locations: [] })).toMatchObject({
      city: undefined,
      paused: false,
      hasHours: false,
    });
  });

  it("refuses an answer it cannot read (shown as 'try again', never as a blank store)", () => {
    expect(readVendor(null)).toBeUndefined();
    expect(readVendor({ ...answer, displayName: 3 })).toBeUndefined();
    expect(readVendor({ ...answer, status: "open" })).toBeUndefined();
  });
});
