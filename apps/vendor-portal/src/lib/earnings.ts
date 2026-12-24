/**
 * The Earnings page's rules: which days a month is, the wallet's answers read field by field (an
 * amount that cannot be read is no figure at all, never a wrong one), and what each call sends. No
 * React; test/earnings.test.ts holds every body to the contract's own input. The store and the
 * person come from the session, and only the store's owner is answered (the Worker's
 * EARNINGS_ROUTES).
 *
 * A month is the store's own: the wallet cuts its days at midnight in the store's timezone and says
 * which one that was (D-220).
 */
import { LOCALE, localAt, nbsp } from "./home";
import { EARNINGS_TEXT } from "./earnings-i18n";
import { type Lang, fill } from "./i18n";
import { type StoreSummary, type VendorStatus, isTimezone, isoOf } from "./vendor";

/**
 * The page's feature flag, a public build value: off, there is no menu item, and the Worker, built
 * with the same value (scripts/build-stamp.mjs), answers neither the page nor its routes.
 */
export const EARNINGS_ENABLED = process.env["NEXT_PUBLIC_VP_EARNINGS_ENABLED"] === "true";

/** The stores the wallet answers (the contract's approved_or_inactive, D-047). */
const READS_EARNINGS: readonly VendorStatus[] = ["approved", "paused", "closed"];

export const hasEarnings = (status: VendorStatus): boolean => READS_EARNINGS.includes(status);

/** Where the menu item goes; undefined: none. Only the owner has one (D-167 Q3). */
export function earningsHref(
  lang: Lang,
  store: Pick<StoreSummary, "status" | "isOwner"> | undefined,
  enabled: boolean = EARNINGS_ENABLED,
): string | undefined {
  return enabled && store?.isOwner === true && hasEarnings(store.status)
    ? `/${lang}/earnings`
    : undefined;
}

// --- Months --------------------------------------------------------------------------------------

export interface Period {
  from: string;
  to: string;
}

/** "2026-12". */
export type Month = string;

/** A month's last date. */
function lastDay(month: Month): string {
  const [year = 0, m = 0] = month.split("-").map(Number);
  // Day 0 of the next month.
  return new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
}

/** How far back the page goes when the store's first day is not known. */
const MONTHS_UNKNOWN = 12;

/** The month a moment is in, on the store's calendar. */
export const monthAt = (timezone: string, ms: number): Month =>
  localAt(timezone, ms).date.slice(0, 7);

/** This month and every one back to the store's first, newest first, on the store's calendar. */
export function monthsOf(since: string | undefined, timezone: string, now: number): Month[] {
  const first = since === undefined ? undefined : monthAt(timezone, Date.parse(since));
  const months = [monthAt(timezone, now)];
  for (;;) {
    const last = months.at(-1) ?? "";
    if (first === undefined ? months.length === MONTHS_UNKNOWN : last <= first) return months;
    // The day before the month began.
    months.push(new Date(Date.parse(`${last}-01T00:00:00Z`) - 1).toISOString().slice(0, 7));
  }
}

/** A month's days, up to the store's today while it runs. */
export function monthPeriod(month: Month, timezone: string, now: number): Period {
  const [last, today] = [lastDay(month), localAt(timezone, now).date];
  return { from: `${month}-01`, to: last < today ? last : today };
}

/** From the store's first month to its today. */
export function lifetime(months: readonly Month[], timezone: string, now: number): Period {
  return { from: `${months.at(-1) ?? ""}-01`, to: localAt(timezone, now).date };
}

/** "December 2026", "décembre 2026": inside a sentence. */
export function monthText(month: Month, lang: Lang): string {
  return nbsp(
    new Intl.DateTimeFormat(LOCALE[lang], {
      timeZone: "UTC",
      month: "long",
      year: "numeric",
    }).format(new Date(`${month}-01T00:00:00Z`)),
  );
}

