import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import { FAKE_CONNECT_WEBHOOK_SECRET, FAKE_WEBHOOK_SECRET } from "./fake-keys";

/**
 * The start-up key check (src/config.ts, docs/ENV.md): `rk_test_` outside production, `rk_live_`
 * only in production, and a full test key (`sk_test_`) on staging only (D-140). Made-up keys,
 * joined at run time so no key-shaped literal sits in the repository.
 */
const fake = (prefix: string) => [prefix, "FAKExFAKExFAKExNOTxREAL"].join("_");

const accepts = (ENVIRONMENT: string, key: string) =>
  Config.safeParse({
    SERVICE_NAME: "wallet-payments-service",
    ENVIRONMENT,
    STRIPE_SECRET_KEY: key,
    STRIPE_WEBHOOK_SECRET: FAKE_WEBHOOK_SECRET,
    STRIPE_CONNECT_WEBHOOK_SECRET: FAKE_CONNECT_WEBHOOK_SECRET,
    SECURE_PAGES_URL: "https://staging.heydovo.com",
    VENDOR_PORTAL_URL: "https://vendors-staging.heydovo.com",
  }).success;

describe("the Stripe key at start-up", () => {
  it("staging takes a full test key (D-140)", () => {
    expect(accepts("staging", fake("sk_test"))).toBe(true);
  });

  it("a full test key is refused in production and locally", () => {
    expect(accepts("prod", fake("sk_test"))).toBe(false);
    expect(accepts("local", fake("sk_test"))).toBe(false);
  });

  it("a full live key is refused everywhere, staging included", () => {
    for (const env of ["local", "staging", "prod"])
      expect(accepts(env, fake("sk_live"))).toBe(false);
  });

  it("restricted keys are unchanged: rk_test_ outside production, rk_live_ only in production", () => {
    expect(accepts("local", fake("rk_test"))).toBe(true);
    expect(accepts("staging", fake("rk_test"))).toBe(true);
    expect(accepts("prod", fake("rk_live"))).toBe(true);
    expect(accepts("prod", fake("rk_test"))).toBe(false);
    expect(accepts("staging", fake("rk_live"))).toBe(false);
    expect(accepts("local", fake("rk_live"))).toBe(false);
  });
});
