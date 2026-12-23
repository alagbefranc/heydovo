/**
 * Get started steps 2 to 4 (D-180, D-189, D-191): pure, so the checks are tested without a page.
 * Step 2 is saved to the store through vendor-service `saveSetup` and read back with `getSetup`
 * (D-191); a form that could not be saved, and step 3 (no route an applicant can use yet,
 * docs/PENDING.md), are kept on this device (`localStorage`, `vp-draft-*`); step 4 waits for the
 * payout link to work end to end.
 */
import type { Lang, Messages } from "./i18n";
import {
  type BusinessForm,
  GROUPS,
  type Group,
  PROVINCES,
  type Portal,
  type StepId,
  type Way,
  forgetGroup,
  portalOf,
} from "./setup";

/** How many screens each card's wizard has. */
const SCREENS: Record<StepId, number> = {
  business: 3,
  licence: 1,
  where: 2,
  catalogue: 1,
  payouts: 1,
};

/** The setup's three parts, as its opening page names them (D-207). */
const PARTS: readonly (readonly StepId[])[] = [
  ["business", "licence"],
  ["where", "catalogue"],
  ["payouts"],
];
export const PART_COUNT = PARTS.length;

/**
 * Where a wizard screen sits: `n` of `total` screens (what a screen reader hears) and how much of
 * the three-part line is filled (0 to 3, each part whole when its last screen shows).
 */
export function wizardProgress(
  group: Group | undefined,
  step: StepId,
  screen: number,
): { n: number; total: number; filled: number } {
  const cards = portalOf(group).cards;
  const count = (ids: readonly StepId[]) => ids.reduce((sum, id) => sum + SCREENS[id], 0);
  const n = count(cards.slice(0, cards.indexOf(step))) + screen + 1;
  const part = PARTS.findIndex((ids) => ids.includes(step));
  const own = cards.filter((id) => PARTS[part]?.includes(id));
  const inPart = count(own.slice(0, own.indexOf(step))) + screen + 1;
  return { n, total: count(cards), filled: part + inPart / count(own) };
}

/**
 * The platform's standard commission (`Settings.commissionBps`, held to it by a test), on the
 * price before tax. What a vendor earns is shown as the standard rate: a store may have its own,
 * which no route gives the portal yet, and only the ledger decides what is paid.
 */
export const STANDARD_COMMISSION_BPS = { product: 500, service: 800 } as const;
type Kind = keyof typeof STANDARD_COMMISSION_BPS;

/** The price less the standard commission, rounded as the wallet rounds it (half a cent up). */
export function earnsCents(priceCents: number, kind: Kind): number {
  return priceCents - Math.floor((priceCents * STANDARD_COMMISSION_BPS[kind] + 5_000) / 10_000);
}

export function rateLabel(lang: Lang, kind: Kind): string {
  return `${String(STANDARD_COMMISSION_BPS[kind] / 100)}${lang === "fr" ? "\u00a0" : ""}%`;
}

/** One weekday's row, as the contract numbers them (0 is Sunday). */
export interface DayHours {
  weekday: number;
  open: boolean;
  opens: string;
  closes: string;
}

export interface WhereDraft {
  ways: Way[];
  /** A kitchen's prep time (step 2a, food only); null while its field is empty. */
  prepMinutes: number | null;
  /** How far a service travels (step 2a, when it goes to the customer); null while empty. */
  travelKm: number | null;
  hours: DayHours[];
  /** Left by "Save and exit" (D-207): never sent, so never counted as a finished step. */
  partial?: boolean;
}

/** What vendor-service takes (D-191): a kitchen's prep time and a service's travel radius. */
export const PREP_RANGE = { min: 5, max: 240 } as const;
export const TRAVEL_RANGE = { min: 1, max: 100 } as const;

