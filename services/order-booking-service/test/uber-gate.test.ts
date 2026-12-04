import { describe, expect, it } from "vitest";

import { sandboxKeys, tokenClientIs } from "./bindings/uber-gate";

// Made-up ids: the gate's logic only, never Uber's.
const test = {
  TEST_UBER_DIRECT_CUSTOMER_ID: "cust-test",
  TEST_UBER_DIRECT_CLIENT_ID: "client-test",
  TEST_UBER_DIRECT_CLIENT_SECRET: "made-up-secret",
  TEST_UBER_DIRECT_EXPECTED_CUSTOMER_ID: "cust-test",
  TEST_UBER_DIRECT_EXPECTED_CLIENT_ID: "client-test",
};

describe("the Uber Test app gate (D-127 item 1)", () => {
  it("hands the keys over when both ids are the Test app's", () => {
    expect(sandboxKeys(test)).toEqual({
      UBER_DIRECT_CUSTOMER_ID: "cust-test",
      UBER_DIRECT_CLIENT_ID: "client-test",
      UBER_DIRECT_CLIENT_SECRET: "made-up-secret",
    });
  });

  it("skips only when no key is given at all", () => {
    expect(sandboxKeys({})).toBeUndefined();
    expect(
      sandboxKeys({ TEST_UBER_DIRECT_CUSTOMER_ID: "", TEST_UBER_DIRECT_CLIENT_ID: "" }),
    ).toBeUndefined();
  });

  it("fails, naming no value, when some keys are given but not all", () => {
    for (const name of [
      "TEST_UBER_DIRECT_CUSTOMER_ID",
      "TEST_UBER_DIRECT_CLIENT_ID",
      "TEST_UBER_DIRECT_CLIENT_SECRET",
    ]) {
      for (const missing of [undefined, ""]) {
        expect(() => sandboxKeys({ ...test, [name]: missing })).toThrow(
          /^Uber keys refused: TEST_UBER_DIRECT_\* given only in part$/,
        );
      }
    }
  });

  it("fails, naming no id, when keys are given but not the Test app's", () => {
    const cases = [
      { TEST_UBER_DIRECT_CLIENT_ID: "client-live" },
      { TEST_UBER_DIRECT_CUSTOMER_ID: "cust-live" },
      { TEST_UBER_DIRECT_EXPECTED_CLIENT_ID: undefined },
      { TEST_UBER_DIRECT_EXPECTED_CUSTOMER_ID: "" },
    ];
    for (const change of cases) {
      let message = "";
      try {
        sandboxKeys({ ...test, ...change });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/TEST_UBER_DIRECT_EXPECTED_(CUSTOMER|CLIENT)_ID/);
      expect(message).not.toMatch(/cust-|client-|made-up/);
    }
  });

  it("lets a token request through only for the Test app's client id", () => {
    const body = (id: string) =>
      new URLSearchParams({ client_id: id, grant_type: "client_credentials" }).toString();
    expect(tokenClientIs(body("client-test"), "client-test")).toBe(true);
    expect(tokenClientIs(body("client-live"), "client-test")).toBe(false);
    expect(tokenClientIs("grant_type=client_credentials", "client-test")).toBe(false);
    expect(tokenClientIs(null, "client-test")).toBe(false);
  });
});
