import type {
  ExposureResult as ExposureResultSchema,
  RedactionKind as RedactionKindSchema,
  SecretKind as SecretKindSchema,
} from "@heydovo/contracts";
import type { z } from "zod";

import { normalize } from "../guards/text";
import { digitRuns, luhn } from "./digits";
import type { DigitRun } from "./digits";
import { spokenDigitReplacements } from "./spoken";
import type { SpokenDigits } from "./spoken";

type ExposureResult = z.infer<typeof ExposureResultSchema>;
type RedactionKind = z.infer<typeof RedactionKindSchema>;
type SecretKind = z.infer<typeof SecretKindSchema>;

/**
 * Secret masking (docs/ALGORITHMS.md §15 and §23), one module for every door: messaging-gateway
 * (text, captions, location labels, contact cards, button text, voice transcripts) and
 * mcp-connector-service (tool arguments). It runs in memory before anything is stored, logged,
 * queued or sent to the AI. Two goals: a real PIN, OTP or card number never reaches storage, logs or
 * the AI; and an ordinary number (a house number, a buzzer code, a quantity) does not force a PIN
 * reset. The digits exist only inside this call: never in a result, an error or a log. Every step
 * is linear in the length of the text, so a long message cannot stall the gateway.
 */

export const REDACTED = "[REDACTED]";
export const REDACTED_CARD = "[REDACTED_CARD]";

/** Words that make nearby digits a secret (rule b), normalised, with plurals. */
export const SECRET_WORDS: readonly string[] = [
  "pin",
  "pins",
  "nip",
  "nips",
  "password",
  "passwords",
  "passcode",
  "passcodes",
  "mot de passe",
  "mots de passe",
  "otp",
  "otps",
  "verification code",
  "verification codes",
  "security code",
  "security codes",
  "code de verification",
  "code secret",
  "codes secrets",
];

export interface MaskContext {
  /** The sender has an open `pin_approve`, `setup` or `pin_reset` link (rule d). */
  openPinLink: boolean;
  /** That link is `setup` or `pin_reset`: a PIN is being chosen (template choice). */
  choosingPin: boolean;
}

/**
 * The exposure check: `auth.checkSecretExposure` for this sender, at most 3 candidates, 1 s in
 * total, never retried (the sdk client never retries it). Its arguments are never logged.
 */
export type ExposureCheck = (candidates: readonly string[]) => Promise<readonly ExposureResult[]>;

export type SecretTemplate =
  "secret.exposed_warning" | "secret.otp_in_chat" | "secret.reminder" | "secret.number_hidden";

export interface MaskResult {
  /** The text to store and forward. */
  text: string;
  /** What was hidden, kinds only (`message.received.redactions`). */
  redactions: RedactionKind[];
  /** Secrets to report with `security.secret_exposed`. */
  exposed: SecretKind[];
  /**
   * The check failed on a candidate next to a secret word: treated as a PIN (fail safe, §15). The
   * caller emits the event and asks auth-security to require a reset.
   */
  failSafePin: boolean;
  /** The template the agent sends first, if anything was hidden. */
  template: SecretTemplate | undefined;
}

type Rule = "only_digits" | "secret_word" | "bare_code" | "open_link";

/** A number as written, possibly in pieces ("48 21", "4-8-2-1"). */
interface Group {
  digits: string;
  start: number;
  end: number;
  parts: DigitRun[];
}

/**
 * What a candidate is made of. `run`: one digit run. `pieces`: small pieces read as one number
 * ("4 8 2 1"). `joined`: a whole group of pieces ("4829 13"). `reading`: another reading of pieces
 * (without a stray neighbour, or one half of a number given twice). The kind decides which rules may
 * use it. Every extra candidate costs one of the user's 5 non-matching comparisons a day (§15), so
 * pieces of a phone number are never candidates and other readings are made only where likely.
 */
type UnitKind = "run" | "pieces" | "joined" | "reading";

interface Unit extends Group {
  kind: UnitKind;
}

interface Candidate {
  unit: Unit;
  rule: Rule;
}

interface Span {
  start: number;
  end: number;
  replacement: string;
}

/** Pieces of one number: at most 2 separators (spaces of any kind, dots, dashes, invisibles). */
const PIECE_GAP = /^[\s\p{Zs}\p{Cf}\p{M}.\-‐-―]{1,2}$/u;
/** Next to a secret word, small pieces may also be split by one comma, slash or spaced dash. */
const WIDE_GAP = /^[\s\p{Zs}\p{Cf}\p{M}]{0,2}[,/\-‐-―][\s\p{Zs}\p{Cf}\p{M}]{0,2}$/u;
/** Groups of a card number: at most 3 separators, commas and slashes too ("4111 / 1111"). */
const CARD_GAP = /^[\s\p{Zs}\p{Cf}\p{M}.,/\-‐-―]{1,3}$/u;

