import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { Settings, SETTINGS_DEFAULTS, SETTINGS_KV_KEY, SETTINGS_UNCONFIRMED } from "../src";

/** The file Terraform seeds CONFIG_KV from (D-057). */
const SEED_FILE = fileURLToPath(
  new URL("../../../infra/terraform/modules/platform/settings-defaults.json", import.meta.url),
);

describe("settings", () => {
  it("have the defaults the docs give", () => {
    expect(SETTINGS_DEFAULTS).toEqual({
      serviceFeeCents: 250,
      commissionBps: { goods: 500, trades: 800 },
      acceptTimeoutMin: 10,
      pickupHoldMinutes: 120,
      pickupMaxKm: 25,
      summaryTtlMin: 30,
      linkTtl: {
        pinApproveMin: 10,
        setupMin: 30,
        pinResetMin: 30,
        topupMin: 30,
        museLinkMin: 30,
        clientsMin: 30,
        notMeHours: 72,
        unfreezeMin: 30,
        trackDays: 7,
      },
      pinMaxAttempts: 5,
      otp: { ttlMin: 5, maxAttempts: 5, maxSends: 3, sendWindowMin: 15 },
      reverifyInactiveDays: 90,
      pinResetCooldownHours: 24,
      pinResetCooldownCents: 5000,
      simChangeHoldHours: 72,
      deliveryEtaToleranceMin: 15,
      deliveryFeeAdjustmentBps: 0,
      deliveryAbsorbCapCents: 500,
      overCapRequoteWaitMinutes: 3,
      overCapReplyMinutes: 10,
      deliveryAskMinCents: 100,
      deliveryAbsorbMaxCents: 1_500,
      photoRefunds: { maxCount: 2, maxCents: 7_500, windowDays: 30 },
      codeMaxTries: { vendorStepUp: 3, notMe: 3 },
      closeWalletStepUpMinutes: 10,
      payoutDisputeBufferDays: 7,
      refundTwoPersonThresholdCents: 10_000,
      refundStaffDailyCapCents: 50_000,
      wallet: {
        maxBalanceCents: 100_000,
        maxTopUpPerDayCents: 50_000,
        firstWeekOrderCapPerDayCents: 30_000,
      },
    });
  });

  it("keep a value that was set and default the rest", () => {
    const settings = Settings.parse({
      serviceFeeCents: 300,
      commissionBps: { trades: 900 },
      otp: { maxSends: 2 },
    });
    expect(settings.serviceFeeCents).toBe(300);
    expect(settings.commissionBps).toEqual({ goods: 500, trades: 900 });
    expect(settings.otp).toEqual({ ttlMin: 5, maxAttempts: 5, maxSends: 2, sendWindowMin: 15 });
  });

  it.each([
    ["a service fee above $20", { serviceFeeCents: 2_001 }],
    ["a negative service fee", { serviceFeeCents: -1 }],
    ["a fractional fee", { serviceFeeCents: 2.5 }],
    ["commission above 30%", { commissionBps: { goods: 3_001 } }],
    ["a zero-minute accept window", { acceptTimeoutMin: 0 }],
    ["a summary that never expires", { summaryTtlMin: 61 }],
    ["a PIN link that lives an hour", { linkTtl: { pinApproveMin: 60 } }],
    ["a tracking link that lives a year", { linkTtl: { trackDays: 365 } }],
    ["unlimited PIN attempts", { pinMaxAttempts: 11 }],
    ["two PIN attempts", { pinMaxAttempts: 2 }],
    ["an OTP that lives an hour", { otp: { ttlMin: 60 } }],
    ["an absorb cap above $50", { deliveryAbsorbCapCents: 5_001 }],
    ["asking about an extra above $5", { deliveryAskMinCents: 501 }],
    ["absorbing more than $100 without a reply", { deliveryAbsorbMaxCents: 10_001 }],
    ["more than 20 photo refunds in a window", { photoRefunds: { maxCount: 21 } }],
    ["no tries for a code", { codeMaxTries: { notMe: 0 } }],
    [
      "a no-reply ceiling below the absorb cap",
      { deliveryAbsorbCapCents: 500, deliveryAbsorbMaxCents: 400 },
    ],
    ["a SIM-change block under a day", { simChangeHoldHours: 23 }],
    ["a wallet above $10,000", { wallet: { maxBalanceCents: 1_000_001 } }],
    ["a setting that does not exist", { freeDelivery: true }],
    ["a nested setting that does not exist", { otp: { digits: 4 } }],
  ])("reject %s", (_what, value) => {
    expect(Settings.safeParse(value).success).toBe(false);
  });

  it("list the defaults that still need a decision, and each one exists", () => {
    for (const path of SETTINGS_UNCONFIRMED) {
      const value = path
        .split(".")
        .reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], SETTINGS_DEFAULTS);
      expect(typeof value, path).toBe("number");
    }
  });

  it("live under one versioned KV key (D-057), the one Terraform seeds", () => {
    expect(SETTINGS_KV_KEY).toBe("settings:v1");
    const storage = readFileSync(join(dirname(SEED_FILE), "storage.tf"), "utf8");
    expect(storage).toMatch(new RegExp(`key_name\\s*=\\s*"${SETTINGS_KV_KEY}"`));
  });

  it("are seeded by infra exactly as defined here", () => {
    // Regenerate with: node --input-type=module -e "import {SETTINGS_DEFAULTS} from
    // './packages/contracts/src/settings/index.ts'; process.stdout.write(JSON.stringify(SETTINGS_DEFAULTS, null, 2) + '\\n')"
    // > infra/terraform/modules/platform/settings-defaults.json
    const seeded: unknown = JSON.parse(readFileSync(SEED_FILE, "utf8"));
    expect(seeded).toEqual(SETTINGS_DEFAULTS);
    expect(Settings.parse(seeded)).toEqual(SETTINGS_DEFAULTS);
  });
});
