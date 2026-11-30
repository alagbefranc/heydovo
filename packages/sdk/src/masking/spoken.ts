/**
 * Spoken digits in voice transcripts (docs/ALGORITHMS.md §23): "four eight two one", "quatre huit
 * deux un", "forty-eight twenty-one", "double four", "4,821" are read as digits, so a PIN said on a
 * call is caught like a typed one. `maskTranscript` uses them only to find secrets: what is not
 * hidden keeps its words. Only runs that make 4 or more digits count: a lone "one", "un" or "neuf"
 * (also "new") stays a word. Words that only sound like digits ("for", "to", "too", "ate", "oh",
 * "won") count between single digits or before one, never before a ten, a teen or a numeral
 * ("five to ten", "4 for 20"). Fillers ("um", "euh") inside a run are skipped.
 * [CONFIRM the French forms with a native speaker, FRENCH_COPY]
 */

const UNITS: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  nought: 0,
  niner: 9,
  un: 1,
  une: 1,
  deux: 2,
  trois: 3,
  quatre: 4,
  cinq: 5,
  sept: 7,
  huit: 8,
  neuf: 9,
};

const HOMOPHONES: Readonly<Record<string, number>> = {
  oh: 0,
  o: 0,
  won: 1,
  to: 2,
  too: 2,
  for: 4,
  ate: 8,
};

const TEENS: Readonly<Record<string, number>> = {
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  dix: 10,
  onze: 11,
  douze: 12,
  treize: 13,
  quatorze: 14,
  quinze: 15,
  seize: 16,
};

const TENS: Readonly<Record<string, number>> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
  vingt: 20,
  trente: 30,
  quarante: 40,
  cinquante: 50,
  soixante: 60,
};

interface Word {
  word: string;
  start: number;
  end: number;
}

const FILLERS = new Set(["um", "umm", "uh", "uhh", "er", "erm", "hmm", "euh", "heu"]);

/** A word, lower case, accents kept for zéro only (it is the one accented digit word). */
function wordsOf(text: string): Word[] {
  const out: Word[] = [];
  // Numerals are whole tokens: "10" is ten, never "1" then "0"; only a single digit joins a run.
  // A numeral with thousands commas ("4,821", as speech-to-text writes a number) is one token.
  // Digits joined by invisible characters ("4\u200B111", a keycap) are one numeral, so a typed
  // number's first digit never joins a spoken run.
  const tokens =
    /[\p{L}]+|[0-9]{1,3}(?:,[0-9]{3})+(?![0-9])|[0-9](?:[\p{Cf}\p{M}]*[\p{Nd}\p{No}])*/gu;
  for (const match of text.matchAll(tokens)) {
    const raw = match[0].toLowerCase();
    const word = /^[0-9]/.test(raw)
      ? raw.replace(/[\p{Cf}\p{M}]/gu, "")
      : raw === "zéro"
        ? "zero"
        : raw.normalize("NFD").replace(/\p{M}/gu, "");
    out.push({ word, start: match.index, end: match.index + match[0].length });
  }
  return out;
}

/**
 * Spaces, hyphens, commas or periods between two number words keep a run going. Transcripts often
 * put a period inside a spoken PIN ("four eight. two one"); missing a PIN is worse than an extra
 * check on an ordinary number.
 */
const joins = (text: string, a: Word, b: Word): boolean =>
  /^[\s,.;:\-\u2013\u2014\u2026]*$/.test(text.slice(a.end, b.start));

/**
 * Reads one number group at `index`: returns its digits and how many words it used, or undefined.
 * `anchored` says whether the run already has a real number word (homophones need one).
 */