type Joins = (gap: string, previous: DigitRun, next: DigitRun) => boolean;
const narrowJoin: Joins = (gap) => PIECE_GAP.test(gap);
/**
 * "4,8,2,1", "4, 8, 2, 1", "4/8/2/1", "4 - 8 - 2 - 1": single digits only, so a list ("2, 12, 30
 * bags") or a thousands comma ("1,250") is never joined.
 */
const wideJoin: Joins = (gap, previous, next) =>
  PIECE_GAP.test(gap) ||
  (previous.digits.length === 1 && next.digits.length === 1 && WIDE_GAP.test(gap));

/** Joins runs whose gaps join into groups. Linear. */
function groupRuns(text: string, runs: readonly DigitRun[], joins: Joins): Group[] {
  const groups: Group[] = [];
  for (const run of runs) {
    const last = groups.at(-1);
    const previous = last?.parts.at(-1);
    if (
      last !== undefined &&
      previous !== undefined &&
      joins(text.slice(last.end, run.start), previous, run)
    ) {
      last.digits += run.digits;
      last.end = run.end;
      last.parts.push(run);
    } else {
      groups.push({ digits: run.digits, start: run.start, end: run.end, parts: [run] });
    }
  }
  return groups;
}

/** The first digit of a card from a network people use here (Visa, Mastercard, Amex, Discover). */
const NETWORK = /^[2-6]/;

/** A 10-digit North American phone number: area code and exchange each start with 2-9. */
const NANP = /^[2-9][0-9]{2}[2-9]/;

/**
 * Could these group lengths be a card? A missed card is worse than a hidden number (§15), so any
 * way people write one counts: one piece; one digit at a time; a group of 4 and then groups of 2 to
 * 6 ("4-4-4-4", "4-6-5", "4-4-4-2", "4-4-5", "4-4-4-4-3"); or up to 3 groups starting with 5 or more
 * digits for 15-16 digits from a card network ("8-8", "6-10"). Never a phone number's shape (3-3-4,
 * or a 10-digit phone number first), so a run of phone numbers is not read as a card.
 */
function cardShaped(lengths: readonly number[], digits: string): boolean {
  if (lengths.length === 1) return true;
  if (lengths.every((length) => length === 1)) return true;
  for (let index = 2; index < lengths.length; index++) {
    if (lengths[index - 2] === 3 && lengths[index - 1] === 3 && lengths[index] === 4) return false;
  }
  const first = lengths[0] ?? 0;
  const last = lengths.at(-1) ?? 0;
  const middle = lengths.slice(1, -1);
  if (first === 4 && last <= 6 && middle.every((length) => length >= 2 && length <= 6)) return true;
  if (lengths.length > 3 || first < 5 || digits.length < 15 || digits.length > 16) return false;
  return NETWORK.test(digits) && !(first === 10 && NANP.test(digits));
}

/**
 * A single run longer than a card that holds one: a card with its expiry (and code) typed right
 * after it (20-26 digits from a card network: a 15-16 digit card, then a month 01-12), or the same
 * card pasted twice. A tracking number rarely is either.
 */
function holdsCard(digits: string): boolean {
  const withExpiry =
    digits.length >= 20 &&
    digits.length <= 26 &&
    NETWORK.test(digits) &&
    [16, 15].some((length) => {
      const month = Number(digits.slice(length, length + 2));
      return luhn(digits.slice(0, length)) && month >= 1 && month <= 12;
    });
  const half = digits.length / 2;
  const twice =
    digits.length >= 26 &&
    digits.length <= 38 &&
    digits.length % 2 === 0 &&
    digits.slice(0, half) === digits.slice(half) &&
    luhn(digits.slice(0, half));
  return withExpiry || twice;
}

/**
 * Card numbers (§15: 13 to 19 digits passing Luhn): in one piece or in groups split by up to three
 * separators of almost any kind; a longer run that holds a card is hidden whole. Linear: each start
 * looks at most 19 digits ahead.
 */
