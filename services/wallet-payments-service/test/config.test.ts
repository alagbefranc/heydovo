import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import wranglerText from "../wrangler.jsonc?raw";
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

describe("PAY_LINK_MODE at start-up (D-152)", () => {
  const parse = (mode: unknown) =>
    Config.safeParse({
      SERVICE_NAME: "wallet-payments-service",
      ENVIRONMENT: "staging",
      STRIPE_SECRET_KEY: fake("rk_test"),
      STRIPE_WEBHOOK_SECRET: FAKE_WEBHOOK_SECRET,
      STRIPE_CONNECT_WEBHOOK_SECRET: FAKE_CONNECT_WEBHOOK_SECRET,
      SECURE_PAGES_URL: "https://staging.heydovo.com",
      VENDOR_PORTAL_URL: "https://vendors-staging.heydovo.com",
      ...(mode === undefined ? {} : { PAY_LINK_MODE: mode }),
    });

  it("is checkout unless set, embedded when set; anything else refuses to start", () => {
    expect(parse(undefined).data?.PAY_LINK_MODE).toBe("checkout");
    expect(parse("embedded").data?.PAY_LINK_MODE).toBe("embedded");
    for (const bad of ["", "Embedded", "elements", "true"]) expect(parse(bad).success).toBe(false);
  });

  it("wrangler.jsonc: checkout at the top level (local), embedded on staging (the secure pages call getPaymentSession)", () => {
    const modes = [...wranglerText.matchAll(/"PAY_LINK_MODE": "([a-z]+)"/g)].map((m) => m[1]);
    expect(modes).toEqual(["checkout", "embedded"]);
  });
});

describe("PAYOUT_SETUP_ENABLED at start-up (D-248)", () => {
  const parse = (value?: string) =>
    Config.safeParse({
      SERVICE_NAME: "wallet-payments-service",
      ENVIRONMENT: "staging",
      STRIPE_SECRET_KEY: fake("rk_test"),
      STRIPE_WEBHOOK_SECRET: FAKE_WEBHOOK_SECRET,
      STRIPE_CONNECT_WEBHOOK_SECRET: FAKE_CONNECT_WEBHOOK_SECRET,
      SECURE_PAGES_URL: "https://staging.heydovo.com",
      VENDOR_PORTAL_URL: "https://vendors-staging.heydovo.com",
      ...(value === undefined ? {} : { PAYOUT_SETUP_ENABLED: value }),
    });

  it("is off unless it says true; anything but true or false refuses to start", () => {
    expect(parse().data?.PAYOUT_SETUP_ENABLED).toBe("false");
    expect(parse("true").data?.PAYOUT_SETUP_ENABLED).toBe("true");
    for (const bad of ["", "True", "on", "1"]) expect(parse(bad).success).toBe(false);
  });

  it("wrangler.jsonc: on locally, off on staging until the store portal has the page Stripe returns to", () => {
    const set = [...wranglerText.matchAll(/"PAYOUT_SETUP_ENABLED": "([a-z]+)"/g)].map((m) => m[1]);
    expect(set).toEqual(["true", "false"]);
  });
});
