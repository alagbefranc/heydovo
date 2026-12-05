import { describe, expect, it } from "vitest";

import { autoAcceptVendors } from "../src/auto";
import { Config } from "../src/config";
import { checkEnv } from "../src/lib/env";

/** D-141: staging's sample shops accept on their own; nowhere else. */
const base = { SERVICE_NAME: "order-booking-service", LOG_LEVEL: "info" };
const GROCER = "00000000-0000-7000-8000-5eed000000a1";
const PLUMBER = "00000000-0000-7000-8000-5eed000000b1";
const IDS = `${GROCER}, ${PLUMBER}`;

describe("AUTO_ACCEPT_VENDOR_IDS (D-141)", () => {
  it("is in force on staging only: ignored locally, refused in production (the Worker will not serve)", () => {
    expect(
      autoAcceptVendors(
        checkEnv(Config, { ...base, ENVIRONMENT: "staging", AUTO_ACCEPT_VENDOR_IDS: IDS }),
      ),
    ).toEqual([GROCER, PLUMBER]);
    expect(
      autoAcceptVendors(
        checkEnv(Config, { ...base, ENVIRONMENT: "local", AUTO_ACCEPT_VENDOR_IDS: IDS }),
      ),
    ).toBeUndefined();
    expect(() =>
      checkEnv(Config, { ...base, ENVIRONMENT: "prod", AUTO_ACCEPT_VENDOR_IDS: IDS }),
    ).toThrow("AUTO_ACCEPT_VENDOR_IDS");
    expect(
      autoAcceptVendors(checkEnv(Config, { ...base, ENVIRONMENT: "staging" })),
    ).toBeUndefined();
  });

  it("takes vendor ids only", () => {
    for (const bad of ["", "not-a-uuid", `${GROCER},`, Array(21).fill(GROCER).join(",")]) {
      expect(() =>
        checkEnv(Config, { ...base, ENVIRONMENT: "staging", AUTO_ACCEPT_VENDOR_IDS: bad }),
      ).toThrow("AUTO_ACCEPT_VENDOR_IDS");
    }
  });
});
