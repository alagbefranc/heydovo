import { describe, expect, expectTypeOf, it } from "vitest";

import type { Output } from "../src/lib/api";

describe("Output<N> (compile-time: the contract's output types reach the pages)", () => {
  it("is the method's real output, never `never`", () => {
    expectTypeOf<Output<"startOtp">>().not.toBeNever();
    expectTypeOf<Output<"startOtp">>().toHaveProperty("challengeId").toEqualTypeOf<string>();
    expectTypeOf<Output<"freeze">["frozen"]>().toEqualTypeOf<"account" | "staff_phone">();
    expectTypeOf<Output<"getStatus">>().toHaveProperty("timeline");
    expectTypeOf<Output<"resolveLink">>().toHaveProperty("pinState");
    expect(true).toBe(true);
  });
});