function findCards(text: string, runs: readonly DigitRun[]): { start: number; end: number }[] {
  const cards: { start: number; end: number }[] = [];
  for (const group of groupRuns(text, runs, (gap) => CARD_GAP.test(gap))) {
    const parts = group.parts;
    let index = 0;
    while (index < parts.length) {
      const first = parts[index];
      if (first !== undefined && first.digits.length > 19 && holdsCard(first.digits)) {
        cards.push({ start: first.start, end: first.end });
        index += 1;
        continue;
      }
      let digits = "";
      const lengths: number[] = [];
      let best = -1;
      for (let next = index; next < parts.length; next++) {
        const part = parts[next]?.digits ?? "";
        digits += part;
        lengths.push(part.length);
        if (digits.length > 19) break;
        if (digits.length >= 13 && cardShaped(lengths, digits) && luhn(digits)) best = next;
      }
      const last = parts[best];
      if (best >= 0 && first !== undefined && last !== undefined) {
        cards.push({ start: first.start, end: last.end });
        index = best + 1;
      } else {
        index += 1;
      }
    }
  }
  return cards;
}

const isLetter = (char: string | undefined): boolean => char !== undefined && /\p{L}/u.test(char);

/** Units and ordinals that make a number a quantity, a time or a rank, not a secret. */
const UNITS = new Set([
  "g",
  "kg",
  "mg",
  "lb",
  "lbs",
  "oz",
  "l",
  "ml",
  "cl",
  "x",
  "h",
  "hr",
  "hrs",
  "min",
  "mins",
  "s",
  "am",
  "pm",
  "km",
  "m",
  "cm",
  "mm",
  "st",
  "nd",
  "rd",
  "th",
  "e",
  "er",
  "eme",
  "re",
]);

/**
 * Units that may also follow after a space ("500 g", "1030 pm"). Single letters and words like "am"
 * or "re" count only glued to the number ("500g", "3rd"), so "4821 s'il vous plaît", "4821 am I
 * right" or "4821 e-transfer" keep the number a candidate.
 */
const SPACED_UNITS = new Set([
  "g",
  "kg",
  "mg",
  "lb",
  "lbs",
  "oz",
  "ml",
  "cl",
  "km",
  "cm",
  "mm",
  "min",
  "mins",
  "hr",
  "hrs",
  "pm",
]);

/**
 * A number standing on its own: not a ref like D4821 (exactly one letter right before it), not
 * money or a percentage ("$20", "25 %", "1 250 $"; "4821 $50" is a number and then money), not a
 * quantity, time or rank (500g, 500 g, 2pm, 1030 pm, 3rd). A word glued to it ("pin4821",
 * "yes4821", "4821ok") does not stop it. Constant time.
 */
