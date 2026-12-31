import { describe, expect, it } from "vitest";

import {
  type BusinessForm,
  GROUPS,
  applyBody,
  currentStep,
  screenErrors,
  groupOf,
  isBeforeApproval,
  portalOf,
  readApplication,
  readStanding,
  recallGroup,
  rememberGroup,
  setupSteps,
} from "../src/lib/setup";
import type { StoreSummary } from "../src/lib/vendor";

const store = (over: Partial<StoreSummary> = {}): StoreSummary => ({
  name: "Corner Market",
  status: "applied",
  kind: "product",
  city: "Winnipeg",
  paused: false,
  hasHours: false,
  since: undefined,
  places: 1,
  place: undefined,
  categories: ["groceries"],
  isOwner: true,
  ...over,
});

const done = (steps: ReturnType<typeof setupSteps>) => steps.filter((s) => s.done).map((s) => s.id);

describe("setupSteps: the four Get started cards (D-180)", () => {
  it("has nothing done before the application, and step 1 is the one next step", () => {
    const steps = setupSteps({ kind: "none" });
    expect(steps.map((s) => s.id)).toEqual(["business", "where", "catalogue", "payouts"]);
    expect(done(steps)).toEqual([]);
    expect(steps.filter((s) => s.next).map((s) => s.id)).toEqual(["business"]);
  });

  it("marks the business step done once an application exists", () => {
    const applied = { kind: "application", status: "applied", submittedAt: undefined } as const;
    expect(done(setupSteps(applied))).toEqual(["business"]);
  });

  it("marks getting paid done when Stripe has all it needs, and by nothing else (D-256)", () => {
    // Everything else done or kept: getting paid is the one next step until the answer comes.
    const source = { kind: "vendor", store: store({ hasHours: true }) } as const;
    const kept = new Set(["catalogue"] as const);
    const payouts = (stored: ReadonlySet<"payouts">) =>
      setupSteps(source, "grocer", kept, stored).find((s) => s.id === "payouts");
    expect(payouts(new Set())).toMatchObject({ done: false, next: true });
    expect(payouts(new Set(["payouts"]))).toMatchObject({ done: true, next: false });
    // getApplication's own word is not read: nothing has ever written it.
    const answer = { status: "applied", payoutAccountReady: true, submittedAt: "" };
    const application = readApplication(answer);
    expect(application).toBeDefined();
    if (application !== undefined) expect(done(setupSteps(application))).toEqual(["business"]);
  });

  it("marks where and when done from the store's own hours", () => {
    expect(done(setupSteps({ kind: "vendor", store: store() }))).toEqual(["business"]);
    expect(done(setupSteps({ kind: "vendor", store: store({ hasHours: true }) }))).toEqual([
      "business",
      "where",
    ]);
  });

  it("makes the first open step the one next step, even before its wizard is built", () => {
    const steps = setupSteps({ kind: "vendor", store: store() });
    expect(steps.filter((s) => s.next).map((s) => s.id)).toEqual(["where"]);
    // The licence card's wizard (D-195).
    expect(
      setupSteps(
        {
          kind: "application",
          status: "applied",
          submittedAt: undefined,
        },
        "wellness",
      ).find((s) => s.id === "licence")?.href,
    ).toBe("/setup/licence");
  });

  it("offers only step 1 until the application exists: every later step is locked, with no link", () => {
    for (const group of [undefined, "wellness"] as const) {
      const steps = setupSteps({ kind: "none" }, group, new Set(["where", "catalogue"]));
      expect(steps.filter((s) => s.href !== undefined).map((s) => s.id)).toEqual(["business"]);
      expect(steps.filter((s) => !s.locked).map((s) => s.id)).toEqual(["business"]);
    }
  });

  it("opens the later steps once the application exists", () => {
    const applied = setupSteps({
      kind: "application",
      status: "applied",
      submittedAt: undefined,
    });
    expect(applied.filter((s) => s.locked)).toEqual([]);
    expect(applied.every((s) => s.href !== undefined)).toBe(true);
    expect(setupSteps({ kind: "vendor", store: store() }).filter((s) => s.locked)).toEqual([]);
  });
});

