/**
 * Get started steps 2 to 4 (D-180, D-189, D-191): pure, so the checks are tested without a page.
 * Step 2 is saved to the store through vendor-service `saveSetup` and read back with `getSetup`
 * (D-191); a form that could not be saved, and step 3 (no route an applicant can use yet,
 * docs/PENDING.md), are kept on this device (`localStorage`, `vp-draft-*`); step 4 waits for the
 * payout link to work end to end.
 */
import type { Lang, Messages } from "./i18n";
import { type Group, type Portal, type StepId, type Way, portalOf } from "./setup";

/** How many screens each card's wizard has (step 1 and step 2 are two each). */
const SCREENS: Record<StepId, number> = {
  business: 2,
  licence: 1,
  where: 2,
  catalogue: 1,
  payouts: 1,
};

/** Where a wizard screen sits on Get started's segmented line: every screen of every card. */
export function wizardProgress(
  group: Group | undefined,
  step: StepId,
  screen: number,
): { n: number; total: number } {
  const cards = portalOf(group).cards;
  const before = cards.slice(0, cards.indexOf(step)).reduce((sum, id) => sum + SCREENS[id], 0);
  return { n: before + screen + 1, total: cards.reduce((sum, id) => sum + SCREENS[id], 0) };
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

/** Dollars as typed ("12.50", "12,5", "$4", "4 $") in cents; undefined unless 0 < price ≤ $10,000. */
export function parsePrice(text: string): number | undefined {
  const m = /^\$?\s*(\d{1,5})(?:[.,](\d{1,2}))?\s*\$?$/.exec(text.trim());
  if (m === null) return undefined;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? "0").padEnd(2, "0"));
  return cents > 0 && cents <= MAX_CENTS ? cents : undefined;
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
  where: WhereDraft;
  catalogue: CatalogueDraft;
}
const KEY = { where: "vp-draft-where", catalogue: "vp-draft-catalogue" } as const;

export function saveDraft<K extends keyof Drafts>(
  storage: Pick<Storage, "setItem">,
  kind: K,
  draft: Drafts[K],
): void {
  storage.setItem(KEY[kind], JSON.stringify(draft));
}

/** Forgets a draft once the store has the step (D-191). */
export function dropDraft(storage: Pick<Storage, "removeItem">, kind: keyof Drafts): void {
  storage.removeItem(KEY[kind]);
}

const isTime = (v: unknown) => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isInt = (v: unknown) => Number.isInteger(v);

const CHECK: { [K in keyof Drafts]: (v: Record<string, unknown>) => boolean } = {
  where: (v) =>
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

/** The Get started steps kept on this device. */
export function savedSteps(storage: Pick<Storage, "getItem">): Set<StepId> {
  return new Set(
    (["where", "catalogue"] as const).filter((kind) => loadDraft(storage, kind) !== undefined),
  );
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
