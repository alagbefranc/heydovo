import { describe, expect, it } from "vitest";

import { addBusinessHours, chargebackDueAt, itemDueAt } from "../src/sla";

const at = (iso: string) => new Date(iso);
const add = (iso: string, hours: number) => addBusinessHours(at(iso), hours).toISOString();

/** Business hours: Monday to Friday, 09:00 to 17:00 in Toronto (UTC-5 in winter, UTC-4 in summer). */
describe("business hours", () => {
  it("counts inside one working day, in Toronto time", () => {
    // Wednesday 2027-01-06, 10:30 in Toronto.
    expect(add("2027-01-06T15:30:00.000Z", 4)).toBe("2027-01-06T19:30:00.000Z");
    // Wednesday 2027-07-07, 10:30 in Toronto (summer time).
    expect(add("2027-07-07T14:30:00.000Z", 4)).toBe("2027-07-07T18:30:00.000Z");
  });

  it("carries what is left of the day to the next morning", () => {
    // Wednesday 15:00: two hours that day, two the next morning.
    expect(add("2027-01-06T20:00:00.000Z", 4)).toBe("2027-01-07T16:00:00.000Z");
  });

  it("starts at the opening when it falls at night", () => {
    // Wednesday 02:00 in Toronto → 13:00 the same day; Wednesday 21:00 → Thursday 13:00.
    expect(add("2027-01-06T07:00:00.000Z", 4)).toBe("2027-01-06T18:00:00.000Z");
    expect(add("2027-01-07T02:00:00.000Z", 4)).toBe("2027-01-07T18:00:00.000Z");
  });

  it("skips the weekend", () => {
    // Friday 2027-01-08, 16:00 → one hour that day, three on Monday morning.
    expect(add("2027-01-08T21:00:00.000Z", 4)).toBe("2027-01-11T17:00:00.000Z");
    // Saturday noon → Monday 13:00.
    expect(add("2027-01-09T17:00:00.000Z", 4)).toBe("2027-01-11T18:00:00.000Z");
  });

  it("keeps the local opening time when the clocks change over the weekend", () => {
    // Friday 2027-03-12, 16:00 (UTC-5); Monday is UTC-4: 12:00 in Toronto is 16:00 UTC.
    expect(add("2027-03-12T21:00:00.000Z", 4)).toBe("2027-03-15T16:00:00.000Z");
    // Friday 2027-11-05, 16:00 (UTC-4); Monday is UTC-5.
    expect(add("2027-11-05T20:00:00.000Z", 4)).toBe("2027-11-08T17:00:00.000Z");
  });

  it("a deadline exactly at closing stays on that day", () => {
    expect(add("2027-01-06T18:00:00.000Z", 4)).toBe("2027-01-06T22:00:00.000Z");
  });
});

describe("the deadline of each kind (§18)", () => {
  const opened = at("2027-01-06T15:30:00.000Z");

  it("four business hours for the security kinds", () => {
    for (const kind of ["not_me", "sim_change", "inactive_reset", "vendor_command_lock"] as const) {
      expect(itemDueAt(kind, opened).toISOString()).toBe("2027-01-06T19:30:00.000Z");
    }
  });

  it("one business day for a photo refund", () => {
    expect(itemDueAt("photo_refund_review", opened).toISOString()).toBe("2027-01-07T15:30:00.000Z");
  });

  it("three days before Stripe's evidence deadline for a chargeback", () => {
    expect(chargebackDueAt(opened, at("2027-01-16T23:59:59.000Z")).toISOString()).toBe(
      "2027-01-13T23:59:59.000Z",
    );
  });

  it("at once when Stripe's deadline is less than three days away", () => {
    expect(chargebackDueAt(opened, at("2027-01-08T00:00:00.000Z"))).toEqual(opened);
  });
});
