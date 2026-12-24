import { describe, expect, it } from "vitest";

import { walletPaymentsMethods } from "../src";

/**
 * A refund says which payment it gives back (D-223; the owner, 2026-12-24): an order's own refund
 * and its courier extra's carry the same reason, and without this the second one read as a repeat
 * of the first and moved nothing.
 */
const { input, errors } = walletPaymentsMethods.refund;

const refund = {
  refType: "order",
  refId: "01920000-0000-7000-8000-000000000001",
  amountCents: 700,
  reasonKind: "delivery_failed",
  reason: "the courier never came",
  idempotencyKey: "01920000-0000-7000-8000-0000000000aa",
} as const;

describe("which payment a refund gives back", () => {
  it("is optional: every refund sent today still reads the same", () => {
    expect(input.parse(refund)).toEqual(refund);
  });

  it.each(["order", "delivery_extra"] as const)("an order's %s", (part) => {
    expect(input.parse({ ...refund, part })).toEqual({ ...refund, part });
  });

  it("a booking's final extra, never an order's", () => {
    expect(input.safeParse({ ...refund, part: "final_extra" }).success).toBe(false);
    expect(input.safeParse({ ...refund, refType: "booking", part: "final_extra" }).success).toBe(
      true,
    );
  });

  it("nothing else", () => {
    expect(input.safeParse({ ...refund, part: "tip" }).success).toBe(false);
    expect(input.safeParse({ ...refund, part: null }).success).toBe(false);
  });

  it("a second refund that is not the first one asked again is refused, never answered with it", () => {
    expect(errors).toContain("CONFLICT");
  });
});