describe("readStanding: who may open a step that needs a store", () => {
  type Reply =
    { ok: true; status: number; body: unknown; isOwner?: boolean } | { ok: false; status: number };
  const answers =
    (by: Record<string, Reply>) =>
    (path: string): Promise<Reply> => {
      const a = by[path.split("/").pop() ?? ""];
      return a === undefined
        ? Promise.reject(new Error(`not asked for: ${path}`))
        : Promise.resolve(a);
    };
  const refused = (status: number): Reply => ({ ok: false, status });

  it("is the store when the token carries it (the application is never asked for)", async () => {
    const body = { displayName: "Corner Market" };
    const read = (over: { isOwner?: boolean }) =>
      readStanding(answers({ getVendor: { ok: true, status: 200, body, ...over } }));
    expect(await read({})).toEqual({ kind: "store", body, isOwner: false });
    // The Worker's word, passed on: what only the owner is offered.
    expect(await read({ isOwner: true })).toEqual({ kind: "store", body, isOwner: true });
  });

  it.each([403, 404, 503])(
    "is the application when the token has no store yet (getVendor %i)",
    async (status) => {
      const body = { status: "applied" };
      expect(
        await readStanding(
          answers({ getVendor: refused(status), getApplication: { ok: true, status: 200, body } }),
        ),
      ).toEqual({ kind: "application", body });
    },
  );

  it("is nothing for a sign-in that has not applied: no store and no application", async () => {
    expect(
      await readStanding(answers({ getVendor: refused(403), getApplication: refused(404) })),
    ).toEqual({ kind: "none" });
  });

  it("is the session over on a 401 from either call", async () => {
    expect(await readStanding(answers({ getVendor: refused(401) }))).toEqual({ kind: "ended" });
    expect(
      await readStanding(answers({ getVendor: refused(404), getApplication: refused(401) })),
    ).toEqual({ kind: "ended" });
  });

  it("is unknown, never 'applied', when either call fails another way", async () => {
    expect(await readStanding(answers({ getVendor: refused(500) }))).toEqual({ kind: "failed" });
    expect(await readStanding(answers({ getVendor: refused(0) }))).toEqual({ kind: "failed" });
    for (const status of [403, 503, 500, 0]) {
      expect(
        await readStanding(answers({ getVendor: refused(503), getApplication: refused(status) })),
      ).toEqual({ kind: "failed" });
    }
  });
});

describe("readStanding: a store that has just applied, before every service knows it", () => {
  const refused = (status: number) => ({ ok: false, status }) as const;
  const store = { ok: true, status: 200, body: { displayName: "Corner Market" } } as const;
  /** What the two reads answer, one after the other, and how often the page may ask again. */
  const read = async (replies: Parameters<typeof refused>[0][], more: number, last = store) => {
    const asked: string[] = [];
    let left = more;
    const standing = await readStanding(
      (path) => {
        asked.push(path.split("/").pop() ?? "");
        const status = replies.shift();
        return Promise.resolve(status === undefined ? last : refused(status));
      },
      () => Promise.resolve(left-- > 0),
    );
    return { kind: standing.kind, asked: asked.length };
  };

  it("is asked for again while both reads refuse it, then it is the store", async () => {
    // 503 is what local wrangler dev makes of a refusal.
    expect(await read([403, 403, 503, 503], 5)).toEqual({ kind: "store", asked: 5 });
  });

  it("ends when there is no more asking, and only a refusal of both is asked again", async () => {
    expect(await read([403, 403, 403, 403], 1)).toEqual({ kind: "failed", asked: 4 });
    expect(await read([403, 404], 5)).toEqual({ kind: "none", asked: 2 });
    expect(await read([403, 401], 5)).toEqual({ kind: "ended", asked: 2 });
    expect(await read([500], 5)).toEqual({ kind: "failed", asked: 1 });
    expect(await read([403, 500], 5)).toEqual({ kind: "failed", asked: 2 });
  });
});

