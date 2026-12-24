/**
 * Get started (D-180): the four setup cards before approval, from what the contracts give, and
 * step 1's form as vendor-service `apply`'s input (D-023). Pure, so the cards' states are tested
 * without a page.
 */
import type { Messages } from "./i18n";
import { type StoreSummary, type VendorStatus, isoOf } from "./vendor";

/** Where the home's data came from: no application yet, the application, or the vendor itself. */
export type SetupSource =
  | { kind: "none" }
  | {
      kind: "application";
      status: VendorStatus;
      payoutAccountReady: boolean;
      /** When it was sent (Home's review timeline, D-208). */
      submittedAt: string | undefined;
    }
  | { kind: "vendor"; store: StoreSummary };

export type StepId = "business" | "licence" | "where" | "catalogue" | "payouts";

export interface SetupStep {
  id: StepId;
  done: boolean;
  /** The step's wizard, when it is built; a step without one shows no button. */
  href: string | undefined;
  /** Kept on this device (steps 2 and 3 until their routes open, D-189): not done, not next. */
  saved: boolean;
  /** The one next step (the lime button): the first step neither done nor saved. */
  next: boolean;
  /** Needs the application, and there is none yet (D-206): no link, only "after step 1". */
  locked: boolean;
}

/** The wizards built so far, relative to `/<lang>`. */
const WIZARDS: Partial<Record<StepId, string>> = {
  // The opening page: the three parts, then step 1 (D-207).
  business: "/setup",
  licence: "/setup/licence",
  where: "/setup/where",
  catalogue: "/setup/catalogue",
  payouts: "/setup/payouts",
};

export function setupSteps(
  source: SetupSource,
  group?: Group,
  saved: ReadonlySet<StepId> = new Set(),
  /** Steps the store has (step 2 from vendor-service getSetup, D-191; the licence from its documents, D-195). */
  stored: ReadonlySet<StepId> = new Set(),
): SetupStep[] {
  const applied = source.kind !== "none";
  const done: Record<StepId, boolean> = {
    business: applied,
    // Done once the store or the application has a document (D-195; Landing reads getVendor's or
    // getApplication's `documents`): staff review it, the card only says it was sent.
    licence: stored.has("licence"),
    where: stored.has("where") || (source.kind === "vendor" && source.store.hasHours),
    // shortcut: no catalogue read is routed to the portal yet, so this is never done; read
    // catalogue-quotes' product count once the portal can call it (docs/PENDING.md).
    catalogue: false,
    // shortcut: getVendor does not say whether payouts are ready, only getApplication does (and
    // only while the token has no vendor); read it from the vendor once a method gives it.
    payouts: source.kind === "application" && source.payoutAccountReady,
  };
  const ids = portalOf(group).cards;
  // The one next step (lime) is the first open one, built or not: it still shows the way.
  const nextId = ids.find((id) => !done[id] && !saved.has(id));
  return ids.map((id) => {
    // Every step after the first is saved to the application's store: none yet, no way in.
    const locked = !applied && id !== "business";
    return {
      id,
      done: done[id],
      href: locked ? undefined : WIZARDS[id],
      saved: !done[id] && saved.has(id),
      next: id === nextId,
      locked,
    };
  });
}

/**
 * The step the setup list marks as current, or -1 for none. Astryx's Stepper says "completed" on
 * every step before the current one, so while a kept, unsent step stands before the next one (or
 * nothing is left to do) no step is current; the done ones say so themselves.
 */
export function currentStep(steps: readonly SetupStep[]): number {
  const open = steps.findIndex((s) => !s.done);
  return steps[open]?.next === true ? open : -1;
}

/** Where a sign-in stands: on a store, an applicant, neither yet, signed out, or not known. */
export type Standing =
  /** `isOwner`: the Worker's word (src/lib/client.ts), for what only the owner is offered. */
  | { kind: "store"; body: unknown; isOwner: boolean }
  | { kind: "application"; body: unknown }
  | { kind: "none" }
  | { kind: "ended" }
  | { kind: "failed" };

type Reply =
  { ok: true; status: number; body: unknown; isOwner?: boolean } | { ok: false; status: number };

/**
 * Asked before any step that needs a store (D-206), as Landing reads home: `getVendor`, and when
 * the token carries no store (403 or 404; 503 too, as local wrangler dev gives auth-security's
 * FORBIDDEN) `getApplication`, whose 404 is a sign-in that has not applied. Anything else is not
 * known, and never read as applied. `ask` is the page's `post`; `again`, whether both refusing may
 * only mean "not yet" (src/lib/just-applied.ts).
 */
