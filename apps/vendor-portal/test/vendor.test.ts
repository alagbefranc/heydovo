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
      since: undefined,
      places: 1,
      place: undefined,
      isOwner: false,
    });
  });

  it("is told whose store it is by the Worker, never by the answer", () => {
    expect(readVendor(answer, true)?.isOwner).toBe(true);
    expect(readVendor({ ...answer, isOwner: true })?.isOwner).toBe(false);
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

  it("keeps the first location's id, zone, hours and closures, and how many there are (Home)", () => {
    const place = {
      locationId: "0190a1b2-0000-7000-8000-000000000002",
      address: { city: "Winnipeg" },
      timezone: "America/Winnipeg",
      paused: false,
      hours: [
        { weekday: 1, opens: "09:00", closes: "17:00" },
        { weekday: 9, opens: "09:00", closes: "17:00" },
        { weekday: 2, opens: "nine", closes: "17:00" },
      ],
      closures: [
        { startsAt: "2026-12-25T06:00:00Z", endsAt: "2026-12-26T06:00:00Z", reason: "Holiday" },
        { startsAt: "soon", endsAt: "2026-12-26T06:00:00Z" },
      ],
    };
    const read = readVendor({
      ...answer,
      createdAt: "2026-12-20T16:12:00Z",
      locations: [place, { ...place, locationId: "0190a1b2-0000-7000-8000-000000000003" }],
    });
    expect(read?.places).toBe(2);
    expect(read?.since).toBe("2026-12-20T16:12:00Z");
    expect(read?.place).toEqual({
      id: "0190a1b2-0000-7000-8000-000000000002",
      timezone: "America/Winnipeg",
      hours: [{ weekday: 1, opens: "09:00", closes: "17:00" }],
      closures: [{ startsAt: "2026-12-25T06:00:00Z", endsAt: "2026-12-26T06:00:00Z" }],
    });
  });

  it("has no place without a location id or a time zone this browser knows", () => {
    const location = { locationId: "a", timezone: "America/Winnipeg", hours: [], closures: [] };
    const read = (over: object) =>
      readVendor({ ...answer, locations: [{ ...location, ...over }] })?.place;
    expect(read({})).toBeDefined();
    expect(read({ locationId: undefined })).toBeUndefined();
    expect(read({ timezone: "Mars/Olympus" })).toBeUndefined();
    expect(read({ timezone: 4 })).toBeUndefined();
  });

  it("refuses an answer it cannot read (shown as 'try again', never as a blank store)", () => {
    expect(readVendor(null)).toBeUndefined();
    expect(readVendor({ ...answer, displayName: 3 })).toBeUndefined();
    expect(readVendor({ ...answer, status: "open" })).toBeUndefined();
  });
});
