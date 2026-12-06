import type { DisplayLocale } from "@heydovo/ui";

/**
 * CAD amounts held as integer cents (CLAUDE.md rule 11), for the example order in the phone. The
 * same rules as packages/ui's money helpers (not exported from that package): Intl formats them,
 * so French reads "34,31 $" and English "$34.31", and anything that is not a safe integer throws.
 */

const formatters = new Map<DisplayLocale, Intl.NumberFormat>();

function assertCents(cents: number): void {
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError(`Money must be integer cents, got ${String(cents)}`);
  }
}

export function formatCad(cents: number, locale: DisplayLocale): string {
  assertCents(cents);
  let formatter = formatters.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "CAD",
      currencyDisplay: "narrowSymbol",
    });
    formatters.set(locale, formatter);
  }
  return formatter.format(cents / 100);
}

export function sumCents(amounts: readonly number[]): number {
  let total = 0;
  for (const cents of amounts) {
    assertCents(cents);
    total += cents;
  }
  return total;
}