export async function readStanding(
  ask: (path: string) => Promise<Reply>,
  again: () => Promise<boolean> = () => Promise.resolve(false),
): Promise<Standing> {
  const vendor = await ask("/api/vendor-service/getVendor");
  if (vendor.ok) return { kind: "store", body: vendor.body, isOwner: vendor.isOwner === true };
  if (vendor.status === 401) return { kind: "ended" };
  if (vendor.status !== 403 && vendor.status !== 404 && vendor.status !== 503)
    return { kind: "failed" };
  const application = await ask("/api/vendor-service/getApplication");
  if (application.ok) return { kind: "application", body: application.body };
  if (application.status === 401) return { kind: "ended" };
  if (application.status === 404) return { kind: "none" };
  const refused = application.status === 403 || application.status === 503;
  return refused && (await again()) ? readStanding(ask, again) : { kind: "failed" };
}

const BEFORE = new Set<VendorStatus>(["applied", "under_review", "rejected"]);

/** Get started shows until the store is approved (then the orders home, slice 1). */
export function isBeforeApproval(source: SetupSource): boolean {
  if (source.kind === "none") return true;
  return BEFORE.has(source.kind === "vendor" ? source.store.status : source.status);
}

const STATUSES: readonly VendorStatus[] = [
  "applied",
  "under_review",
  "approved",
  "paused",
  "rejected",
  "closed",
];

/** getApplication's answer, field by field (no zod in the browser), or undefined. */
export function readApplication(answer: unknown): SetupSource | undefined {
  if (typeof answer !== "object" || answer === null) return undefined;
  const { status, payoutAccountReady, submittedAt } = answer as Record<string, unknown>;
  if (!STATUSES.includes(status as VendorStatus)) return undefined;
  if (typeof payoutAccountReady !== "boolean") return undefined;
  return {
    kind: "application",
    status: status as VendorStatus,
    payoutAccountReady,
    submittedAt: isoOf(submittedAt),
  };
}

/**
 * The vendor's niche decides its portal (the owner, 2026-12-08): THE one table from niche to the
 * contract's kind, card 3, the main menu item and whether bookings gate it. Pages read this, never
 * their own checks. Menu items show once their page exists (D-180: only pages that exist).
 */
export type Niche = "store" | "food" | "onsite" | "appointments";

/** Step 2a's switches: how customers get an order, or where a service happens. */
export type Way = "pickup" | "delivery" | "yours" | "theirs";

const NICHES = {
  store: {
    kind: "product",
    ways: ["pickup", "delivery"],
    waysOn: ["pickup", "delivery"],
    prep: false,
    duration: false,
    waysTitle: "waysTitle_order",
    hoursTitle: "hoursTitle_open",
    itemName: "itemName_product",
    menu: "navOrders",
    bookings: false,
    business: "step_business_body_store",
    where: "where_store_body",
    offer: { title: "offer_store", body: "offer_store_body", cta: "offer_store_cta" },
  },
  // Restaurants and cloud kitchens use the order flow (D-182 item 6): products, with prep time.
  food: {
    kind: "product",
    ways: ["pickup", "delivery"],
    waysOn: ["pickup", "delivery"],
    prep: true,
    duration: false,
    waysTitle: "waysTitle_order",
    hoursTitle: "hoursTitle_open",
    itemName: "itemName_dish",
    menu: "navOrders",
    bookings: false,
    business: "step_business_body",
    where: "where_food_body",
    offer: { title: "offer_food", body: "offer_food_body", cta: "offer_food_cta" },
  },
  // At the customer's place: call-out area and hours.
  onsite: {
    kind: "service",
    ways: ["theirs", "yours"],
    waysOn: ["theirs"],
    prep: false,
    duration: true,
    waysTitle: "waysTitle_work",
    hoursTitle: "hoursTitle_work",
    itemName: "itemName_service",
    menu: "navJobs",
    bookings: true,
    business: "step_business_body",
    where: "where_onsite_body",
    offer: { title: "offer_onsite", body: "offer_onsite_body", cta: "offer_onsite_cta" },
  },
  // At the vendor's place: durations, prices and staff.
  appointments: {
    kind: "service",
    ways: ["yours", "theirs"],
    waysOn: ["yours"],
    prep: false,
    duration: true,
    waysTitle: "waysTitle_work",
    hoursTitle: "hoursTitle_work",
    itemName: "itemName_service",
    menu: "navCalendar",
    bookings: true,
    business: "step_business_body",
    where: "where_appointments_body",
    offer: {
      title: "offer_appointments",
      body: "offer_appointments_body",
      cta: "offer_appointments_cta",
    },
  },
} as const satisfies Record<
  Niche,
  {
    kind: "product" | "service";
    /** Step 2a's two switches, and which are on at first. */
    ways: readonly [Way, Way];
    waysOn: readonly Way[];
    /** A kitchen's prep time (step 2a). */
    prep: boolean;
    /** How long each service takes (step 3). */
    duration: boolean;
    waysTitle: keyof Messages;
    hoursTitle: keyof Messages;
    itemName: keyof Messages;
    menu: keyof Messages;
    bookings: boolean;
    business: keyof Messages;
    where: keyof Messages;
    offer: CardCopy;
  }