function standsAlone(text: string, start: number, end: number, spacedUnits: boolean): boolean {
  const lead = Array.from(text.slice(Math.max(0, start - 4), start));
  const previous = lead.at(-1);
  if (isLetter(previous) && !isLetter(lead.at(-2))) return false;
  if (previous !== undefined && /[$€£¥]/u.test(previous)) return false;
  const tail = text.slice(end, end + 10);
  if (/^[\s\p{Zs}]?[$€£%](?!\p{Nd})/u.test(tail)) return false;
  const glued = /^\p{L}+/u.exec(tail)?.[0];
  if (glued !== undefined && glued.length < 6 && UNITS.has(normalize(glued))) return false;
  if (!spacedUnits) return true;
  const spaced = /^[\s\p{Zs}](\p{L}+)(?![\p{L}'\u2019])/u.exec(tail)?.[1];
  return !(spaced !== undefined && SPACED_UNITS.has(normalize(spaced)));
}

/** Words before "pin" that make it an object: "push-pin", "safety pin", "rolling pin". */
const OBJECT_PINS = new Set([
  "push",
  "safety",
  "bobby",
  "hair",
  "rolling",
  "drawing",
  "lapel",
  "tie",
  "hat",
]);

/**
 * The text as words for finding secret words: apostrophes, hyphens and digit/letter joins split
 * ("pin-code", "wallet-pin", "mot-de-passe", "pin's", "pin4821"), except a pin that is an object,
 * written right after its word with only a space or a hyphen ("push-pin", "safety pin"; not "my
 * hat. pin 4821" or "Bobby, pin 4821"). Linear: fixed words and one pass over the words.
 */
function wordView(text: string): string {
  const raw = text.split(/([\s\u2010\u2011-]+)/u);
  const words = raw.map((piece, index) => {
    const word = piece.toLowerCase();
    const before = raw[index - 2]?.toLowerCase() ?? "";
    const gap = raw[index - 1] ?? "";
    const object = (word === "pin" || word === "pins") && OBJECT_PINS.has(before);
    return object && /^(?: |-|\u2010|\u2011)$/u.test(gap) ? "objectpin" : piece;
  });
  return ` ${normalize(
    words
      .join("")
      .replace(/['\u2019\u2010\u2011-]/g, " ")
      .replace(/(\p{L})(\p{N})/gu, "$1 $2")
      .replace(/(\p{N})(\p{L})/gu, "$1 $2"),
  )} `;
}

/** The start of a phone number right before a 4-digit run: "416 555 ", "(416) 555-", "416.555.". */
const PHONE_HEAD =
  /(?<!\p{Nd})\p{Nd}{3}(?:\)[\s\p{Zs}.\-‐-―]{0,2}|[\s\p{Zs}.\-‐-―]{1,2})\p{Nd}{3}[\s\p{Zs}.\-‐-―]{1,2}$/u;

/** Is part `index` the last 4 digits of a phone number? Constant time: a short look back. */
function endsPhone(text: string, parts: readonly DigitRun[], index: number): boolean {
  const part = parts[index];
  if (part?.digits.length !== 4) return false;
  if (parts[index - 1]?.digits.length === 3 && parts[index - 2]?.digits.length === 3) return true;
  return PHONE_HEAD.test(text.slice(Math.max(0, part.start - 24), part.start));
}

const inRange = (value: string, low: number, high: number): boolean =>
  Number(value) >= low && Number(value) <= high;

/**
 * Year-month-day, or day and month in either order then a 2- or 4-digit year. Next to a secret word
 * or "code" only a 4-digit year makes a date, since a 6-digit code typed in pairs can look like one
 * ("otp 12-11-30").
 */
function isDate(x: string, y: string, z: string, fullYearOnly: boolean): boolean {
  const year = (value: string): boolean => value.length === 4 && inRange(value, 1900, 2099);
  const month = (value: string): boolean => value.length <= 2 && inRange(value, 1, 12);
  const day = (value: string): boolean => value.length <= 2 && inRange(value, 1, 31);
  if (x.length === 4) return year(x) && month(y) && day(z);
  if (!year(z) && (fullYearOnly || z.length !== 2)) return false;
  return (month(x) && day(y)) || (day(x) && month(y));
}

/**
 * Start offsets of the runs inside a date ("2026-11-30", "30/11/2026", "11.30.26"): three runs split
 * by the same single "-", "/" or ".", with a real month and day, not part of a longer chain. A date
 * is a longer number (§15), never a candidate; a 6-digit code typed in pairs ("48-29-13") is not a
 * date. Linear.
 */
function runsInDates(text: string, runs: readonly DigitRun[], fullYearOnly: boolean): Set<number> {
  const starts = new Set<number>();
  const separator = (a: DigitRun | undefined, b: DigitRun | undefined): string | undefined => {
    if (a === undefined || b === undefined) return undefined;
    const gap = text.slice(a.end, b.start);
    return /^[-/.\u2010-\u2015]$/u.test(gap) ? gap : undefined;
  };
  for (let index = 0; index + 2 < runs.length; index++) {
    const x = runs[index];
    const y = runs[index + 1];
    const z = runs[index + 2];
    if (x === undefined || y === undefined || z === undefined) continue;
    const gap = separator(x, y);
    if (gap === undefined || separator(y, z) !== gap) continue;
    if (separator(runs[index - 1], x) !== undefined) continue;
    if (separator(z, runs[index + 3]) !== undefined) continue;
    if (isDate(x.digits, y.digits, z.digits, fullYearOnly)) {
      starts.add(x.start);
      starts.add(y.start);
      starts.add(z.start);
    }
  }
  return starts;
}

const digitCount = (parts: readonly DigitRun[]): number =>
  parts.reduce((sum, part) => sum + part.digits.length, 0);

/**
 * Numbers typed in small pieces inside one group ("4 8 2 1", "48 21", "4-8-2-1"): each longest
 * stretch of 2+ pieces of at most 3 digits. Other readings: without a stray single digit at either
 * end ("4 8 2 1 2 bags", "2 48 21"), and one half of a number given twice ("4 8 2 1 4 8 2 1"). A
 * phone number's first groups are left out ("pin 4 8 2 1 555 0142" still yields 4821), and a price
 * or time ("12.50", "1,25") is never part of a stretch.
 */
function pieceStretches(text: string, group: Group): { parts: DigitRun[]; kind: UnitKind }[] {
  const out: { parts: DigitRun[]; kind: UnitKind }[] = [];
  const parts = group.parts;
  // "12.50", "1,25", "12:30": two pieces split by one dot, comma or colon, not part of a longer
  // chain ("48.29.13" is pieces).
  const gapAfter = (index: number): string => {
    const part = parts[index];
    const next = parts[index + 1];
    return part === undefined || next === undefined ? "" : text.slice(part.end, next.start);
  };
  const dotted = (gap: string): boolean => /^[.,:]$/.test(gap);
  const decimal = new Set<number>();
  parts.forEach((_, index) => {
    const pair = dotted(gapAfter(index)) && parts[index + 1]?.digits.length === 2;
    if (pair && !dotted(gapAfter(index - 1)) && !dotted(gapAfter(index + 1))) {
      decimal.add(index);
      decimal.add(index + 1);
    }
  });
  const small = (index: number): boolean =>
    !decimal.has(index) && (parts[index]?.digits.length ?? 4) <= 3;
  let index = 0;
  while (index < parts.length) {
    if (!small(index)) {
      index += 1;
      continue;
    }
    const stretch: DigitRun[] = [];
    while (index < parts.length && small(index)) {
      const part = parts[index];
      if (part !== undefined) stretch.push(part);
      index += 1;
    }
    if (stretch.length < 2 || digitCount(stretch) > 12) continue;
    const trimmed = [...stretch];
    if (parts[index]?.digits.length === 4) {
      for (let drop = 0; drop < 2 && trimmed.at(-1)?.digits.length === 3; drop++) trimmed.pop();
    }
    if (trimmed.length < 2) continue;
    out.push({ parts: trimmed, kind: "pieces" });
    for (const [rest, dropped] of [
      [trimmed.slice(0, -1), trimmed.at(-1)],
      [trimmed.slice(1), trimmed[0]],
    ] as const) {
      if (likelyReading(rest, dropped)) out.push({ parts: rest, kind: "reading" });
    }
    out.push(...halves(trimmed));
  }
  return out;
}

/**
 * Is the stretch without its end piece worth one more comparison? Only where a PIN is likely: a
 * 4-digit number beside a stray single digit ("4 8 2 1 2 bags", "2 48 21", "0 4 8 2 1"), or 4 to 6
 * single digits beside another number ("4 8 2 1 12 eggs"). "1 2 3 4 5 6" and "12 34 56" cost one.
 */
function likelyReading(rest: readonly DigitRun[], dropped: DigitRun | undefined): boolean {
  if (dropped === undefined || rest.length < 2) return false;
  const count = digitCount(rest);
  if (dropped.digits.length === 1) return count === 4;
  return count >= 4 && count <= 6 && rest.every((part) => part.digits.length === 1);
}

/** The two halves of a number given twice ("4 8 2 1 4 8 2 1"), each a reading. */
function halves(parts: readonly DigitRun[]): { parts: DigitRun[]; kind: UnitKind }[] {
  const digits = parts.map((part) => part.digits).join("");
  const half = digits.length / 2;
  if (digits.length < 8 || digits.length > 12 || digits.slice(0, half) !== digits.slice(half)) {
    return [];
  }
  let count = 0;
  let split = 0;
  while (split < parts.length && count < half) {
    count += parts[split]?.digits.length ?? 0;
    split += 1;
  }
  if (count !== half) return [];
  return [
    { parts: parts.slice(0, split), kind: "reading" },
    { parts: parts.slice(split), kind: "reading" },
  ];
}

const short = (digits: string): boolean => digits.length >= 4 && digits.length <= 6;

/** Two pieces split by one ".", "," or ":" ("12.50", "12:30"): a price or a time, not pieces. */
function isDecimal(text: string, parts: readonly DigitRun[]): boolean {
  const [first, second] = parts;
  return (
    parts.length === 2 &&
    first !== undefined &&
    second !== undefined &&
    /^[.,:]$/.test(text.slice(first.end, second.start))
  );
}
const overlaps = (a: Unit, b: Unit): boolean => a.start < b.end && b.start < a.end;

function findCandidates(
  text: string,
  runs: readonly DigitRun[],
  context: MaskContext,
): { candidates: Candidate[]; units: Unit[] } {
  const view = wordView(text);
  const secretWord = SECRET_WORDS.some((phrase) => view.includes(` ${phrase} `));
  const bareCode = view.includes(" code ") || view.includes(" codes ");
  const inDate = runsInDates(text, runs, secretWord || bareCode);

  // Every number that stands on its own is a unit, so a PIN can never hide by sitting next to
  // another number; so are numbers in pieces and whole groups of pieces.
  const units: Unit[] = [];
  const add = (parts: DigitRun[], kind: UnitKind): void => {
    const first = parts[0];
    const last = parts.at(-1);
    if (first === undefined || last === undefined) return;
    if (parts.some((part) => inDate.has(part.start))) return;
    if (!standsAlone(text, first.start, last.end, !secretWord && !bareCode)) return;
    const digits = parts.map((part) => part.digits).join("");
    units.push({ digits, start: first.start, end: last.end, parts, kind });
  };
  const groups = groupRuns(text, runs, narrowJoin);
  for (const group of groups) {
    group.parts.forEach((part, index) => {
      if (!endsPhone(text, group.parts, index)) add([part], "run");
    });
    if (group.parts.length > 1 && group.digits.length <= 8) add(group.parts, "joined");
  }
  for (const group of secretWord ? groupRuns(text, runs, wideJoin) : groups) {
    for (const stretch of pieceStretches(text, group)) add(stretch.parts, stretch.kind);
  }
  units.sort((a, b) => a.start - b.start || b.end - a.end);

  const candidates: Candidate[] = [];
  // (a) a message that is only 4-6 digits (spaces, separators and end punctuation aside).
  const lone = groups.length === 1 ? groups[0] : undefined;
  const loneOnly =
    lone !== undefined &&
    short(lone.digits) &&
    !isDecimal(text, lone.parts) &&
    /^[\s\p{Zs}\p{Cf}\p{M}.!-]*$/u.test(text.slice(0, lone.start) + text.slice(lone.end));
  if (loneOnly) {
    const kind: UnitKind = lone.parts.length > 1 ? "joined" : "run";
    const whole: Unit = { ...lone, kind };
    candidates.push({ unit: whole, rule: "only_digits" });
    // "0 4 8 2 1": the readings without a stray single digit too.
    for (const unit of units) {
      if (unit.kind === "reading" && short(unit.digits) && overlaps(unit, whole)) {
        candidates.push({ unit, rule: "only_digits" });
      }
    }
  } else if (secretWord) {
    // (b) any 4-8 digit unit.
    for (const unit of units) {
      if (unit.digits.length >= 4 && unit.digits.length <= 8) {
        candidates.push({ unit, rule: "secret_word" });
      }
    }
  } else if (bareCode) {
    // (c) any 4-6 digit unit but a whole group.
    for (const unit of units) {
      if (unit.kind !== "joined" && short(unit.digits))
        candidates.push({ unit, rule: "bare_code" });
    }
  } else if (context.openPinLink) {
    // (d) the first 4-6 digit number, with the other readings of the same pieces.
    const usable = (unit: Unit): boolean => unit.kind !== "joined" && short(unit.digits);
    const first = units.find(usable);
    if (first !== undefined) {
      for (const unit of units) {
        if (unit.start >= first.end) break;
        if (usable(unit) && overlaps(unit, first)) candidates.push({ unit, rule: "open_link" });
      }
    }
  }
  // The 3 check slots go in text order, the shorter reading first.
  candidates.sort((a, b) => a.unit.start - b.unit.start || a.unit.end - b.unit.end);
  return { candidates, units };
}

type Answer = ExposureResult | "failed";

interface Found {
  spans: Span[];
  redactions: Set<RedactionKind>;
  exposed: Set<SecretKind>;
  failSafePin: boolean;
}

/** Finds what to hide, with one check call. The spans are offsets into `text`. */
async function findSecrets(
  text: string,
  context: MaskContext,
  check: ExposureCheck,
): Promise<Found> {
  const runs = digitRuns(text);
  const cards = findCards(text, runs);
  // Runs and cards are both in text order: one pass, no nested search.
  const outsideCards: DigitRun[] = [];
  let cardIndex = 0;
  for (const run of runs) {
    while (cardIndex < cards.length && (cards[cardIndex]?.end ?? 0) <= run.start) cardIndex++;
    const card = cards[cardIndex];
    if (card === undefined || run.end <= card.start) outsideCards.push(run);
  }
  const { candidates, units } = findCandidates(text, outsideCards, context);

  // Up to 3 different numbers of 4-6 digits go to one check (a repeat shares its answer); 7-8
  // digits cannot be a PIN or OTP ("none"); a 4th different number is not sent ("unavailable").
  const sendable = [
    ...new Set(candidates.map((c) => c.unit.digits).filter((digits) => digits.length <= 6)),
  ];
  const sent = sendable.slice(0, 3);
  const answerOf = new Map<string, Answer>();
  if (sent.length > 0) {
    let results: readonly ExposureResult[] | undefined;
    try {
      results = await check(sent);
    } catch {
      // Never rethrown: the error could carry the digits. A failed check is handled by the table.
      results = undefined;
    }
    sent.forEach((digits, index) => {
      // A missing answer counts as a failed call (the sdk client rejects off-contract answers).
      const result = results?.[index];
      answerOf.set(digits, results === undefined || result === undefined ? "failed" : result);
    });
  }
  const answerFor = (digits: string): Answer =>
    digits.length > 6 ? "none" : (answerOf.get(digits) ?? "unavailable");

  const spans: Span[] = cards.map((card) => ({ ...card, replacement: REDACTED_CARD }));
  const redactions = new Set<RedactionKind>(cards.length > 0 ? ["card"] : []);
  const exposed = new Set<SecretKind>(cards.length > 0 ? ["card"] : []);
  let failSafePin = false;
  for (const candidate of candidates) {
    const answer = answerFor(candidate.unit.digits);
    const secret = candidate.rule === "secret_word";
    let kind: RedactionKind | undefined;
    if (answer === "pin" || answer === "otp") {
      kind = answer;
      exposed.add(answer);
    } else if (answer === "none") {
      kind = secret ? "other_secret" : undefined;
    } else if (answer === "unavailable") {
      kind = secret ? "other_secret" : "unchecked_number";
    } else if (secret) {
      // The check failed on a candidate next to a secret word: fail safe, treat it as a PIN.
      kind = "pin";
      exposed.add("pin");
      failSafePin = true;
    } else {
      kind = "unchecked_number";
    }
    if (kind !== undefined) {
      spans.push({ start: candidate.unit.start, end: candidate.unit.end, replacement: REDACTED });
      redactions.add(kind);
    }
  }

  // A number confirmed as the PIN or a live OTP is hidden everywhere it appears in the message,
  // candidate or not ("yes 4821 i said 4821", "pin 4821 order D4821").
  const confirmed = new Set(
    [...answerOf].filter(([, answer]) => answer === "pin" || answer === "otp").map(([d]) => d),
  );
  if (confirmed.size > 0) {
    for (const piece of [...units, ...outsideCards]) {
      if (confirmed.has(piece.digits)) {
        spans.push({ start: piece.start, end: piece.end, replacement: REDACTED });
      }
    }
  }
  return { spans, redactions, exposed, failSafePin };
}

function finish(text: string, found: Found, context: MaskContext): MaskResult {
  return {
    text: applySpans(text, found.spans),
    redactions: [...found.redactions],
    exposed: [...found.exposed],
    failSafePin: found.failSafePin,
    template: templateFor(found.redactions, context),
  };
}

export async function maskSecrets(
  text: string,
  context: MaskContext,
  check: ExposureCheck,
): Promise<MaskResult> {
  return finish(text, await findSecrets(text, context, check), context);
}

/**
 * A voice transcript (§23): spoken digits ("four eight two one", "4,821") are read as digits to
 * find secrets, and only what is hidden changes. Spoken numbers that are not hidden keep their
 * words, so reading ordinary speech as digits ("nine to five, five days") never alters what is
 * stored or what the AI sees.
 */
export async function maskTranscript(
  text: string,
  context: MaskContext,
  check: ExposureCheck,
): Promise<MaskResult> {
  // Cards first, read two ways: every spoken run written whole ("forty-one, eleven, …" is one
  // number), and written whole between pauses ("…, one two three" stays apart). A card said in
  // any groups or half typed and half spoken ("4111 1111 1111 one one one one") is found either
  // way. A spoken run with a card starting at one of its groups (after a PIN, or with its code
  // after it) is hidden whole.
  const spoken = spokenDigitReplacements(text);
  const found: Span[] = [];
  for (const write of [
    (run: SpokenDigits) => run.digits,
    (run: SpokenDigits) =>
      run.groups
        .map((group, index) => (index > 0 && run.pauses[index] ? ` ${group}` : group))
        .join(""),
  ]) {
    const reading = convert(text, spoken, write);
    for (const card of findCards(reading.text, digitRuns(reading.text))) {
      found.push({
        start: reading.back(card.start, "start"),
        end: reading.back(card.end, "end"),
        replacement: REDACTED_CARD,
      });
    }
  }
  for (const run of spoken) {
    if (cardInRun(run)) {
      found.push({ start: run.start, end: run.end, replacement: REDACTED_CARD });
    }
  }
  // Overlapping cards from the two readings become one.
  const cards: Span[] = [];
  for (const card of found.sort((a, b) => a.start - b.start)) {
    const last = cards.at(-1);
    if (last !== undefined && card.start <= last.end) last.end = Math.max(last.end, card.end);
    else cards.push({ ...card });
  }
  // The cards are blanked (same length, so offsets do not move) before looking for a PIN, so
  // their groups never take a check slot or reach the check.
  const parts: string[] = [];
  let at = 0;
  for (const card of cards) {
    parts.push(text.slice(at, card.start), "#".repeat(card.end - card.start));
    at = card.end;
  }
  parts.push(text.slice(at));
  const blanked = parts.join("");

  // The spoken groups stay apart ("4 8 2 1 2"), so pieces and their readings work as in text.
  const grouped = convert(blanked, spokenDigitReplacements(blanked), (spoken) =>
    spoken.groups.join(" "),
  );
  // Cards are looked for again here, on digits said one by one: a card said in one breath with
  // other digits ("4 1 1 1 … 1 4 8 2 1") is found at any start, and the PIN after it is checked.
  const secrets = await findSecrets(grouped.text, context, check);
  const spans = secrets.spans.map((span) => ({
    ...span,
    start: grouped.back(span.start, "start"),
    end: grouped.back(span.end, "end"),
  }));
  if (cards.length > 0) {
    spans.push(...cards);
    secrets.redactions.add("card");
    secrets.exposed.add("card");
  }
  return finish(text, { ...secrets, spans }, context);
}

/**
 * A card (15-16 digits from a card network, passing Luhn) starting at any of a spoken run's groups:
 * a card said after other digits ("pin forty-eight twenty-one, forty-one eleven …") or with its code
 * after it. A missed card is worse than a hidden number (§15), so every group start is tried. Linear:
 * two windows per group.
 */
function cardInRun(run: SpokenDigits): boolean {
  let offset = 0;
  for (const group of run.groups) {
    for (const size of [16, 15]) {
      const card = run.digits.slice(offset, offset + size);
      if (card.length === size && NETWORK.test(card) && luhn(card)) return true;
    }
    offset += group.length;
  }
  return false;
}

/**
 * The transcript with its spoken digits written by `write`, and a way back: an offset in the new
 * text, back in the transcript (inside a converted number, its edge). Linear, and a binary search
 * per offset.
 */
function convert(
  text: string,
  replacements: readonly SpokenDigits[],
  write: (spoken: SpokenDigits) => string,
): { text: string; back: (position: number, side: "start" | "end") => number } {
  const segments: { from: number; to: number; start: number; end: number }[] = [];
  const out: string[] = [];
  let at = 0;
  let length = 0;
  for (const replacement of replacements) {
    const before = text.slice(at, replacement.start);
    // Never glued to a typed digit ("1111four eight two one"): a space keeps the numbers apart.
    // A digit of any kind (circled, keycap), invisible characters aside, counts as touching.
    const left = /[\p{Nd}\p{No}][\p{Cf}\p{M}]*$/u.test(
      text.slice(Math.max(0, replacement.start - 66), replacement.start),
    );
    const right = /^[\p{Cf}\p{M}]*[\p{Nd}\p{No}]/u.test(
      text.slice(replacement.end, replacement.end + 66),
    );
    const written = `${left ? " " : ""}${write(replacement)}${right ? " " : ""}`;
    out.push(before, written);
    length += before.length;
    segments.push({
      from: length,
      to: length + written.length,
      start: replacement.start,
      end: replacement.end,
    });
    length += written.length;
    at = replacement.end;
  }
  out.push(text.slice(at));

  const back = (position: number, side: "start" | "end"): number => {
    let low = 0;
    let high = segments.length - 1;
    let found: (typeof segments)[number] | undefined;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const segment = segments[middle];
      if (segment !== undefined && segment.from <= position) {
        found = segment;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (found === undefined) return position;
    if (position === found.from) return found.start;
    if (position < found.to) return side === "start" ? found.start : found.end;
    return found.end + (position - found.to);
  };
  return { text: out.join(""), back };
}

/** Replaces the spans in one pass (overlaps merged), so many spans stay linear. */
function applySpans(text: string, spans: readonly Span[]): string {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: string[] = [];
  let cursor = 0;
  for (const span of sorted) {
    if (span.end <= cursor) continue;
    out.push(text.slice(cursor, Math.max(cursor, span.start)), span.replacement);
    cursor = span.end;
  }
  out.push(text.slice(cursor));
  return out.join("");
}

/** The template the agent sends first (docs/ALGORITHMS.md §15), from the kinds only. */
export function templateFor(
  redactions: ReadonlySet<RedactionKind> | readonly RedactionKind[],
  context: Pick<MaskContext, "choosingPin">,
): SecretTemplate | undefined {
  const kinds = new Set(redactions);
  if (kinds.has("pin") || kinds.has("card")) return "secret.exposed_warning";
  if (kinds.has("otp")) return "secret.otp_in_chat";
  if (kinds.has("other_secret")) return "secret.reminder";
  if (kinds.has("unchecked_number")) {
    return context.choosingPin ? "secret.reminder" : "secret.number_hidden";
  }
  return undefined;
}
