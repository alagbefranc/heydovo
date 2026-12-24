import { hex } from "./lib/bytes";

/**
 * The words for age-restricted goods (docs/CONTRACTS.md; D-221 item 18): a product, typed or
 * imported, whose text holds one is held back until its words change or the store says that word is
 * a mistake there. Pure (test/restricted-words.test.ts).
 */
export interface RestrictedWords {
  /** Words and phrases, in the form a store is shown. */
  words: readonly string[];
  /** Phrases taken out before the check ("root beer"). */
  safe: readonly string[];
}

/**
 * The one place the list lives. Empty until the owner approves one ([CONFIRM owner],
 * docs/PENDING.md "The menu import and the reports"): empty, it holds nothing back.
 */
export const RESTRICTED_WORDS: RestrictedWords = { words: [], safe: [] };

/** What the check reads of an item or a product. */
export interface CheckedText {
  name?: string | undefined;
  description?: string | undefined;
  sizeLabel?: string | undefined;
  brand?: string | undefined;
}

/** What nobody sees: joiners, soft hyphens, filler letters, control characters but for spaces. */
const UNSEEN = /\p{Default_Ignorable_Code_Point}|\p{Cf}|(?!\s)\p{Cc}/gu;

/**
 * A text as its words: capitals, accents, signs, letter widths and what nobody sees aside. Letters
 * and digits are words of their own ("Beer24"), in the list's phrases too.
 *
 * shortcut: a letter of another alphabet that looks the same, "B33r", "B.e.e.r" and words written as
 * one ("Beerpack") are not found. A person set on it can write around any list; to go further, add
 * the spelling to the list, or have a person look at the listings.
 */
const tokens = (text: string): string[] =>
  text
    .replace(UNSEEN, "")
    // The two signs that would turn into letters stuck to the word before them ("BeerTM").
    .replace(/[™℠]/g, " ")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll("œ", "oe")
    .replaceAll("æ", "ae")
    .match(/\p{L}+|\p{N}+/gu) ?? [];

/** Each field's words. The fields stay apart, so no phrase runs from one into the next. */
const fieldsOf = (text: CheckedText): string[][] =>
  [text.name, text.description, text.sizeLabel, text.brand].map((field) => tokens(field ?? ""));

/** The word itself or a simple plural of it: beers, whiskies, eaux. */
const isWord = (said: string, word: string): boolean =>
  said === word ||
  said === `${word}s` ||
  said === `${word}es` ||
  said === `${word}x` ||
  (word.endsWith("y") && said === `${word.slice(0, -1)}ies`);

/** Whether the phrase starts at `at`. */
const startsAt = (said: readonly string[], phrase: readonly string[], at: number): boolean =>
  phrase.every((word, i) => isWord(said[at + i] ?? "", word));

const holds = (said: readonly string[], phrase: readonly string[]): boolean =>
  phrase.length > 0 && said.some((_, at) => startsAt(said, phrase, at));

/** The text with each safe phrase as a gap, so what stood around it does not become a phrase. */
function without(said: readonly string[], safe: readonly (readonly string[])[]): string[] {
  const left = [...said];
  for (const phrase of safe) {
    if (phrase.length === 0) continue;
    for (let at = 0; at < left.length; at += 1) {
      if (startsAt(left, phrase, at)) left.fill("", at, at + phrase.length);
    }
  }
  return left;
}

/**
 * The words of the list this text holds, as the list writes them. A listed phrase that holds a safe
 * one inside it ("hard root beer") is looked for before the safe ones are taken out.
 */
export function matchedWords(list: RestrictedWords, text: CheckedText): string[] {
  if (list.words.length === 0) return [];
  const safe = list.safe.map(tokens);
  const fields = fieldsOf(text);
  const left = fields.map((field) => without(field, safe));
  return list.words.filter((word) => {
    const phrase = tokens(word);
    const isLonger = safe.some((one) => holds(phrase, one));
    return (isLonger ? fields : left).some((field) => holds(field, phrase));
  });
}

/**
 * The text a store's "this is a mistake" was said of, as a digest: the words the check sees, field
 * by field. Another capital or space is the same text; another word is not.
 */
export async function textKey(text: CheckedText): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(fieldsOf(text)));
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}