>;

/** A card's title, line and button label (message keys). */
export interface CardCopy {
  title: keyof Messages;
  body: keyof Messages;
  cta: keyof Messages;
}

// shortcut: no service or appointment page exists yet, so their vendors always see "Bookings open
// soon"; read the BOOKINGS_ENABLED flag (as agent-orchestrator's, D-177) when the first is built.
const BOOKINGS_ENABLED = false;

/**
 * "What do you do?" (D-182): each answer's niche and the one broad category apply stores, which
 * getVendor gives back (so the niche survives without a contract field, docs/PENDING.md). Other is
 * a store until staff reclassify it. shortcut: one broad category per group; finer ones (plumbing,
 * roofing, nails...) come with the documents step.
 */
export const GROUPS = {
  grocer: { niche: "store", category: "groceries" },
  specialty: { niche: "store", category: "specialty_food" },
  restaurant: { niche: "food", category: "restaurant" },
  home: { niche: "onsite", category: "home_services" },
  beauty: { niche: "appointments", category: "beauty" },
  wellness: { niche: "appointments", category: "wellness" },
  vehicle: { niche: "onsite", category: "vehicle_services" },
  other: { niche: "store", category: "other" },
} as const satisfies Record<string, { niche: Niche; category: string }>;
export type Group = keyof typeof GROUPS;

export interface Portal {
  niche: Niche | undefined;
  cards: StepId[];
  /** Each card's words, by niche (store copy only for stores). */
  copy: Record<StepId, CardCopy>;
  menu: (typeof NICHES)[Niche]["menu"] | undefined;
  bookingsSoon: boolean;
  /** Steps 2 and 3 (D-189): the niche's row, a store's until the niche is known. */
  ways: readonly [Way, Way];
  waysOn: readonly Way[];
  prep: boolean;
  duration: boolean;
  /** The vendor goes to the customer: a visit can carry a call-out fee (D-210). */
  visits: boolean;
  /** Which standard commission applies (step 3's "You earn"). */
  kind: "product" | "service";
  waysTitle: keyof Messages;
  hoursTitle: keyof Messages;
  itemName: keyof Messages;
}

const stepsOf = ({
  kind,
  ways,
  waysOn,
  prep,
  duration,
  waysTitle,
  hoursTitle,
  itemName,
}: (typeof NICHES)[Niche]) => ({
  kind,
  ways,
  waysOn,
  prep,
  duration,
  waysTitle,
  hoursTitle,
  itemName,
});

/** What a vendor's portal shows, from its answer (undefined: not answered yet). */
export function portalOf(group: Group | undefined): Portal {
  const entry = group === undefined ? undefined : GROUPS[group];
  const niche = entry?.niche;
  const row = niche === undefined ? undefined : NICHES[niche];
  return {
    niche,
    cards: [
      "business",
      // Every service vendor gets the optional licence card (D-196): it never blocks approval.
      ...(row?.kind === "service" ? (["licence"] as const) : []),
      "where",
      "catalogue",
      "payouts",
    ],
    copy: {
      business: {
        title: "step_business",
        body: row?.business ?? "step_business_body",
        cta: "cta_business",
      },
      licence: { title: "step_licence", body: "step_licence_body", cta: "cta_licence" },
      where: { title: "step_where", body: row?.where ?? "where_any_body", cta: "cta_where" },
      catalogue: row?.offer ?? { title: "offer_any", body: "offer_any_body", cta: "offer_any_cta" },
      payouts: { title: "step_payouts", body: "step_payouts_body", cta: "cta_payouts" },
    },
    menu: row?.menu,
    bookingsSoon: row !== undefined && row.bookings && !BOOKINGS_ENABLED,
    visits: niche === "onsite",
    ...stepsOf(row ?? NICHES.store),
  };
}

/** The group from the store's categories (getVendor), when one is a group's category. */
export function groupOf(categories: readonly string[]): Group | undefined {
  return (Object.keys(GROUPS) as Group[]).find((g) => categories.includes(GROUPS[g].category));
}

