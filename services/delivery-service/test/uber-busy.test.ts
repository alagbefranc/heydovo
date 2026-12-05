import { describe, expect, it } from "vitest";

import { couriersBusy } from "./integration/uber-busy";

describe("couriersBusy: Uber's own 'all couriers are busy' answer, and nothing else (D-137)", () => {
  it("is true only for address_undeliverable_limited_couriers", () => {
    expect(couriersBusy({ kind: "error", code: "address_undeliverable_limited_couriers" })).toBe(
      true,
    );
  });
  it("is false for a quote, any other error, or an unreadable body", () => {
    expect(couriersBusy({ kind: "delivery_quote", fee: 1355 })).toBe(false);
    expect(couriersBusy({ kind: "error", code: "address_undeliverable" })).toBe(false);
    expect(couriersBusy({ kind: "error", code: "unauthorized" })).toBe(false);
    expect(couriersBusy(null)).toBe(false);
    expect(couriersBusy("address_undeliverable_limited_couriers")).toBe(false);
  });
});