/** Monday first; Monday to Saturday 9 to 6, Sunday closed. */
export function defaultWhere(portal: Portal): WhereDraft {
  return {
    ways: [...portal.waysOn],
    prepMinutes: 20,
    travelKm: 15,
    hours: [1, 2, 3, 4, 5, 6, 0].map((weekday) => ({
      weekday,
      open: weekday !== 0,
      opens: "09:00",
      closes: "18:00",
    })),
  };
}

/** A field's message key: `ways`, `days`, `day<weekday>`, an item's `name` and `price`, `items`. */
export type StepErrors = Partial<
  Record<
    "ways" | "prep" | "travel" | "days" | `day${number}` | "name" | "price" | "items",
    keyof Messages
  >
>;

const within = (n: number | null, range: { min: number; max: number }): boolean =>
  n !== null && Number.isInteger(n) && n >= range.min && n <= range.max;

/** One way at least; a kitchen's prep time and, at the customer's place, the radius in range. */
export function waysErrors(draft: WhereDraft, portal: Portal): StepErrors {
  const errors: StepErrors = {};
  if (draft.ways.length === 0) errors.ways = "errWays";
  if (portal.prep && !within(draft.prepMinutes, PREP_RANGE)) errors.prep = "errPrep";
  if (draft.ways.includes("theirs") && !within(draft.travelKm, TRAVEL_RANGE))
    errors.travel = "errTravel";
  return errors;
}

/** At least one open day, and each open day closes after it opens (`day<weekday>`). */
export function hoursErrors(draft: WhereDraft): StepErrors {
  const open = draft.hours.filter((h) => h.open);
  if (open.length === 0) return { days: "errNoDays" };
  return Object.fromEntries(
    open
      .filter((h) => h.opens >= h.closes)
      .map((h) => [`day${String(h.weekday)}`, "errHoursOrder"]),
  );
}

/** A close typed as 12 am is the end of that day: the contract's day ends at 23:59. */
export function asClosing(time: string): string {
  return time === "00:00" ? "23:59" : time;
}

export interface Item {
  name: string;
  priceCents: number;
  /** How long a service takes, in minutes (services only). */
  minutes?: number;
}

export interface CatalogueDraft {
  items: Item[];
}

export const SERVICE_MINUTES = [15, 30, 45, 60, 90, 120, 180, 240] as const;
const MAX_CENTS = 1_000_000;
const MAX_NAME = 120;

/**
 * Dollars as typed ("12.50", "12,5", "$4", "4 $") in cents; undefined unless 0 < price ≤ `max`
 * (set-up's $10,000).
 */
export function parsePrice(text: string, max: number = MAX_CENTS): number | undefined {
  const m = /^\$?\s*(\d{1,5})(?:[.,](\d{1,2}))?\s*\$?$/.exec(text.trim());
  if (m === null) return undefined;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? "0").padEnd(2, "0"));
  return cents > 0 && cents <= max ? cents : undefined;
}

export function itemErrors(name: string, price: string): StepErrors {
  const errors: StepErrors = {};
  if (name.trim() === "") errors.name = "errRequired";
  else if (name.trim().length > MAX_NAME) errors.name = "errTooLong";
  if (parsePrice(price) === undefined) errors.price = "errPrice";
  return errors;
}

