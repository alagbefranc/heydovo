import { describe, expect, it } from "vitest";

import { flagOn, FlagRules } from "../src/flags";

const flag = (rules: FlagRules, enabled = true) => ({ key: "channel.whatsapp", enabled, rules });
const ids = Array.from(
  { length: 2_000 },
  (_, i) => `00000000-0000-7000-8000-${String(i).padStart(12, "0")}`,
);

describe("flag rules", () => {
  it("a flag nobody made, or one switched off, is off whatever its rules", () => {
    expect(flagOn(undefined, {})).toBe(false);
    expect(flagOn(flag({ percentage: 100 }, false), { subjectId: ids[0] })).toBe(false);
  });

  it("a flag with no rules is on for everyone", () => {
    expect(flagOn(flag({}), {})).toBe(true);
  });

  it("cities: only those, whatever the case; an unknown city is off", () => {
    const f = flag({ cities: ["Toronto", "Montréal"] });
    expect(flagOn(f, { city: "toronto " })).toBe(true);
    expect(flagOn(f, { city: "MONTRÉAL" })).toBe(true);
    expect(flagOn(f, { city: "Ottawa" })).toBe(false);
    expect(flagOn(f, {})).toBe(false);
  });

  it("providers: only those; no provider named is off", () => {
    const f = flag({ providers: ["uber_direct"] });
    expect(flagOn(f, { provider: "uber_direct" })).toBe(true);
    expect(flagOn(f, { provider: "other" })).toBe(false);
    expect(flagOn(f, {})).toBe(false);
  });

  it("percentage: about that share, the same answer each time, and those in stay in as it grows", () => {
    const on = (percentage: number) =>
      new Set(ids.filter((subjectId) => flagOn(flag({ percentage }), { subjectId })));
    const [ten, fifty] = [on(10), on(50)];
    expect(ten.size / ids.length).toBeGreaterThan(0.07);
    expect(ten.size / ids.length).toBeLessThan(0.13);
    expect(on(10)).toEqual(ten);
    expect([...ten].every((id) => fifty.has(id))).toBe(true);
    expect(on(0).size).toBe(0);
    expect(on(100).size).toBe(ids.length);
  });

  it("two flags at the same share do not pick the same people", () => {
    const pick = (key: string) =>
      ids.filter((subjectId) =>
        flagOn({ key, enabled: true, rules: { percentage: 50 } }, { subjectId }),
      );
    expect(pick("a.one")).not.toEqual(pick("b.two"));
  });

  it("a share with nobody named is off, unless it is everyone", () => {
    expect(flagOn(flag({ percentage: 99 }), {})).toBe(false);
    expect(flagOn(flag({ percentage: 100 }), {})).toBe(true);
  });

  it("every rule given must hold", () => {
    const f = flag({ cities: ["Toronto"], providers: ["uber_direct"] });
    expect(flagOn(f, { city: "Toronto", provider: "uber_direct" })).toBe(true);
    expect(flagOn(f, { city: "Toronto", provider: "other" })).toBe(false);
  });

  it("refuses rules it does not know, or an empty list (which would read as everyone)", () => {
    expect(FlagRules.safeParse({ cities: ["Toronto"], percentage: 10 }).success).toBe(true);
    for (const bad of [{ region: "x" }, { percentage: 101 }, { percentage: 1.5 }, { cities: [] }]) {
      expect(FlagRules.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