/** The same, alone on its line: "Décembre 2026". */
export function monthTitle(month: Month, lang: Lang): string {
  const text = monthText(month, lang);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const DAY = { month: "short", day: "numeric", year: "numeric" } as const;

/** "Dec 7–13, 2026". */
export function periodText(period: Period, lang: Lang): string {
  const at = (date: string): Date => new Date(`${date}T00:00:00Z`);
  return nbsp(
    new Intl.DateTimeFormat(LOCALE[lang], { ...DAY, timeZone: "UTC" }).formatRange(
      at(period.from),
      at(period.to),
    ),
  );
}

// --- What is asked -------------------------------------------------------------------------------

const API = "/api/wallet-payments-service";
export interface Call {
  path: string;
  body: Record<string, unknown>;
}

export const statementCall = (period: Period, format: "json" | "csv" = "json"): Call => ({
  path: `${API}/getVendorStatement`,
  body: { period, format },
});

/** The balance: the same whatever the days, so one is enough. */
export function heldCall(timezone: string, now: number): Call {
  const today = localAt(timezone, now).date;
  return { path: `${API}/getVendorEarnings`, body: { period: { from: today, to: today } } };
}

/** Two months of weekly payouts at a time. */
const PAYOUTS_PAGE = 8;
export const payoutsCall = (cursor?: string): Call => ({
  path: `${API}/listVendorPayouts`,
  body: { page: { limit: PAYOUTS_PAGE, ...(cursor === undefined ? {} : { cursor }) } },
});

// --- What is answered ----------------------------------------------------------------------------

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => typeof v === "object" && v !== null;
/** Whole cents, never less than none. */
const isCents = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

export interface Statement {
  salesCents: number;
  feeCents: number;
  /** What refunds made that month took off the store's credit, tax included (D-220). */
  refundsCents: number;
  taxCents: number;
  /** Sales and their tax, less the fee and those refunds (Home's "You earn"); below 0 when refunds of earlier sales are more. */
  earnedCents: number;
}

/** The timezone the wallet cut the days in; undefined when the answer does not say. */
export function readTimezone(answer: unknown): string | undefined {
  if (!isRecord(answer)) return undefined;
  const { timezone } = answer;
  return isTimezone(timezone) ? timezone : undefined;
}

/** getVendorStatement's lines, added up. */
export function readStatement(answer: unknown): Statement | undefined {
  if (!isRecord(answer) || answer["format"] !== "json" || !Array.isArray(answer["lines"])) {
    return undefined;
  }
  const sum: Statement = {
    salesCents: 0,
    feeCents: 0,
    refundsCents: 0,
    taxCents: 0,
    earnedCents: 0,
  };
  for (const line of answer["lines"] as unknown[]) {
    if (!isRecord(line)) return undefined;
    const { salesCents, commissionCents, refundsCents, taxCollectedCents } = line;
    if (
      !isCents(salesCents) ||
      !isCents(commissionCents) ||
      !isCents(refundsCents) ||
      !isCents(taxCollectedCents)
    ) {
      return undefined;
    }
    sum.salesCents += salesCents;
    sum.feeCents += commissionCents;
    sum.refundsCents += refundsCents;
    sum.taxCents += taxCollectedCents;
    sum.earnedCents += salesCents + taxCollectedCents - commissionCents - refundsCents;
  }
  return sum;
}

/** Nothing sold, charged, refunded or taxed. */
export const isQuiet = (s: Statement): boolean =>
  s.salesCents === 0 && s.feeCents === 0 && s.refundsCents === 0 && s.taxCents === 0;

/** What the month's sum is, under it. `isRunning`: the month is this one. */
export function earnedText(s: Statement, isRunning: boolean, lang: Lang): string {
  const t = EARNINGS_TEXT[lang];
  if (s.earnedCents < 0) return t.refundedMore;
  return isRunning ? t.earnedSoFar : t.earned;
}

/** The statement as a file. Its name becomes the download's, so only a plain one is taken. */
export function readFile(answer: unknown): { filename: string; csv: string } | undefined {
  if (!isRecord(answer) || answer["format"] !== "csv") return undefined;
  const { filename, csv } = answer;
  if (typeof filename !== "string" || !/^[a-z0-9-]{1,100}\.csv$/.test(filename)) return undefined;
  return typeof csv === "string" && csv !== "" ? { filename, csv } : undefined;
}

export interface Money {
  /** Earned, tax included, and not paid out. */
  heldCents: number;
  /** The part of it a customer's bank is looking into. */
  disputeCents: number;
}

/** What getVendorEarnings says of now, whatever the period asked. */
export function readMoney(answer: unknown): Money | undefined {
  if (!isRecord(answer)) return undefined;
  const { heldCents, inDisputeCents } = answer;
  return isCents(heldCents) && isCents(inDisputeCents)
    ? { heldCents, disputeCents: inDisputeCents }
    : undefined;
}

const PAYOUT_STATUSES = ["pending", "sent", "failed"] as const;
export interface Payout {
  id: string;
  period: Period;
  amountCents: number;
  status: (typeof PAYOUT_STATUSES)[number];
  sentAt: string | undefined;
}
export interface Payouts {
  items: Payout[];
  nextCursor: string | undefined;
}

const isDate = (v: unknown): v is string =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && isoOf(v) !== undefined;

function readPayout(row: unknown): Payout | undefined {
  if (!isRecord(row) || !isRecord(row["period"])) return undefined;
  const { payoutId, amountCents, status, sentAt } = row;
  const { from, to } = row["period"];
  if (typeof payoutId !== "string" || payoutId === "" || !isCents(amountCents)) return undefined;
  if (!isDate(from) || !isDate(to)) return undefined;
  if (sentAt !== undefined && isoOf(sentAt) === undefined) return undefined;
  const known = PAYOUT_STATUSES.find((s) => s === status);
  return known === undefined
    ? undefined
    : { id: payoutId, period: { from, to }, amountCents, status: known, sentAt: isoOf(sentAt) };
}

/** A page of payouts, newest first; one that cannot be read makes the page unreadable. */
export function readPayouts(answer: unknown): Payouts | undefined {
  if (!isRecord(answer) || !Array.isArray(answer["items"])) return undefined;
  const items: Payout[] = [];
  for (const row of answer["items"] as unknown[]) {
    const payout = readPayout(row);
    if (payout === undefined) return undefined;
    items.push(payout);
  }
  const { nextCursor } = answer;
  return { items, nextCursor: typeof nextCursor === "string" ? nextCursor : undefined };
}

/**
 * A payout's two lines: the day it left on the store's calendar, over the days it covers. The money
 * of one that did not leave is still in the balance (only a sent payout is taken off it), so its
 * note says so: the store must not add the two up.
 */
export function payoutLine(
  payout: Payout,
  timezone: string,
  lang: Lang,
): { label: string; note: string } {
  const t = EARNINGS_TEXT[lang];
  const { status, sentAt } = payout;
  const day = (at: string): string =>
    nbsp(
      new Intl.DateTimeFormat(LOCALE[lang], { ...DAY, timeZone: timezone }).format(Date.parse(at)),
    );
  const label =
    status === "sent" && sentAt !== undefined
      ? fill(t.payoutSentOn, { date: day(sentAt) })
      : t[`payout_${status}`];
  return {
    label,
    note: fill(status === "sent" ? t.payoutFor : t.payoutNotSent, {
      period: periodText(payout.period, lang),
    }),
  };
}