describe("isBeforeApproval: who sees Get started", () => {
  it("is every state before a store can take orders", () => {
    expect(isBeforeApproval({ kind: "none" })).toBe(true);
    for (const status of ["applied", "under_review", "rejected"] as const) {
      expect(isBeforeApproval({ kind: "vendor", store: store({ status }) })).toBe(true);
      expect(
        isBeforeApproval({
          kind: "application",
          status,
          submittedAt: undefined,
        }),
      ).toBe(true);
    }
  });

  it("is over once approved, paused or closed (the orders home)", () => {
    for (const status of ["approved", "paused", "closed"] as const) {
      expect(isBeforeApproval({ kind: "vendor", store: store({ status }) })).toBe(false);
    }
  });
});

describe("readApplication: getApplication's answer", () => {
  it("keeps the status and when it was sent", () => {
    expect(
      readApplication({
        vendorId: "0190a1b2-0000-7000-8000-000000000001",
        status: "under_review",
        submittedAt: "2026-12-08T15:00:00.000Z",
        documents: [],
        ownerPhoneVerified: false,
        payoutAccountReady: true,
      }),
    ).toEqual({
      kind: "application",
      status: "under_review",
      submittedAt: "2026-12-08T15:00:00.000Z",
    });
  });

  it("refuses an answer it cannot read", () => {
    expect(readApplication(null)).toBeUndefined();
    expect(readApplication({ status: "open", payoutAccountReady: false })).toBeUndefined();
    expect(readApplication({ payoutAccountReady: false })).toBeUndefined();
  });
});

describe("applyBody: step 1's form as vendor-service apply's input", () => {
  const form: BusinessForm = {
    group: "grocer",
    displayName: " Corner Market ",
    legalName: "Corner Market Inc.",
    businessNumber: "",
    line1: "1 Main St",
    line2: "",
    city: "Winnipeg",
    province: "MB",
    postalCode: "r3c1a1",
  };

  it("builds the body: kind and category from the group, the timezone from the province", () => {
    expect(applyBody(form, "apply-visit-one")).toEqual({
      ok: true,
      body: {
        kind: "product",
        legalName: "Corner Market Inc.",
        displayName: "Corner Market",
        categories: ["groceries"],
        location: {
          address: {
            line1: "1 Main St",
            city: "Winnipeg",
            province: "MB",
            postalCode: "R3C 1A1",
            country: "CA",
          },
          timezone: "America/Winnipeg",
        },
        idempotencyKey: "apply-visit-one",
      },
    });
  });

  it("makes every in-person service a service vendor (D-182) and keeps the optional fields", () => {
    const answer = applyBody(
      { ...form, group: "beauty", businessNumber: "123456789", line2: "Unit 4", province: "QC" },
      "apply-visit-one",
    );
    expect(answer.ok && answer.body).toMatchObject({
      kind: "service",
      categories: ["beauty"],
      businessNumber: "123456789",
      location: { address: { line2: "Unit 4" }, timezone: "America/Toronto" },
    });
  });

  it("makes a restaurant or cloud kitchen a product vendor (it uses the order flow)", () => {
    const answer = applyBody({ ...form, group: "restaurant" }, "apply-visit-one");
    expect(answer.ok && answer.body).toMatchObject({ kind: "product", categories: ["restaurant"] });
  });

  it("offers the eight groups, vehicle services among the services", () => {
    expect(Object.keys(GROUPS)).toEqual([
      "grocer",
      "specialty",
      "restaurant",
      "home",
      "beauty",
      "wellness",
      "vehicle",
      "other",
    ]);
    const answer = applyBody({ ...form, group: "vehicle" }, "apply-visit-one");
    expect(answer.ok && answer.body).toMatchObject({
      kind: "service",
      categories: ["vehicle_services"],
    });
  });

  it("makes Other a store until staff reclassify it", () => {
    const answer = applyBody({ ...form, group: "other" }, "apply-visit-one");
    expect(answer.ok && answer.body).toMatchObject({ kind: "product", categories: ["other"] });
  });

  it("names every missing or malformed field, and sends nothing", () => {
    const answer = applyBody(
      {
        ...form,
        group: undefined,
        displayName: " ",
        city: "",
        province: undefined,
        postalCode: "12345",
      },
      "apply-visit-one",
    );
    expect(answer).toEqual({
      ok: false,
      errors: {
        group: "errGroup",
        displayName: "errRequired",
        city: "errRequired",
        province: "errProvince",
        postalCode: "errPostalCode",
      },
    });
  });
});