const GROUP_KEY = "vp-group";

/** The answer, kept in the browser until the token carries the store (D-023). Display only. */
export function rememberGroup(storage: Pick<Storage, "setItem">, group: Group): void {
  storage.setItem(GROUP_KEY, group);
}

export function forgetGroup(storage: Pick<Storage, "removeItem">): void {
  storage.removeItem(GROUP_KEY);
}

export function recallGroup(storage: Pick<Storage, "getItem">): Group | undefined {
  const value = storage.getItem(GROUP_KEY);
  return value !== null && Object.hasOwn(GROUPS, value) ? (value as Group) : undefined;
}

export const PROVINCES = [
  "AB",
  "BC",
  "MB",
  "NB",
  "NL",
  "NS",
  "NT",
  "NU",
  "ON",
  "PE",
  "QC",
  "SK",
  "YT",
] as const;
export type Province = (typeof PROVINCES)[number];

// shortcut: one timezone per province; Ontario west of 90°W, eastern Nunavut and parts of BC and
// Quebec differ. Ask for the timezone (or derive it from the geocoded point) once hours are set.
const TIMEZONES: Record<Province, string> = {
  AB: "America/Edmonton",
  BC: "America/Vancouver",
  MB: "America/Winnipeg",
  NB: "America/Moncton",
  NL: "America/St_Johns",
  NS: "America/Halifax",
  NT: "America/Yellowknife",
  NU: "America/Iqaluit",
  ON: "America/Toronto",
  PE: "America/Halifax",
  QC: "America/Toronto",
  SK: "America/Regina",
  YT: "America/Whitehorse",
};

export interface BusinessForm {
  group: Group | undefined;
  displayName: string;
  legalName: string;
  businessNumber: string;
  line1: string;
  line2: string;
  city: string;
  province: Province | undefined;
  postalCode: string;
}

export type FormErrors = Partial<Record<keyof BusinessForm, keyof Messages>>;

const POSTAL = /^([A-CEGHJ-NPRSTVXY]\d[A-CEGHJ-NPRSTV-Z]) ?(\d[A-CEGHJ-NPRSTV-Z]\d)$/;

/** Step 1's three screens and the fields each one asks (D-207: one question per screen). */
export type BusinessScreen = "what" | "names" | "where";
const SCREEN_FIELDS: Record<BusinessScreen, readonly (keyof BusinessForm)[]> = {
  what: ["group"],
  names: ["displayName", "legalName"],
  where: ["line1", "city", "province", "postalCode"],
};

/** What a screen still needs before the next one shows: applyBody's own checks, its fields only. */
export function screenErrors(form: BusinessForm, screen: BusinessScreen): FormErrors {
  const checked = applyBody(form, "");
  if (checked.ok) return {};
  return Object.fromEntries(
    SCREEN_FIELDS[screen].flatMap((key) => {
      const error = checked.errors[key];
      return error === undefined ? [] : [[key, error]];
    }),
  );
}

/** The form checked on the page (the service checks it again) and shaped as apply's input. */
export function applyBody(
  form: BusinessForm,
  idempotencyKey: string,
): { ok: true; body: Record<string, unknown> } | { ok: false; errors: FormErrors } {
  const v = (s: string) => s.trim();
  const errors: FormErrors = {};
  if (form.group === undefined) errors.group = "errGroup";
  for (const key of ["displayName", "legalName", "line1", "city"] as const) {
    if (v(form[key]) === "") errors[key] = "errRequired";
  }
  if (form.province === undefined) errors.province = "errProvince";
  const postal = POSTAL.exec(v(form.postalCode).toUpperCase());
  if (postal === null) errors.postalCode = "errPostalCode";
  if (
    form.group === undefined ||
    form.province === undefined ||
    postal === null ||
    Object.keys(errors).length > 0
  )
    return { ok: false, errors };
  const { category, niche } = GROUPS[form.group];
  return {
    ok: true,
    body: {
      kind: NICHES[niche].kind,
      legalName: v(form.legalName),
      displayName: v(form.displayName),
      ...(v(form.businessNumber) === "" ? {} : { businessNumber: v(form.businessNumber) }),
      categories: [category],
      location: {
        address: {
          line1: v(form.line1),
          ...(v(form.line2) === "" ? {} : { line2: v(form.line2) }),
          city: v(form.city),
          province: form.province,
          postalCode: `${postal[1] ?? ""} ${postal[2] ?? ""}`,
          country: "CA",
        },
        timezone: TIMEZONES[form.province],
      },
      idempotencyKey,
    },
  };
}
