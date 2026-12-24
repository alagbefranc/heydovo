import { IMPORT_PRICE_TEXT_MAX } from "@heydovo/contracts";
import type { ImportFlag } from "@heydovo/contracts";
import type { z } from "zod";

/**
 * A cell of a store's file as the text that is kept and as a price. Pure (test/import-text.test.ts).
 * The rules are the vendor portal's CSV page's (apps/vendor-portal/src/lib/import-items.ts, D-224),
 * so the same text gives the same cents on both sides: a price that can be read two ways is never
 * guessed. A file is untrusted data: its text is only ever text.
 */

/** Its first sign makes a spreadsheet read a cell as a formula, in any width it is written. */
const STARTS_FORMULA = /^[=+\-@＝＋－＠\s\u200c\u200d]+/;

const tidy = (raw: string): string =>
  raw
    .normalize("NFC")
    // Half of a character: Postgres refuses it, and would refuse the row again on every retry.
    .replace(/\p{Cs}/gu, "\ufffd")
    // The two joiners are part of how some alphabets are written; no other unseen mark is.
    .replace(/(?![\u200c\u200d])\p{Cf}/gu, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim()
    // How a spreadsheet keeps the zeros in front of a code.
    .replace(/^="([^"]*)"$/, "$1");

/** One line, nothing unseen, and never with a sign in front that would start a formula. */
export const cellText = (raw: string): string => tidy(raw).replace(STARTS_FORMULA, "");

/** The most a price may be on the portal's forms: $99,999.99. */
const MAX_PRICE = 9_999_999;

/** Dollars and at most two decimals, above zero. */
function plainPrice(text: string): number | undefined {
  const m = /^(\d{1,5})(?:[.,](\d{1,2}))?$/.exec(text);
  if (m === null) return undefined;
  const cents = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  return cents > 0 && cents <= MAX_PRICE ? cents : undefined;
}

/** A whole number of thousands, with the comma or point that is not its decimal one. */
const GROUPED = [
  /^(\d{1,3}(?: \d{3})+)(?:[.,](\d{1,2}))?$/,
  /^(\d{1,3}(?:,\d{3})+)\.(\d{1,2})$/,
  /^(\d{1,3}(?:\.\d{3})+),(\d{1,2})$/,
];

/**
 * One price in dollars as cents, or undefined: "1,299" can be a thousand or three decimals, "2/$5"
 * is an offer, another currency is not ours to turn into dollars.
 */
export function cellCents(raw: string): number | undefined {
  const text = tidy(raw)
    .replace(/^(?:CAD|CA|C)?\s*\$\s*|^CAD\s*/i, "")
    .replace(/\s*\$?\s*(?:CAD)?$/i, "")
    // Tills keep four decimals.
    .replace(/^(\d+[.,]\d{2})00+$/, "$1")
    .replace(/^[.,](?=\d{1,2}$)/, "0.");
  for (const shape of GROUPED) {
    const m = shape.exec(text);
    if (m !== null) return plainPrice(`${(m[1] ?? "").replace(/\D/g, "")}.${m[2] ?? "0"}`);
  }
  return plainPrice(text);
}

/** A bare whole number: what a till that counts in cents writes, and dollars without cents too. */
const WHOLE = /^\d+(?: \d{3})*$/;

/** The price a cell says in one of those (read as dollars), or undefined: it says it another way. */
export const wholeCents = (raw: string): number | undefined =>
  WHOLE.test(tidy(raw)) ? cellCents(raw) : undefined;

export type PriceFlag = Extract<
  z.output<typeof ImportFlag>,
  "no_price" | "two_prices" | "market_price"
>;

/** "Market price", "MP", "prix du marché", "selon arrivage", "prix du jour"; accents are off. */
const MARKET = /\b(?:market|mkt|m\.?p|marche|arrivage|prix du jour)\b/i;

/** What a price cell says: one price, or why it has none. A cell too long to keep is never read. */
export function priceIn(raw: string): { cents: number } | { flag: PriceFlag } {
  if (raw.length > IMPORT_PRICE_TEXT_MAX) return { flag: "no_price" };
  const cents = cellCents(raw);
  if (cents !== undefined) return { cents };
  if (MARKET.test(raw.normalize("NFD").replace(/\p{M}/gu, ""))) return { flag: "market_price" };
  return { flag: (raw.match(/\d+(?:[.,]\d+)*/g) ?? []).length > 1 ? "two_prices" : "no_price" };
}
