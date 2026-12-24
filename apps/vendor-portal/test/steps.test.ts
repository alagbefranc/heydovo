import { Settings } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { type BusinessForm, portalOf, setupSteps } from "../src/lib/setup";
import {
  STANDARD_COMMISSION_BPS,
  type WhereDraft,
  asClosing,
  claimDevice,
  defaultWhere,
  dropDraft,
  earnsCents,
  hoursErrors,
  itemErrors,
  keptWhere,
  loadDraft,
  minutesLabel,
  parsePrice,
  priceLabel,
  rateLabel,
  saveBusiness,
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
  since: undefined,
  places: 1,
  place: undefined,
  categories: ["restaurant"],
  isOwner: true,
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

describe("wizardProgress: every screen counted, the line drawn in three parts (D-207)", () => {
  it("counts step 1's three screens, step 2's two, then one each (a store: 7)", () => {
    const at = (step: "business" | "where" | "catalogue" | "payouts", screen: number) =>
      wizardProgress("grocer", step, screen);
    expect(at("business", 0)).toMatchObject({ n: 1, total: 7 });
    expect(at("business", 2)).toMatchObject({ n: 3, total: 7 });
    expect(at("where", 0)).toMatchObject({ n: 4, total: 7 });
    expect(at("where", 1)).toMatchObject({ n: 5, total: 7 });
    expect(at("catalogue", 0)).toMatchObject({ n: 6, total: 7 });
    expect(at("payouts", 0)).toMatchObject({ n: 7, total: 7 });
  });

  it("adds the licence card's screen for every service vendor (D-196)", () => {
    expect(wizardProgress("wellness", "where", 0)).toMatchObject({ n: 5, total: 8 });
    expect(wizardProgress("home", "where", 0)).toMatchObject({ n: 5, total: 8 });
    expect(wizardProgress(undefined, "business", 0)).toMatchObject({ n: 1, total: 7 });
  });

  it("fills one part of the line per part of the setup", () => {
    expect(wizardProgress("grocer", "business", 0).filled).toBeCloseTo(1 / 3);
    expect(wizardProgress("grocer", "business", 2).filled).toBe(1);
    // A service's licence belongs to the first part.
    expect(wizardProgress("home", "business", 2).filled).toBe(0.75);
    expect(wizardProgress("home", "licence", 0).filled).toBe(1);
    expect(wizardProgress("home", "where", 0).filled).toBeCloseTo(1 + 1 / 3);
    expect(wizardProgress("grocer", "catalogue", 0).filled).toBe(2);
    expect(wizardProgress("grocer", "payouts", 0).filled).toBe(3);
  });
});

describe("what a vendor earns on a price: the standard commission, rounded as the ledger does", () => {
  it("uses the platform's default rates", () => {
    const { goods, trades } = Settings.parse({}).commissionBps;
    expect(STANDARD_COMMISSION_BPS).toEqual({ product: goods, service: trades });
  });

  it("takes 5% from a product and 8% from a service, half a cent rounded up", () => {
    expect(earnsCents(1250, "product")).toBe(1187);
    expect(earnsCents(1000, "product")).toBe(950);
    expect(earnsCents(6000, "service")).toBe(5520);
    expect(earnsCents(1, "service")).toBe(1);
  });

  it("says the rate as the language writes it", () => {
    expect(rateLabel("en", "product")).toBe("5%");
    expect(rateLabel("fr", "service")).toBe("8\u00a0%");
  });
});

describe("step 1's answers kept on this device by Save and exit", () => {
  const form: BusinessForm = {
    group: "grocer",
    displayName: "Lavoie Market",
    legalName: "",
    businessNumber: "123456789",
    line1: "1 Main St",
    line2: "",
    city: "Winnipeg",
    province: "MB",
    postalCode: "",
  };

  it("comes back as typed, without the business number", () => {
    const storage = memory();
    saveBusiness(storage, form);
    expect(storage.getItem("vp-draft-business")).not.toContain("123456789");
    expect(loadDraft(storage, "business")).toEqual({ ...form, businessNumber: "" });
    dropDraft(storage, "business");
    expect(loadDraft(storage, "business")).toBeUndefined();
  });

  it("keeps nothing for a form nobody touched", () => {
    const storage = memory();
    saveBusiness(storage, {
      ...form,
      group: undefined,
      displayName: "",
      line1: "",
      city: " ",
      province: undefined,
    });
    expect(storage.length).toBe(0);
  });

  it("forgets the earlier copy when every answer is cleared", () => {
    const storage = memory();
    saveBusiness(storage, form);
    saveBusiness(storage, {
      ...form,
      group: undefined,
      displayName: "",
      legalName: "",
      line1: "",
      line2: "",
      city: "",
      postalCode: "",
      province: undefined,
    });
    expect(loadDraft(storage, "business")).toBeUndefined();
  });

  it("reads a copy it cannot trust as none", () => {
    const storage = memory();
    for (const bad of [
      { ...form, group: "bank" },
      { ...form, province: "TX" },
      { ...form, city: 3 },
    ]) {
      storage.setItem("vp-draft-business", JSON.stringify(bad));
      expect(loadDraft(storage, "business")).toBeUndefined();
    }
  });

  it("is not a step done or kept on Get started", () => {
    const storage = memory();
    saveBusiness(storage, form);
    expect(savedSteps(storage)).toEqual(new Set());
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

  it("reads back a step left by Save and exit, but never counts it as a finished one", () => {
    const storage = memory();
    const where = defaultWhere(portalOf("grocer"));
    saveDraft(storage, "where", { ...where, partial: true });
    expect(keptWhere(storage, portalOf("grocer"))).toEqual({ ...where, partial: true });
    expect(savedSteps(storage)).toEqual(new Set());
    // The same form sent and refused is a finished step, kept until it lands.
    saveDraft(storage, "where", where);
    expect(savedSteps(storage)).toEqual(new Set(["where"]));
    storage.setItem("vp-draft-where", JSON.stringify({ ...where, partial: "yes" }));
    expect(loadDraft(storage, "where")).toBeUndefined();
  });

  it("drops step 2's draft once the store has it, and keeps step 3's (D-191)", () => {
    const storage = memory();
    saveDraft(storage, "where", defaultWhere(portalOf("grocer")));
    saveDraft(storage, "catalogue", { items: [{ name: "Rice", priceCents: 900 }] });
    dropDraft(storage, "where");
    expect(savedSteps(storage)).toEqual(new Set(["catalogue"]));
  });
});

describe("whose answers this device holds (D-207): never the last person's", () => {
  const KEYS = ["vp-draft-business", "vp-draft-where", "vp-draft-catalogue", "vp-group"];
  const full = (): ReturnType<typeof memory> => {
    const storage = memory();
    for (const key of KEYS) storage.setItem(key, "kept");
    return storage;
  };
  const left = (storage: ReturnType<typeof memory>): string[] =>
    KEYS.filter((key) => storage.getItem(key) !== null);

  it("keeps them for the same person signing in again, however the email is typed", async () => {
    const storage = full();
    await claimDevice(storage, "ama@example.test");
    for (const key of KEYS) storage.setItem(key, "kept");
    await claimDevice(storage, " Ama@Example.test ");
    expect(left(storage)).toEqual(KEYS);
  });

  it("forgets every one of them when someone else signs in", async () => {
    const storage = memory();
    await claimDevice(storage, "ama@example.test");
    for (const key of KEYS) storage.setItem(key, "kept");
    await claimDevice(storage, "kofi@example.test");
    expect(left(storage)).toEqual([]);
  });

  it("with no person known, forgets step 1's names and address and keeps the rest", async () => {
    const storage = full();
    await claimDevice(storage, "ama@example.test");
    expect(left(storage)).toEqual(KEYS.slice(1));
  });

  it("never keeps the email itself", async () => {
    const storage = memory();
    await claimDevice(storage, "ama@example.test");
    expect(storage.getItem("vp-who")).toMatch(/^[0-9a-f]{8}$/);
  });

  it("never stops a sign-in: a refusing storage is let go", async () => {
    const refuse = (): never => {
      throw new Error("refused");
    };
    await expect(
      claimDevice({ getItem: refuse, setItem: refuse, removeItem: refuse }, "ama@example.test"),
    ).resolves.toBeUndefined();
  });
});

describe("setupSteps with drafts: a saved step is not the next one, and is not done", () => {
  it("moves the one next step past the steps kept on this device", () => {
    const steps = setupSteps(
      { kind: "application", status: "applied", payoutAccountReady: false, submittedAt: undefined },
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
    const steps = setupSteps({
      kind: "application",
      status: "applied",
      payoutAccountReady: false,
      submittedAt: undefined,
    });
    expect(Object.fromEntries(steps.map((s) => [s.id, s.href]))).toEqual({
      business: "/setup",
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