function readGroup(
  words: readonly Word[],
  index: number,
  anchored: boolean,
): { digits: string; used: number } | undefined {
  const word = words[index]?.word;
  const next = words[index + 1]?.word;
  const after = words[index + 2]?.word;
  if (word === undefined) return undefined;

  // "double four", "triple six", "double quatre", "double oh".
  if ((word === "double" || word === "triple") && next !== undefined) {
    const zero = next === "oh" || next === "o" ? 0 : undefined;
    const value = UNITS[next] ?? zero ?? (anchored ? HOMOPHONES[next] : undefined);
    if (value !== undefined)
      return { digits: String(value).repeat(word === "double" ? 2 : 3), used: 2 };
  }
  // French 70-99: "soixante-dix(-sept)", "quatre-vingt(s)(-dix)(-sept)".
  if (word === "quatre" && (next === "vingt" || next === "vingts")) {
    if (after === "dix") {
      const unit = UNITS[words[index + 3]?.word ?? ""];
      return unit !== undefined && unit > 0
        ? { digits: String(90 + unit), used: 4 }
        : { digits: "90", used: 3 };
    }
    const teen = TEENS[after ?? ""];
    if (teen !== undefined) return { digits: String(80 + teen), used: 3 };
    const unit = UNITS[after ?? ""];
    if (unit !== undefined && unit > 0) return { digits: String(80 + unit), used: 3 };
    return { digits: "80", used: 2 };
  }
  if (word === "soixante" && next === "dix") {
    const unit = UNITS[after ?? ""];
    return unit !== undefined && unit > 0
      ? { digits: String(70 + unit), used: 3 }
      : { digits: "70", used: 2 };
  }
  if (word === "soixante" && next !== undefined && TEENS[next] !== undefined) {
    return { digits: String(60 + (TEENS[next] ?? 0)), used: 2 };
  }
  // French "dix-sept", "dix-huit", "dix-neuf".
  if (
    word === "dix" &&
    next !== undefined &&
    (next === "sept" || next === "huit" || next === "neuf")
  ) {
    return { digits: String(10 + (UNITS[next] ?? 0)), used: 2 };
  }
  // Tens with an optional unit: "forty-eight", "vingt-deux", "vingt et un".
  const tens = TENS[word];
  if (tens !== undefined) {
    if (next === "et" && (after === "un" || after === "une" || after === "onze")) {
      return { digits: String(tens + (after === "onze" ? 11 : 1)), used: 3 };
    }
    const unit = next === undefined ? undefined : UNITS[next];
    if (unit !== undefined && unit > 0) return { digits: String(tens + unit), used: 2 };
    return { digits: String(tens), used: 1 };
  }
  const teen = TEENS[word];
  if (teen !== undefined) return { digits: String(teen), used: 1 };
  const unit = UNITS[word];
  if (unit !== undefined) return { digits: String(unit), used: 1 };
  if (/^[0-9]$/.test(word)) return { digits: word, used: 1 };
  const homophone = HOMOPHONES[word];
  if (homophone !== undefined) {
    // After a single digit ("four for two one", "four eight two oh") or before one ("for eight two
    // one"), never next to "ten" or "twenty" ("ten to fifteen" is a range).
    if (anchored && !startsBigNumber(next)) return { digits: String(homophone), used: 1 };
    if (next !== undefined && isUnit(next)) return { digits: String(homophone), used: 1 };
  }
  return undefined;
}

const isUnit = (word: string): boolean => UNITS[word] !== undefined || /^[0-9]$/.test(word);
const THOUSAND = new Set(["thousand", "mille"]);

/** A ten, a teen, a numeral of 2+ digits, hundred or thousand: a homophone before it is a word. */
const startsBigNumber = (word: string | undefined): boolean =>
  word !== undefined &&
  (TENS[word] !== undefined ||
    TEENS[word] !== undefined ||
    /^[0-9]{2,}$/.test(word) ||
    THOUSAND.has(word) ||
    word === "hundred" ||
    word === "cent" ||
    word === "cents");

/**
 * "hundred" after 1-9, or after 10-99 when no thousands were said ("forty eight hundred" is 4800);
 * French "cent(s)" only after 2-9 ("quatre cents"), since English "fifty cents" is money.
 */
function multipliesHundred(word: string | undefined, value: number, big: boolean): boolean {
  if (word === "hundred") return value >= 1 && value < (big ? 10 : 100);
  return (word === "cent" || word === "cents") && value >= 2 && value < 10;
}

/** A number from 1 to 99 said as words (no homophones, no "double"). */
function read99(
  words: readonly Word[],
  index: number,
): { value: number; used: number } | undefined {
  const word = words[index]?.word;
  if (word === undefined || word === "double" || word === "triple" || /^[0-9]$/.test(word)) {
    return undefined;
  }
  const group = readGroup(words, index, false);
  if (group === undefined || group.digits.length > 2) return undefined;
  return { value: Number(group.digits), used: group.used };
}

/**
 * A number said with "thousand" / "hundred" ("four thousand eight hundred twenty one", "quatre mille
 * huit cent vingt et un"), up to 999 999. Only when one of those words is there.
 */
