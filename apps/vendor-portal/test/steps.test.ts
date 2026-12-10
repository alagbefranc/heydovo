import { describe, expect, it } from "vitest";

import { portalOf, setupSteps } from "../src/lib/setup";
import {
  type WhereDraft,
  asClosing,
  defaultWhere,
  dropDraft,
  hoursErrors,
  itemErrors,
  keptWhere,
  loadDraft,
  minutesLabel,
  parsePrice,
  priceLabel,
  saveDraft,
  savedSteps,
  setupBody,
  waysErrors,
  whereFromSetup,
  wizardProgress,
} from "../src/lib/steps";
import type { StoreSummary } from "../src/lib/vendor";

const STORE: StoreSummary = {
  name: "Pho Corner",
  status: "applied",
  kind: "product",
  city: undefined,
  paused: false,
  hasHours: false,
  categories: ["restaurant"],
};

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

  it("adds the licence card's screen for every service vendor (D-196)", () => {
    expect(wizardProgress("wellness", "where", 0)).toEqual({ n: 4, total: 7 });
    expect(wizardProgress("home", "where", 0)).toEqual({ n: 4, total: 7 });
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
    const grocer = portalOf("grocer");
    const draft = { ...defaultWhere(grocer), ways: [] };
    expect(waysErrors(draft, grocer)).toEqual({ ways: "errWays" });
    expect(waysErrors(defaultWhere(grocer), grocer)).toEqual({});
  });

  it("takes a kitchen's prep time from 5 to 240 minutes, whole (D-191)", () => {
    const food = portalOf("restaurant");
    const at = (prepMinutes: number | null) =>
      waysErrors({ ...defaultWhere(food), prepMinutes }, food);
    expect(at(5)).toEqual({});
    expect(at(240)).toEqual({});
    expect(at(4)).toEqual({ prep: "errPrep" });
    expect(at(241)).toEqual({ prep: "errPrep" });
    expect(at(12.5)).toEqual({ prep: "errPrep" });
    expect(at(null)).toEqual({ prep: "errPrep" });
    // A store has no prep time: whatever the field holds is not asked.
    const grocer = portalOf("grocer");
    expect(waysErrors({ ...defaultWhere(grocer), prepMinutes: null }, grocer)).toEqual({});
  });

  it("takes a travel radius from 1 to 100 km, only when the work is at the customer's", () => {
    const home = portalOf("home");
    const at = (travelKm: number | null, ways: WhereDraft["ways"] = ["theirs"]) =>
      waysErrors({ ...defaultWhere(home), ways, travelKm }, home);
    expect(at(1)).toEqual({});
    expect(at(100)).toEqual({});
    expect(at(0)).toEqual({ travel: "errTravel" });
    expect(at(101)).toEqual({ travel: "errTravel" });
    expect(at(null)).toEqual({ travel: "errTravel" });
    expect(at(null, ["yours"])).toEqual({});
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

  it("takes any minute, and a close at 12 am as the end of the day (the contract's 23:59)", () => {
    expect(asClosing("00:00")).toBe("23:59");
    expect(asClosing("17:15")).toBe("17:15");
    const draft = where();
    draft.hours[0] = { weekday: 1, open: true, opens: "09:15", closes: asClosing("00:00") };
    expect(hoursErrors(draft)).toEqual({});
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

  it("drops step 2's draft once the store has it, and keeps step 3's (D-191)", () => {
    const storage = memory();
    saveDraft(storage, "where", defaultWhere(portalOf("grocer")));
    saveDraft(storage, "catalogue", { items: [{ name: "Rice", priceCents: 900 }] });
    dropDraft(storage, "where");
    expect(savedSteps(storage)).toEqual(new Set(["catalogue"]));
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

  it("a step saved to the store is done, whatever this device kept (D-191)", () => {
    const steps = setupSteps(
      { kind: "vendor", store: { ...STORE, hasHours: false } },
      "restaurant",
      new Set(["where"] as const),
      new Set(["where"] as const),
    );
    const where = steps.find((s) => s.id === "where");
    expect(where).toMatchObject({ done: true, saved: false, next: false });
    expect(steps.filter((s) => s.next).map((s) => s.id)).toEqual(["catalogue"]);
  });

  it("opens every wizard of steps 2 to 4 once the application exists (D-206)", () => {
    const steps = setupSteps({ kind: "application", status: "applied", payoutAccountReady: false });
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

describe("step 2 on the server (D-191): saveSetup's body and getSetup's answer", () => {
  it("sends a kitchen's ways, prep time and open days as the contract's rows", () => {
    const portal = portalOf("restaurant");
    const draft: WhereDraft = { ...defaultWhere(portal), ways: ["delivery", "pickup"] };
    expect(setupBody(draft, portal, "k-1")).toEqual({
      ways: ["delivery", "pickup"],
      prepMinutes: 20,
      hours: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opens: "09:00", closes: "18:00" })),
      idempotencyKey: "k-1",
    });
  });

  it("sends a service's places, its radius in metres only when it goes to the customer, never a prep time", () => {
    const portal = portalOf("home");
    const both = setupBody(
      { ...defaultWhere(portal), ways: ["theirs", "yours"], travelKm: 25 },
      portal,
      "k",
    );
    expect(both).toMatchObject({ ways: ["customer_place", "vendor_place"], travelRadiusM: 25_000 });
    expect(both).not.toHaveProperty("prepMinutes");
    expect(setupBody({ ...defaultWhere(portal), ways: ["yours"] }, portal, "k")).not.toHaveProperty(
      "travelRadiusM",
    );
  });

  it("reads the saved answer back into the form, Monday first, days without hours closed", () => {
    expect(
      whereFromSetup(
        {
          locationId: "x",
          ways: ["vendor_place", "customer_place"],
          travelRadiusM: 40_000,
          hours: [{ weekday: 0, opens: "10:00", closes: "14:00" }],
        },
        portalOf("home"),
      ),
    ).toEqual({
      ways: ["theirs", "yours"],
      prepMinutes: 20,
      travelKm: 40,
      hours: [1, 2, 3, 4, 5, 6, 0].map((weekday) =>
        weekday === 0
          ? { weekday, open: true, opens: "10:00", closes: "14:00" }
          : { weekday, open: false, opens: "09:00", closes: "18:00" },
      ),
    });
  });

  it("nothing saved, or an answer it cannot read, is no answer (the form keeps its own)", () => {
    for (const answer of [
      { locationId: "x", ways: [], hours: [] },
      null,
      { ways: ["teleport"], hours: [{ weekday: 1, opens: "09:00", closes: "18:00" }] },
      { ways: ["pickup"], hours: [{ weekday: 9, opens: "09:00", closes: "18:00" }] },
    ]) {
      expect(whereFromSetup(answer, portalOf("grocer"))).toBeUndefined();
    }
  });
});
