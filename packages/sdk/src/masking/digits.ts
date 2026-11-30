/**
 * Digit runs in a text, read the way a person would: any script's decimal digits (fullwidth,
 * Arabic-Indic, Devanagari…) and number characters that stand for digits (circled ④, keycap 4️⃣)
 * count, and invisible or combining characters inside a number (zero-width spaces, joiners,
 * variation selectors, the keycap mark) do not split it. Each run keeps its span in the original
 * text, so redaction removes exactly the original characters.
 */

export interface DigitRun {
  /** ASCII digits. Exists only in memory; never logged, stored or attached to an error. */
  digits: string;
  start: number;
  end: number;
}

const DIGIT = /^\p{Nd}$/u;
const OTHER_NUMBER = /^\p{No}$/u;
/** Ignored inside a number: format characters and combining marks (U+FE0F, the keycap U+20E3). */
const INVISIBLE = /^[\p{Cf}\p{M}]$/u;

/** The value 0-9 of one decimal digit of any script (Unicode puts each script's digits in order). */
export function digitValue(char: string): number | undefined {
  if (!DIGIT.test(char)) return undefined;
  let code = char.codePointAt(0) ?? 0;
  let offset = 0;
  // Walk back to the start of this block of digits; blocks are runs of 10 (at most 50).
  while (offset < 60 && DIGIT.test(String.fromCodePoint(code - 1))) {
    code -= 1;
    offset += 1;
  }
  return offset % 10;
}

/** The digits a character stands for: "4", "④" -> "4", "⑩" -> "10"; otherwise undefined. */
function digitsOf(char: string): string | undefined {
  const value = digitValue(char);
  if (value !== undefined) return String(value);
  if (OTHER_NUMBER.test(char)) {
    const compat = char.normalize("NFKC");
    if (/^[0-9]{1,2}$/.test(compat)) return compat;
  }
  return undefined;
}

export function digitRuns(text: string): DigitRun[] {
  const runs: DigitRun[] = [];
  let current: DigitRun | undefined;
  let index = 0;
  for (const char of text) {
    const digits = digitsOf(char);
    if (digits !== undefined) {
      current ??= { digits: "", start: index, end: index };
      current.digits += digits;
      current.end = index + char.length;
    } else if (current !== undefined && INVISIBLE.test(char)) {
      current.end = index + char.length;
    } else if (current !== undefined) {
      runs.push(current);
      current = undefined;
    }
    index += char.length;
  }
  if (current !== undefined) runs.push(current);
  return runs;
}

/** Luhn check for card numbers. */
export function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index--) {
    let value = Number(digits[index]);
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}
