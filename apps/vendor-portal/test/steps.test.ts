import { describe, expect, it } from "vitest";

import { MESSAGES } from "../src/lib/i18n";
import { portalOf, setupSteps } from "../src/lib/setup";
import {
  CLOSES,
  OPENS,
  type WhereDraft,
  defaultWhere,
  hoursErrors,
  itemErrors,
  keptWhere,
  loadDraft,
  minutesLabel,
  parsePrice,
  priceLabel,
  saveDraft,
  savedSteps,
  timeLabel,
  waysErrors,
  wizardProgress,
} from "../src/lib/steps";

/** A Storage stand-in: the browser's own is not in Node. */
function memory(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => {
      map.clear();
    },
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => {
      map.delete(k);
    },
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

describe("wizardProgress: the segmented line counts every screen of Get started", () => {
  it("counts step 1's two screens, step 2's two, then one each (a store: 6)", () => {
    expect(wizardProgress("grocer", "business", 0)).toEqual({ n: 1, total: 6 });
    expect(wizardProgress("grocer", "business", 1)).toEqual({ n: 2, total: 6 });
    expect(wizardProgress("grocer", "where", 0)).toEqual({ n: 3, total: 6 });
    expect(wizardProgress("grocer", "where", 1)).toEqual({ n: 4, total: 6 });
    expect(wizardProgress("grocer", "catalogue", 0)).toEqual({ n: 5, total: 6 });
    expect(wizardProgress("grocer", "payouts", 0)).toEqual({ n: 6, total: 6 });
  });

  it("adds the licence card's screen for health and wellness", () => {
    expect(wizardProgress("wellness", "where", 0)).toEqual({ n: 4, total: 7 });
    expect(wizardProgress(undefined, "business", 0)).toEqual({ n: 1, total: 6 });
  });
});

describe("step 2a: how customers get it, or where the work happens", () => {
  it("starts stores and kitchens with pickup and delivery, services from their niche", () => {
    expect(defaultWhere(portalOf("grocer")).ways).toEqual(["pickup", "delivery"]);
    expect(defaultWhere(portalOf("restaurant")).ways).toEqual(["pickup", "delivery"]);
    expect(defaultWhere(portalOf("home")).ways).toEqual(["theirs"]);
    expect(defaultWhere(portalOf("beauty")).ways).toEqual(["yours"]);
  });

  it("asks a kitchen its prep time and a service its travel only from the table", () => {
    expect(portalOf("restaurant").prep).toBe(true);
    expect(portalOf("grocer").prep).toBe(false);
    expect(portalOf("home").ways).toEqual(["theirs", "yours"]);
    expect(portalOf("beauty").ways).toEqual(["yours", "theirs"]);
    expect(portalOf("grocer").ways).toEqual(["pickup", "delivery"]);
  });

  it("needs at least one way", () => {
    const draft = { ...defaultWhere(portalOf("grocer")), ways: [] };
    expect(waysErrors(draft)).toEqual({ ways: "errWays" });
    expect(waysErrors(defaultWhere(portalOf("grocer")))).toEqual({});
  });
});

describe("step 2b: the opening hours, as the contract's rows (0 is Sunday)", () => {
  const where = (): WhereDraft => defaultWhere(portalOf("grocer"));

  it("lists Monday first, Monday to Saturday open 9 to 6, Sunday closed", () => {
    const { hours } = where();
    expect(hours.map((h) => h.weekday)).toEqual([1, 2, 3, 4, 5, 6, 0]);
    expect(hours.filter((h) => h.open).map((h) => h.weekday)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(hours[0]).toMatchObject({ opens: "09:00", closes: "18:00" });
  });

  it("needs one open day", () => {
    const draft = where();
    draft.hours = draft.hours.map((h) => ({ ...h, open: false }));
    expect(hoursErrors(draft)).toEqual({ days: "errNoDays" });
  });

  it("refuses an open day that closes before it opens, by weekday", () => {
    const draft = where();
    draft.hours[0] = { weekday: 1, open: true, opens: "18:00", closes: "09:00" };
    draft.hours[6] = { weekday: 0, open: false, opens: "18:00", closes: "09:00" };
    expect(hoursErrors(draft)).toEqual({ day1: "errHoursOrder" });
    expect(hoursErrors(where())).toEqual({});
  });

  it("offers half hours, and midnight as a closing time", () => {
    expect(OPENS[0]).toBe("00:00");
    expect(OPENS).toHaveLength(48);
    expect(CLOSES.at(-1)).toBe("23:59");
    expect(CLOSES[0]).toBe("00:30");
    expect(timeLabel("en", "09:30")).toBe("9:30 am");
    expect(timeLabel("en", "12:00")).toBe("12:00 pm");
    expect(timeLabel("en", "00:00")).toBe("12:00 am");
    expect(timeLabel("fr", "09:30")).toBe("9 h 30");
    expect(timeLabel("en", "23:59")).toBe(MESSAGES.en.midnight);
    expect(timeLabel("fr", "23:59")).toBe(MESSAGES.fr.midnight);
  });
});

describe("step 3: an item's price in dollars, kept in cents", () => {
  it("reads dollars with a point or a comma, and an optional $", () => {
    expect(parsePrice("12.50")).toBe(1250);
    expect(parsePrice("12,5")).toBe(1250);
    expect(parsePrice(" $4 ")).toBe(400);
    expect(parsePrice("4 $")).toBe(400);
    expect(parsePrice("10000")).toBe(1_000_000);
  });

  it("refuses nothing, zero, words, a third decimal and more than $10,000", () => {
    for (const text of ["", "0", "0.00", "abc", "12.345", "-3", "10000.01", "1e3"]) {
      expect(parsePrice(text), text).toBeUndefined();
    }
  });

  it("says what each field needs", () => {
    expect(itemErrors("", "")).toEqual({ name: "errRequired", price: "errPrice" });
    expect(itemErrors("Apples", "2.5")).toEqual({});
    expect(itemErrors("x".repeat(121), "2")).toEqual({ name: "errTooLong" });
  });
});

describe("drafts: kept on this device until the step's route opens (D-189)", () => {
  it("keeps step 2 and step 3 and reads them back", () => {
    const storage = memory();
    const where = defaultWhere(portalOf("restaurant"));
    saveDraft(storage, "where", where);
    saveDraft(storage, "catalogue", { items: [{ name: "Pho", priceCents: 1450 }] });
    expect(loadDraft(storage, "where")).toEqual(where);
    expect(loadDraft(storage, "catalogue")).toEqual({ items: [{ name: "Pho", priceCents: 1450 }] });
    expect(savedSteps(storage)).toEqual(new Set(["where", "catalogue"]));
  });

  it("keeps only the ways this niche shows (a draft from another answer)", () => {
    const storage = memory();
    saveDraft(storage, "where", { ...defaultWhere(portalOf("grocer")), ways: ["pickup", "yours"] });
    expect(keptWhere(storage, portalOf("beauty"))?.ways).toEqual(["yours"]);
    expect(keptWhere(memory(), portalOf("beauty"))).toBeUndefined();
  });

  it("ignores anything that is not a draft it wrote", () => {
    const storage = memory();
    storage.setItem("vp-draft-where", "{not json");
    storage.setItem("vp-draft-catalogue", JSON.stringify({ items: [{ name: 3 }] }));
    expect(loadDraft(storage, "where")).toBeUndefined();
    expect(loadDraft(storage, "catalogue")).toBeUndefined();
    storage.setItem("vp-draft-where", JSON.stringify({ ways: ["pickup"], hours: "x" }));
    expect(loadDraft(storage, "where")).toBeUndefined();
    storage.setItem(
      "vp-draft-catalogue",
      JSON.stringify({ items: [{ name: "Pho", priceCents: -1 }] }),
    );
    expect(loadDraft(storage, "catalogue")).toBeUndefined();
    expect(savedSteps(storage)).toEqual(new Set());
  });
});

describe("setupSteps with drafts: a saved step is not the next one, and is not done", () => {
  it("moves the one next step past the steps kept on this device", () => {
    const steps = setupSteps(
      { kind: "application", status: "applied", payoutAccountReady: false },
      "restaurant",
      new Set(["where"] as const),
    );
    expect(steps.filter((s) => s.done).map((s) => s.id)).toEqual(["business"]);
    expect(steps.filter((s) => s.saved).map((s) => s.id)).toEqual(["where"]);
    expect(steps.filter((s) => s.next).map((s) => s.id)).toEqual(["catalogue"]);
  });

  it("opens every wizard of steps 2 to 4", () => {
    const steps = setupSteps({ kind: "none" });
    expect(Object.fromEntries(steps.map((s) => [s.id, s.href]))).toEqual({
      business: "/setup/business",
      where: "/setup/where",
      catalogue: "/setup/catalogue",
      payouts: "/setup/payouts",
    });
  });
});

describe("labels: minutes, prices", () => {
  it("says a service's length the way each language does", () => {
    expect(minutesLabel("en", 45)).toBe("45 min");
    expect(minutesLabel("en", 60)).toBe("1 hr");
    expect(minutesLabel("en", 90)).toBe("1 hr 30 min");
    expect(minutesLabel("fr", 90)).toBe("1 h 30");
    expect(minutesLabel("fr", 120)).toBe("2 h");
  });

  it("writes dollars as each language does", () => {
    expect(priceLabel("en", 1250)).toBe("$12.50");
    expect(priceLabel("fr", 1250).replace(/\s/g, " ")).toBe("12,50 $");
  });
});
