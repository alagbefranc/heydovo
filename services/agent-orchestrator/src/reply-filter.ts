/**
 * The reply filter (docs/ALGORITHMS.md §23): every model-written reply passes it before sending;
 * templates are code and are not filtered. It stops a leaked secret without breaking ordinary
 * numbers:
 * - an allow-set of digit runs for the turn: the customer's own (masked) words and the tool results;
 * - always allowed by shape: money, times and dates, order refs, quantities with a unit, our number;
 * - a standalone run of 4 to 8 digits passes only if allowed; longer runs never (a card);
 * - digits right after a secret word are blocked whatever they are;
 * - other phone numbers, emails and links off the allow-list are blocked.
 * The answer names what kind of thing was blocked, never the text.
 */

export type BlockKind = "number" | "secret_digits" | "phone" | "email" | "link";

export type FilterResult = { ok: true } | { ok: false; blocked: BlockKind[] };

const ALLOWED_HOSTS = ["heydovo.com", "checkout.stripe.com"];
/** Email domains we may show (our own support address). */
const ALLOWED_EMAIL_DOMAINS = ["heydovo.com"];

/** A secret word; any digit within 24 characters after it is blocked (§23: never digits after "PIN"). */
const SECRET_WORDS =
  /\b(?:pin|nip|otp|code|codes|password|passcode|mot de passe|code secret|mdp)\b/giu;
const SECRET_WINDOW = 24;

const MONTHS =
  /(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|janv|fév|fev|mars|avr|mai|juin|juil|août|aout|sept|déc)[a-zéû]*\.?\s+\d{1,2}(?:st|nd|rd|th|er)?,?\s*$/iu;

/** The digit runs (4 or more digits) in a text, for the allow-set. */
export function allowSetFrom(texts: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(/\d+/g)) set.add(match[0]);
    // Spaced digits a person typed ("4 8 2 1") count joined, too.
    for (const match of text.matchAll(/\b\d(?:[ -]\d){3,7}\b/g))
      set.add(match[0].replace(/\D/g, ""));
  }
  return set;
}

const digitsOf = (text: string) => text.replace(/\D/g, "");

/** The zero of each Unicode decimal-digit block the filter folds to ASCII. */
const DIGIT_ZEROS = [
  0x660, 0x6f0, 0x7c0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xe50, 0xed0,
  0xf20, 0x1040, 0x17e0, 0x1810, 0xff10,
];

function hostAllowed(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return ALLOWED_HOSTS.some((allowed) => h === allowed || h.endsWith(`.${allowed}`));
}

export function filterReply(
  reply: string,
  context: { allow: ReadonlySet<string>; ourNumber: string },
): FilterResult {
  const blocked = new Set<BlockKind>();
  // Digits of every script count as digits (NFKC does not fold Arabic-Indic and others).
  let rest = reply.normalize("NFKC").replace(/\p{Nd}/gu, (d) => {
    const code = d.codePointAt(0) ?? 48;
    return /[0-9]/.test(d)
      ? d
      : String(
          DIGIT_ZEROS.reduce((v, zero) => (code >= zero && code <= zero + 9 ? code - zero : v), 0),
        );
  });
  const cut = (pattern: RegExp, judge: (match: string) => BlockKind | undefined) => {
    rest = rest.replace(pattern, (match) => {
      const kind = judge(match);
      if (kind !== undefined) blocked.add(kind);
      return " ";
    });
  };

  // Digits after a secret word: blocked whatever they are, before any shape can allow them.
  for (const match of rest.matchAll(SECRET_WORDS)) {
    const after = rest.slice(
      match.index + match[0].length,
      match.index + match[0].length + SECRET_WINDOW,
    );
    if (/\d/.test(after)) blocked.add("secret_digits");
  }

  // Emails, then links (with or without a scheme).
  cut(/[\p{L}\p{N}._%+-]+@([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)/gu, (match) => {
    const domain = match.split("@")[1]?.toLowerCase() ?? "";
    return ALLOWED_EMAIL_DOMAINS.includes(domain) ? undefined : "email";
  });
  cut(/\bhttps?:\/\/[^\s<>"]+/giu, (match) => {
    const host = /^https?:\/\/([^/:?#\s]+)/i.exec(match)?.[1] ?? "";
    return hostAllowed(host) ? undefined : "link";
  });
  // A bare host: any dotted name followed by a path, or any name ending in a top-level domain of
  // two or more letters ("evil.dev", "pay.shop").
  cut(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^\s]*|\b(?:[a-z0-9-]+\.)+[a-z]{2,24}\b/giu, (match) => {
    const host = match.split("/")[0] ?? "";
    return hostAllowed(host) ? undefined : "link";
  });

  // Phone numbers: digit groups joined by separators totalling 10 or 11 digits, however grouped
  // ("514 555 12 34"). Our own number is allowed.
  const ours = digitsOf(context.ourNumber);
  rest = rest.replace(/\+?\(?\d{1,4}\)?(?:[\s.-]\(?\d{1,4}\)?){2,5}/g, (match) => {
    const digits = digitsOf(match);
    // Not phone-sized: left for the digit checks below.
    if (digits.length < 10 || digits.length > 11) return match;
    if (digits !== ours && `1${digits}` !== ours) blocked.add("phone");
    return " ";
  });

  // Allowed shapes, removed before the digit check: refs, money, times, dates, quantities.
  rest = rest
    .replace(/\b[A-Z]\d{4,6}\b/g, " ") // order refs (D4821, B123456)
    .replace(
      /\$\s?\d{1,3}(?:[,\u202f ]\d{3})*(?:\.\d{2})?|\d{1,3}(?:[\u202f\u00a0 ]\d{3})*,\d{2}\s?\$|\d+(?:\.\d{2})?\s?\$/g,
      " ",
    )
    .replace(/\b\d{1,2}(?::\d{2}|h\d{2})\b/gi, " ") // 6:40, 18h30
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ") // 2026-12-05
    .replace(/\b\d{1,6}\s?(?:g|kg|mg|ml|l|lb|lbs|oz|x|km|m|min|mins|minutes|h|hr|hrs)\b/gi, " ");
  // A year right after a month and day ("December 5, 2026").
  rest = rest.replace(/\b(20[2-3]\d)\b/g, (year, _g, offset: number) =>
    MONTHS.test(rest.slice(Math.max(0, offset - 20), offset)) ? " " : year,
  );

  // Spaced digits ("4 8 2 1") count as one run.
  rest = rest.replace(/\b\d(?:[ -]\d){3,7}\b/g, (match) => match.replace(/\D/g, ""));
  for (const match of rest.matchAll(/\d+/g)) {
    const run = match[0];
    if (run.length < 4) continue;
    if (run.length > 8 || !context.allow.has(run)) blocked.add("number");
  }
  return blocked.size === 0 ? { ok: true } : { ok: false, blocked: [...blocked] };
}