export function minutesLabel(lang: Lang, minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${String(m)} min`;
  if (lang === "fr") return m === 0 ? `${String(h)} h` : `${String(h)} h ${String(m)}`;
  return m === 0 ? `${String(h)} hr` : `${String(h)} hr ${String(m)} min`;
}

export function priceLabel(lang: Lang, cents: number): string {
  return new Intl.NumberFormat(lang === "fr" ? "fr-CA" : "en-CA", {
    style: "currency",
    currency: "CAD",
  }).format(cents / 100);
}

interface Drafts {
  business: BusinessForm;
  where: WhereDraft;
  catalogue: CatalogueDraft;
}
const KEY = {
  business: "vp-draft-business",
  where: "vp-draft-where",
  catalogue: "vp-draft-catalogue",
} as const;

export function saveDraft<K extends keyof Drafts>(
  storage: Pick<Storage, "setItem">,
  kind: K,
  draft: Drafts[K],
): void {
  storage.setItem(KEY[kind], JSON.stringify(draft));
}

/**
 * Step 1's answers for "Save and exit" (D-207): nothing is on the server before the application,
 * so they stay in this browser until it is sent, the person signs out or someone else signs in
 * (`claimDevice`). Never the business number; an empty form keeps nothing and clears an old copy.
 */
export function saveBusiness(
  storage: Pick<Storage, "setItem" | "removeItem">,
  form: BusinessForm,
): void {
  const kept = { ...form, businessNumber: "" };
  if (Object.values(kept).some((v) => (v ?? "").trim() !== ""))
    saveDraft(storage, "business", kept);
  else dropDraft(storage, "business");
}

/** Forgets a draft once the store has the step (D-191). */
export function dropDraft(storage: Pick<Storage, "removeItem">, kind: keyof Drafts): void {
  storage.removeItem(KEY[kind]);
}

const WHO = "vp-who";

/**
 * Called once an email's password or code was accepted: the answers kept on this device are the
 * last person's unless it is the same one, so anyone else starts empty (D-207). The person is 8 hex
 * digits of the email's SHA-256, never the email. With nobody known yet, only step 1's names and
 * address go. A tidy-up of this browser, never a check: it decides nothing about access, and a
 * storage or a browser that refuses never stops the sign-in.
 */
export async function claimDevice(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  email: string,
): Promise<void> {
  try {
    const last = storage.getItem(WHO);
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(email.trim().toLowerCase()),
    );
    const who = [...new Uint8Array(digest, 0, 4)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (last === who) return;
    dropDraft(storage, "business");
    if (last !== null) {
      dropDraft(storage, "where");
      dropDraft(storage, "catalogue");
      forgetGroup(storage);
    }
    storage.setItem(WHO, who);
  } catch {
    // Nothing kept, or nothing this browser lets the page change.
  }
}

const isTime = (v: unknown) => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isInt = (v: unknown) => Number.isInteger(v);

const CHECK: { [K in keyof Drafts]: (v: Record<string, unknown>) => boolean } = {
  business: (v) =>
    (v["group"] === undefined || Object.keys(GROUPS).includes(v["group"] as string)) &&
    (v["province"] === undefined || (PROVINCES as readonly unknown[]).includes(v["province"])) &&
    (
      [
        "displayName",
        "legalName",
        "businessNumber",
        "line1",
        "line2",
        "city",
        "postalCode",
      ] as const
    ).every((key) => typeof v[key] === "string"),
  where: (v) =>
    (v["partial"] === undefined || typeof v["partial"] === "boolean") &&
    Array.isArray(v["ways"]) &&
    v["ways"].every((w) => ["pickup", "delivery", "yours", "theirs"].includes(w as string)) &&
    isInt(v["prepMinutes"]) &&
    isInt(v["travelKm"]) &&
    Array.isArray(v["hours"]) &&
    v["hours"].length === 7 &&
    v["hours"].every(
      (h: Record<string, unknown>) =>
        isInt(h["weekday"]) &&
        typeof h["open"] === "boolean" &&
        isTime(h["opens"]) &&
        isTime(h["closes"]),
    ),
  catalogue: (v) =>
    Array.isArray(v["items"]) &&
    v["items"].every(
      (i: Record<string, unknown>) =>
        typeof i["name"] === "string" &&
        isInt(i["priceCents"]) &&
        (i["priceCents"] as number) > 0 &&
        (i["minutes"] === undefined || isInt(i["minutes"])),
    ),
};

/** A draft this page wrote, or undefined (storage is the browser's: read it as untrusted). */
export function loadDraft<K extends keyof Drafts>(
  storage: Pick<Storage, "getItem">,
  kind: K,
): Drafts[K] | undefined {
  const raw = storage.getItem(KEY[kind]);
  if (raw === null) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return undefined;
    return CHECK[kind](value as Record<string, unknown>) ? (value as Drafts[K]) : undefined;
  } catch {
    return undefined;
  }
}

/** Step 2's kept draft with only the ways this niche shows (it may come from another answer). */
export function keptWhere(
  storage: Pick<Storage, "getItem">,
  portal: Portal,
): WhereDraft | undefined {
  const kept = loadDraft(storage, "where");
  return kept === undefined
    ? undefined
    : { ...kept, ways: kept.ways.filter((w) => portal.ways.includes(w)) };
}

/** The Get started steps finished and kept on this device; one left halfway is still to do. */
export function savedSteps(storage: Pick<Storage, "getItem">): Set<StepId> {
  const steps = new Set<StepId>();
  const where = loadDraft(storage, "where");
  if (where !== undefined && where.partial !== true) steps.add("where");
  if (loadDraft(storage, "catalogue") !== undefined) steps.add("catalogue");
  return steps;
}

/** The form's ways and the contract's (vendor-service `SetupWay`, D-191). */
const TO_SERVER = {
  pickup: "pickup",
  delivery: "delivery",
  yours: "vendor_place",
  theirs: "customer_place",
} as const satisfies Record<Way, string>;
const FROM_SERVER = new Map<string, Way>(
  Object.entries(TO_SERVER).map(([form, server]) => [server, form as Way]),
);

/** Step 2 as vendor-service `saveSetup`'s body; the store comes from the session, never from here. */
export function setupBody(draft: WhereDraft, portal: Portal, idempotencyKey: string) {
  const ways = draft.ways.filter((w) => portal.ways.includes(w));
  return {
    ways: ways.map((w) => TO_SERVER[w]),
    ...(portal.prep ? { prepMinutes: draft.prepMinutes } : {}),
    ...(ways.includes("theirs") ? { travelRadiusM: (draft.travelKm ?? 0) * 1000 } : {}),
    hours: draft.hours
      .filter((h) => h.open)
      .map(({ weekday, opens, closes }) => ({ weekday, opens, closes })),
    idempotencyKey,
  };
}

/**
 * `getSetup`'s answer as the form, read as untrusted: undefined when nothing is saved yet (no
 * hours) or the answer is not one it can read. A day with two ranges shows its first.
 */
export function whereFromSetup(answer: unknown, portal: Portal): WhereDraft | undefined {
  if (typeof answer !== "object" || answer === null) return undefined;
  const { ways, hours, prepMinutes, travelRadiusM } = answer as Record<string, unknown>;
  if (!Array.isArray(ways) || !Array.isArray(hours) || hours.length === 0) return undefined;
  const formWays = ways.map((w) => FROM_SERVER.get(String(w)));
  const rows = hours as Record<string, unknown>[];
  const readable =
    formWays.every((w) => w !== undefined) &&
    rows.every(
      (h) =>
        isInt(h["weekday"]) &&
        (h["weekday"] as number) >= 0 &&
        (h["weekday"] as number) <= 6 &&
        isTime(h["opens"]) &&
        isTime(h["closes"]),
    );
  if (!readable) return undefined;
  const base = defaultWhere(portal);
  return {
    ways: portal.ways.filter((w) => formWays.includes(w)),
    prepMinutes: isInt(prepMinutes) ? (prepMinutes as number) : base.prepMinutes,
    travelKm: isInt(travelRadiusM) ? Math.round((travelRadiusM as number) / 1000) : base.travelKm,
    hours: base.hours.map((day) => {
      const saved = rows.find((h) => h["weekday"] === day.weekday);
      return saved === undefined
        ? { ...day, open: false }
        : { ...day, open: true, opens: String(saved["opens"]), closes: String(saved["closes"]) };
    }),
  };
}
