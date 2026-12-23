import { adminServiceEvents, Settings, SETTINGS_DEFAULTS } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { composeSettings, invalidSettings, SETTING_KEYS, settingAt } from "../src/settings";

describe("the settings value every service reads", () => {
  it("is the contract's defaults when nothing was changed", () => {
    expect(composeSettings([])).toEqual(SETTINGS_DEFAULTS);
  });

  it("names every leaf of the contract's settings, each a key settings.changed can carry", () => {
    expect(SETTING_KEYS).toContain("serviceFeeCents");
    expect(SETTING_KEYS).toContain("linkTtl.setupMin");
    expect(SETTING_KEYS).not.toContain("linkTtl");
    for (const key of SETTING_KEYS) {
      expect(adminServiceEvents["settings.changed"].data.safeParse({ key }).success, key).toBe(
        true,
      );
      expect(settingAt(SETTINGS_DEFAULTS, key), key).toBeDefined();
    }
  });

  it("puts a changed leaf in its group and leaves the rest", () => {
    const value = composeSettings([
      { key: "linkTtl.setupMin", value: 45 },
      { key: "serviceFeeCents", value: 300 },
    ]);
    expect(value).toEqual({
      ...SETTINGS_DEFAULTS,
      serviceFeeCents: 300,
      linkTtl: { ...SETTINGS_DEFAULTS.linkTtl, setupMin: 45 },
    });
    expect(SETTINGS_DEFAULTS.serviceFeeCents).toBe(250);
  });

  it("gives nothing for a value outside its range, or two that contradict each other", () => {
    expect(composeSettings([{ key: "serviceFeeCents", value: 250_000 }])).toBeUndefined();
    expect(composeSettings([{ key: "serviceFeeCents", value: "300" }])).toBeUndefined();
    // The ceiling below the cap (D-037).
    expect(
      composeSettings([
        { key: "deliveryAbsorbCapCents", value: 2_000 },
        { key: "deliveryAbsorbMaxCents", value: 1_000 },
      ]),
    ).toBeUndefined();
  });

  it("names the settings that break it", () => {
    expect(invalidSettings([])).toEqual([]);
    expect(
      invalidSettings([
        { key: "linkTtl.setupMin", value: 45 },
        { key: "serviceFeeCents", value: 250_000 },
        { key: "linkTtl.topupMin", value: "x" },
      ]),
    ).toEqual(["serviceFeeCents", "linkTtl.topupMin"]);
    // Two that contradict each other: the rule names at least one of them.
    expect(
      invalidSettings([
        { key: "deliveryAbsorbCapCents", value: 2_000 },
        { key: "deliveryAbsorbMaxCents", value: 1_000 },
      ]),
    ).toEqual([expect.stringContaining("deliveryAbsorb")]);
  });

  it("leaves out a stored key the contract no longer has, so the whole value still parses", () => {
    const value = composeSettings([
      { key: "retiredSetting", value: 1 },
      { key: "linkTtl.retired", value: 1 },
      { key: "constructor.prototype", value: 1 },
    ]);
    expect(value).toEqual(SETTINGS_DEFAULTS);
    expect(Settings.safeParse(value).success).toBe(true);
  });
});
