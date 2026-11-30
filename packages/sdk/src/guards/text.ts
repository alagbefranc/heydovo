/**
 * Text normalisation shared by every guard: people type on phones. Case, accents, extra spaces and
 * punctuation are ignored (docs/ALGORITHMS.md §17); curly apostrophes become straight ones so
 * "wasn’t" and "wasn't" match. Nothing here decides anything; the guards do, in code.
 */
export function normalize(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[‘’ʼ]/g, "'")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The words of a normalised message. */
export const words = (text: string): string[] =>
  normalize(text)
    .split(" ")
    .filter((word) => word !== "");

/** A message carrying something the gateway hid (docs/ALGORITHMS.md §15). */
export const hasRedaction = (text: string): boolean => /\[(REDACTED|REDACTED_CARD)\]/i.test(text);

/**
 * A question or a "no" sign anywhere: "ready?", "cancel?", "yes 👎". Normalising strips these, so
 * every guard that acts checks this first; a message that asks or refuses is never a command or an
 * approval.
 */
export const hasQuestionOrNegation = (text: string): boolean =>
  /[?？؟¿⸮]|\u{1F44E}|❌|\u{1F6AB}|✖|⛔|\u{1F645}|\u{1F6D1}/u.test(text.normalize("NFKC"));

/**
 * Only letters, digits, spaces and . , : ! ' ’ - (after NFKC). Every guard that acts requires it:
 * a question mark of any script (? ？ ؟ ¿ ‽ ❓ ;), a "no" sign or any other symbol means the message
 * is not acted on by a guard (the agent asks instead). A whitelist, so a new symbol fails closed.
 */
export const isPlainText = (text: string): boolean =>
  /^[\p{L}\p{N}\s.,:!'\u2019-]+$/u.test(text.normalize("NFKC"));
