import { describe, expect, it } from "vitest";

import { refusalOf } from "../src/lib/client";

describe("refusalOf: a refusal's code and the id support can find it by", () => {
  const id = "7f3c2a10-9b1e-4c57-8a40-1d2e3f4a5b6c";

  it("reads both from the error body", () => {
    expect(refusalOf({ error: { code: "UNAVAILABLE", requestId: id } })).toEqual({
      code: "UNAVAILABLE",
      requestId: id,
    });
  });

  it("reads anything it cannot parse as UNAVAILABLE with no id", () => {
    for (const body of [null, "nope", {}, { error: null }, { error: { code: 7, requestId: 7 } }]) {
      expect(refusalOf(body)).toEqual({ code: "UNAVAILABLE", requestId: undefined });
    }
  });

  it("drops an id that is not a short plain token (it is shown on the page)", () => {
    for (const requestId of ["", "a b", "<b>x</b>", "x".repeat(65)]) {
      expect(refusalOf({ error: { code: "UNAVAILABLE", requestId } }).requestId).toBeUndefined();
    }
  });
});