describe('portalOf: the answer to "What do you do?" decides the portal (one table)', () => {
  const ids = (group: Parameters<typeof portalOf>[0]) => portalOf(group).cards;

  it("store (grocer, specialty store, other): your products, Orders", () => {
    for (const group of ["grocer", "specialty", "other"] as const) {
      expect(portalOf(group)).toMatchObject({
        niche: "store",
        menu: "navOrders",
        bookingsSoon: false,
      });
      expect(ids(group)).toEqual(["business", "where", "catalogue", "payouts"]);
    }
  });

  it("food (restaurant or cloud kitchen): your menu with prep time, Orders", () => {
    expect(portalOf("restaurant")).toMatchObject({
      niche: "food",
      menu: "navOrders",
      bookingsSoon: false,
    });
    expect(ids("restaurant")).toEqual(["business", "where", "catalogue", "payouts"]);
  });

  it("services at the customer's place (home, vehicle): your services and call-out area, Jobs", () => {
    for (const group of ["home", "vehicle"] as const) {
      expect(portalOf(group)).toMatchObject({
        niche: "onsite",
        menu: "navJobs",
        bookingsSoon: true,
      });
      expect(ids(group)).toEqual(["business", "licence", "where", "catalogue", "payouts"]);
    }
  });

  it("appointments at the vendor's place (beauty, wellness): durations, prices and staff, Calendar", () => {
    for (const group of ["beauty", "wellness"] as const) {
      expect(portalOf(group)).toMatchObject({
        niche: "appointments",
        menu: "navCalendar",
        bookingsSoon: true,
      });
      expect(ids(group)).toEqual(["business", "licence", "where", "catalogue", "payouts"]);
    }
  });

  it("every service vendor gets the optional Your licence card (D-196); product vendors do not", () => {
    for (const group of ["home", "beauty", "wellness", "vehicle"] as const) {
      const steps = setupSteps(
        {
          kind: "application",
          status: "applied",
          submittedAt: undefined,
        },
        group,
      );
      expect(steps.find((s) => s.id === "licence")).toMatchObject({
        done: false,
        href: "/setup/licence",
        next: true,
      });
    }
    for (const group of ["grocer", "specialty", "restaurant", "other", undefined] as const) {
      expect(ids(group)).not.toContain("licence");
    }
  });

  it("counts Your licence done once a document is sent (D-195), and only for its niches", () => {
    const source = {
      kind: "application",
      status: "applied",
      submittedAt: undefined,
    } as const;
    const sent = new Set(["licence"] as const);
    const steps = setupSteps(source, "wellness", new Set(), sent);
    expect(steps.find((s) => s.id === "licence")).toMatchObject({ done: true, next: false });
    expect(steps.filter((s) => s.next).map((s) => s.id)).toEqual(["where"]);
    // A grocer has no licence card, whatever it sent.
    expect(setupSteps(source, "grocer", new Set(), sent).map((s) => s.id)).not.toContain("licence");
  });

  it("before the answer: the four cards, a neutral card 3, no menu item", () => {
    expect(portalOf(undefined)).toMatchObject({
      niche: undefined,
      menu: undefined,
    });
    expect(ids(undefined)).toEqual(["business", "where", "catalogue", "payouts"]);
  });
});

