import { digitRuns, luhn, REDACTED_CARD, words } from "@heydovo/sdk";

/**
 * The moderation filter for reviews and vendor replies (services/reviews-disputes-service/CLAUDE.md,
 * "Key logic"), and the card mask for every text this service stores (docs/ALGORITHMS.md §23: a
 * new door for a person's words). Deterministic code, no model: a review that may hold personal
 * data (an email, a web address, a phone number, a card) or abuse is held `hidden` for staff, never
 * refused, so a customer is never told their words were wrong (low friction).
 *
 * Card numbers are masked before anything is stored, whatever else happens: typed whole or in
 * groups (spaces or dashes between), 13 to 19 digits, passing Luhn (§15's card rule, without the
 * exposure check, which only messaging-gateway and mcp-connector may call, §23).
 */

export type HoldReason = "personal_data" | "abuse";

interface Group {
  digits: string;
  start: number;
  end: number;
}

/** Digit runs joined across single separators ("4111 1111-1111 1111"). */
function digitGroups(text: string): Group[] {
  const groups: Group[] = [];
  for (const run of digitRuns(text)) {
    const last = groups.at(-1);
    if (last !== undefined && /^[ \-.]{1,2}$/.test(text.slice(last.end, run.start))) {
      last.digits += run.digits;
      last.end = run.end;
    } else {
      groups.push({ digits: run.digits, start: run.start, end: run.end });
    }
  }
  return groups;
}

const isCard = (digits: string): boolean =>
  digits.length >= 13 && digits.length <= 19 && luhn(digits);

/** The text with every card number replaced by `[REDACTED_CARD]`. */
export function maskCards(text: string): string {
  let out = "";
  let at = 0;
  for (const group of digitGroups(text)) {
    if (!isCard(group.digits)) continue;
    out += text.slice(at, group.start) + REDACTED_CARD;
    at = group.end;
  }
  return out + text.slice(at);
}

const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/u;
const WEB = /(?:https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|ca|net|org|io|co|info|biz|me|app)\b)/iu;
/** Something the gateway or the agent already hid stands for a secret: never published. */
const HIDDEN_MARK = /\[(?:REDACTED|REDACTED_CARD)\]/u;

/** A phone number: 10 or 11 digits as one number (NANP), or `+` then 8 to 15. */
function hasPhone(text: string): boolean {
  return digitGroups(text).some((group) => {
    const plus = text.slice(Math.max(0, group.start - 1), group.start) === "+";
    const n = group.digits.length;
    return (n >= 10 && n <= 11) || (plus && n >= 8 && n <= 15);
  });
}

/**
 * Abuse words, English and French (a short starting list, matched as whole words after
 * normalisation). shortcut: the list is a stand-in until the owner gives the moderation policy
 * [CONFIRM]; anything it misses can still be hidden by support (`hideReview`).
 */
const ABUSE = new Set([
  "fuck",
  "fucking",
  "shit",
  "bitch",
  "asshole",
  "cunt",
  "bastard",
  "retard",
  "nigger",
  "faggot",
  "whore",
  "slut",
  "putain",
  "merde",
  "connard",
  "connasse",
  "salope",
  "encule",
  "batard",
  "tabarnak",
  "pute",
]);

/** Why a text is held for staff, or undefined when it may be published. */
export function holdReason(text: string | undefined): HoldReason | undefined {
  if (text === undefined) return undefined;
  if (HIDDEN_MARK.test(text) || EMAIL.test(text) || WEB.test(text) || hasPhone(text)) {
    return "personal_data";
  }
  if (digitGroups(text).some((group) => isCard(group.digits))) return "personal_data";
  if (words(text).some((word) => ABUSE.has(word))) return "abuse";
  return undefined;
}
