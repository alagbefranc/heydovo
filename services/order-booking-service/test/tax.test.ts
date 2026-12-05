import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";

import { Config } from "../src/config";
import { checkEnv } from "../src/lib/env";
import { unconfirmedTaxRates } from "../src/tax";
import { must } from "./helpers";

/** D-138 item 1: published rates on staging only, marked unconfirmed; production refuses them. */
const TABLE = JSON.stringify({
  unconfirmed: true,
  zeroRated: ["grocery"],
  taxed: ["prepared_food"],
  provinces: { ON: 1300, QC: 1497.5 },
});
const base = { SERVICE_NAME: "order-booking-service", LOG_LEVEL: "info" };

describe("TAX_RATES_UNCONFIRMED (D-138 item 1)", () => {
  it("is accepted locally and on staging, and refused in production (the Worker will not serve)", () => {
    for (const ENVIRONMENT of ["local", "staging"]) {
      expect(
        checkEnv(Config, { ...base, ENVIRONMENT, TAX_RATES_UNCONFIRMED: TABLE }),
      ).toHaveProperty("TAX_RATES_UNCONFIRMED.provinces.ON", 1300);
    }
    expect(() =>
      checkEnv(Config, { ...base, ENVIRONMENT: "prod", TAX_RATES_UNCONFIRMED: TABLE }),
    ).toThrow("TAX_RATES_UNCONFIRMED");
    // Without it, production starts and prices nothing (the stand-in refuses).
    expect(
      checkEnv(Config, { ...base, ENVIRONMENT: "prod" }).TAX_RATES_UNCONFIRMED,
    ).toBeUndefined();
  });

  it("must say it is unconfirmed, and be well formed", () => {
    for (const bad of [
      JSON.stringify({ ...JSON.parse(TABLE), unconfirmed: false }),
      JSON.stringify({ ...JSON.parse(TABLE), provinces: { ON: -1 } }),
      JSON.stringify({ ...JSON.parse(TABLE), provinces: { XX: 500 } }),
      JSON.stringify({ ...JSON.parse(TABLE), taxed: ["prepared_food", "grocery"] }),
      "not json",
    ]) {
      expect(() =>
        checkEnv(Config, { ...base, ENVIRONMENT: "staging", TAX_RATES_UNCONFIRMED: bad }),
      ).toThrow("TAX_RATES_UNCONFIRMED");
    }
  });

  it("gives a province's rates: zero-rated categories at 0, taxed ones and the fees at its rate", async () => {
    const parsed = checkEnv(Config, {
      ...base,
      ENVIRONMENT: "staging",
      TAX_RATES_UNCONFIRMED: TABLE,
    }).TAX_RATES_UNCONFIRMED;
    const rates = unconfirmedTaxRates(must(parsed));
    await expect(rates("ON")).resolves.toEqual({
      items: { grocery: 0, prepared_food: 1300 },
      fees: 1300,
    });
    // A category named like an Object member has no rate (priceOrder refuses it).
    expect(Object.hasOwn((await rates("ON")).items, "constructor")).toBe(false);
    // A province not in the table prices nothing.
    await expect(rates("MB")).rejects.toThrow();
  });
});

describe("wrangler.jsonc's tables (D-138 item 1)", () => {
  it("the local and staging values both pass the start-up check", () => {
    // The local one is this run's own var; the staging one vitest.config.ts reads from its block.
    const vars = env as unknown as Record<string, string>;
    for (const TAX_RATES_UNCONFIRMED of [
      vars["TAX_RATES_UNCONFIRMED"],
      vars["STAGING_TAX_RATES"],
    ]) {
      expect(
        checkEnv(Config, { ...base, ENVIRONMENT: "staging", TAX_RATES_UNCONFIRMED })
          .TAX_RATES_UNCONFIRMED?.unconfirmed,
      ).toBe(true);
    }
  });
});
