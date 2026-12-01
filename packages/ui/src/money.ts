/**
 * Money display for CAD amounts held as integer cents (CLAUDE.md golden rule 11). Formatting goes
 * through Intl so French reads "14,99 $" and English "$14.99" (research.md §5.5), never hand-typed.
 */

export type DisplayLocale = "en-CA" | "fr-CA";

const formatters = new Map<DisplayLocale, Intl.NumberFormat>();

function formatter(locale: DisplayLocale): Intl.NumberFormat {
  let f = formatters.get(locale);
  if (f === undefined) {
    f = new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "CAD",
      currencyDisplay: "narrowSymbol",
    });
    formatters.set(locale, f);
  }
  return f;
}

/** Formats integer cents as Canadian dollars. Rejects anything that is not a safe integer. */
export function formatCad(cents: number, locale: DisplayLocale): string {
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError(`Money must be integer cents, got ${String(cents)}`);
  }
  return formatter(locale).format(cents / 100);
}

/** Sums integer cents exactly. */
export function sumCents(amounts: readonly number[]): number {
  let total = 0;
  for (const cents of amounts) {
    if (!Number.isSafeInteger(cents)) {
      throw new RangeError(`Money must be integer cents, got ${String(cents)}`);
    }
    total += cents;
  }
  return total;
}