describe("groupOf and the remembered answer", () => {
  it("reads the group back from the store's category", () => {
    expect(groupOf(["restaurant"])).toBe("restaurant");
    expect(groupOf(["home_services"])).toBe("home");
    expect(groupOf(["plumbing"])).toBeUndefined();
    expect(groupOf([])).toBeUndefined();
  });

  it("keeps the answer in the browser until the token carries the store, and refuses junk", () => {
    const bag = new Map<string, string>();
    const storage = {
      getItem: (k: string) => bag.get(k) ?? null,
      setItem: (k: string, v: string) => void bag.set(k, v),
    };
    expect(recallGroup(storage)).toBeUndefined();
    rememberGroup(storage, "beauty");
    expect(recallGroup(storage)).toBe("beauty");
    bag.set("vp-group", "toString");
    expect(recallGroup(storage)).toBeUndefined();
  });
});

describe("portalOf: each card's copy and button follow the niche", () => {
  it("says store only to stores, your business to everyone else", () => {
    expect(portalOf("grocer").copy.business.body).toBe("step_business_body_store");
    for (const group of ["restaurant", "home", "beauty", "wellness", "vehicle"] as const) {
      expect(portalOf(group).copy.business.body).toBe("step_business_body");
    }
    expect(portalOf(undefined).copy.business.body).toBe("step_business_body");
  });

  it("asks each niche for its own where and when", () => {
    expect(portalOf("grocer").copy.where.body).toBe("where_store_body");
    expect(portalOf("restaurant").copy.where.body).toBe("where_food_body");
    expect(portalOf("home").copy.where.body).toBe("where_onsite_body");
    expect(portalOf("beauty").copy.where.body).toBe("where_appointments_body");
    expect(portalOf(undefined).copy.where.body).toBe("where_any_body");
  });

  it("names card 3 and its button by niche (Add your menu for food)", () => {
    expect(portalOf("restaurant").copy.catalogue).toEqual({
      title: "offer_food",
      body: "offer_food_body",
      cta: "offer_food_cta",
    });
    expect(portalOf("beauty").copy.catalogue.cta).toBe("offer_appointments_cta");
    expect(portalOf("wellness").copy.licence).toEqual({
      title: "step_licence",
      body: "step_licence_body",
      cta: "cta_licence",
    });
  });
});

describe("screenErrors: each screen of step 1 asks only its own fields", () => {
  const blank: BusinessForm = {
    group: undefined,
    displayName: " ",
    legalName: "",
    businessNumber: "",
    line1: "",
    line2: "",
    city: "",
    province: undefined,
    postalCode: "",
  };

  it("names only the missing fields of the screen shown", () => {
    expect(screenErrors(blank, "what")).toEqual({ group: "errGroup" });
    expect(screenErrors(blank, "names")).toEqual({
      displayName: "errRequired",
      legalName: "errRequired",
    });
    expect(screenErrors(blank, "where")).toEqual({
      line1: "errRequired",
      city: "errRequired",
      province: "errProvince",
      postalCode: "errPostalCode",
    });
  });

  it("lets a filled screen through with the later ones still empty", () => {
    expect(screenErrors({ ...blank, group: "beauty" }, "what")).toEqual({});
    expect(
      screenErrors({ ...blank, displayName: "Nails", legalName: "Nails Inc." }, "names"),
    ).toEqual({});
  });
});

// Astryx's Stepper calls every step before the current one completed.
describe("currentStep: the step the setup list marks as current", () => {
  const applied = { kind: "vendor", store: store() } as const;

  it("is the next step when every step before it is done", () => {
    expect(currentStep(setupSteps({ kind: "none" }))).toBe(0);
    expect(currentStep(setupSteps(applied))).toBe(1);
  });

  it("is none while a kept, unsent step stands before the next one", () => {
    const steps = setupSteps(applied, undefined, new Set(["where"]));
    expect(steps.map((s) => [s.id, s.done, s.next])).toEqual([
      ["business", true, false],
      ["where", false, false],
      ["catalogue", false, true],
      ["payouts", false, false],
    ]);
    expect(currentStep(steps)).toBe(-1);
  });

  it("is none with nothing left to do", () => {
    expect(currentStep(setupSteps(applied).map((s) => ({ ...s, done: true, next: false })))).toBe(
      -1,
    );
  });
});