function readCardinal(
  words: readonly Word[],
  index: number,
): { digits: string; used: number } | undefined {
  let at = index;
  let value = 0;
  let big = false;
  const thousands = read99(words, at);
  if (thousands !== undefined && THOUSAND.has(words[at + thousands.used]?.word ?? "")) {
    value += thousands.value * 1_000;
    at += thousands.used + 1;
    big = true;
  } else if (
    THOUSAND.has(words[at]?.word ?? "") &&
    (read99(words, at + 1) !== undefined || words[at + 1]?.word === "cent")
  ) {
    // "thousand" or "mille" alone counts only before more number words ("mille deux"); "Thousand
    // Island" or "mille mercis" stay words.
    value += 1_000;
    at += 1;
    big = true;
  }
  const hundreds = read99(words, at);
  if (
    hundreds !== undefined &&
    multipliesHundred(words[at + hundreds.used]?.word, hundreds.value, big)
  ) {
    value += hundreds.value * 100;
    at += hundreds.used + 1;
    big = true;
  } else if (words[at]?.word === "cent" && (big || read99(words, at + 1) !== undefined)) {
    // French "cent" alone is a hundred inside a number ("mille cent", "cent vingt"); after other
    // words ("fifty cent") it is money. English needs "one" before "hundred".
    value += 100;
    at += 1;
    big = true;
  }
  if (!big) return undefined;
  const andRest = words[at]?.word === "and" ? read99(words, at + 1) : undefined;
  if (andRest !== undefined) {
    value += andRest.value;
    at += andRest.used + 1;
  } else {
    const rest = read99(words, at);
    if (rest !== undefined) {
      value += rest.value;
      at += rest.used;
    }
  }
  return { digits: String(value), used: at - index };
}

export interface SpokenDigits {
  /** Offsets in the transcript of the words read as digits. */
  start: number;
  end: number;
  /** ASCII digits. In memory only, like every candidate. */
  digits: string;
  /** The digits of each spoken group ("forty-eight twenty-one" -> 48, 21). */
  groups: string[];
  /** For each group, whether a pause (a comma, period, semicolon, colon or dash) came before it. */
  pauses: boolean[];
}

/** The runs of 4+ spoken digits in a transcript, in order, not overlapping. Linear. */
export function spokenDigitReplacements(text: string): SpokenDigits[] {
  const words = wordsOf(text);
  const replacements: SpokenDigits[] = [];
  let index = 0;
  while (index < words.length) {
    const first = words[index];
    if (first !== undefined && /^[0-9]{1,3}(,[0-9]{3})+$/.test(first.word)) {
      const digits = first.word.replace(/,/g, "");
      replacements.push({
        start: first.start,
        end: first.end,
        digits,
        groups: [digits],
        pauses: [false],
      });
      index += 1;
      continue;
    }
    let digits = "";
    const groups: string[] = [];
    const pauses: boolean[] = [];
    let cursor = index;
    let last: Word | undefined;
    let joined: Word | undefined;
    let previousGroup = "";
    while (cursor < words.length) {
      const current = words[cursor];
      if (current === undefined || (joined !== undefined && !joins(text, joined, current))) break;
      // "four eight um two one": a filler inside a run is skipped, never its first or last word.
      if (last !== undefined && FILLERS.has(current.word)) {
        joined = current;
        cursor += 1;
        continue;
      }
      // A homophone ("for", "to", "oh") counts right after a single digit.
      const group =
        readCardinal(words, cursor) ?? readGroup(words, cursor, previousGroup.length === 1);
      if (group === undefined) break;
      digits += group.digits;
      groups.push(group.digits);
      pauses.push(
        last !== undefined && /[,.;:\u2013\u2014\u2026]/u.test(text.slice(last.end, current.start)),
      );
      previousGroup = group.digits;
      last = words[cursor + group.used - 1];
      joined = last;
      cursor += group.used;
    }
    if (digits.length >= 4 && first !== undefined && last !== undefined) {
      replacements.push({ start: first.start, end: last.end, digits, groups, pauses });
      index = cursor;
    } else {
      index += 1;
    }
  }
  return replacements;
}

/** The transcript with its spoken digits written as digits (for tests and diagnostics). */
export function spokenDigitsToText(text: string): string {
  const replacements = spokenDigitReplacements(text);
  // One pass, so many replacements stay linear.
  const out: string[] = [];
  let at = 0;
  for (const replacement of replacements) {
    out.push(text.slice(at, replacement.start), replacement.digits);
    at = replacement.end;
  }
  out.push(text.slice(at));
  return out.join("");
}
