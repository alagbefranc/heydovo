/**
 * Keywords (D-111, D-110 item 3, D-048): matched on the whole message, case- and space-insensitive,
 * as Telnyx matches them (docs/design/telnyx-assistant.md Q5). Telnyx sends the one reply to an
 * opt-out word (D-111) and to an opt-in word (D-113), in our words; Dovo sends neither. Opt-in is
 * Telnyx's START flag alone (autoresponseKind). HELP / AIDE are not here: they reach the agent.
 * The sample `sms-keyword-auto-responder-python` matches a keyword anywhere in the text; we do not,
 * so "cancel my order" is a message, never an opt-out (D-059).
 */

/**
 * Telnyx's default stop words (spaces as Telnyx lists them), plus the Canadian French ones (D-110
 * item 3), matched without accents (ARRET, ARRÊT and ARRÊTER all match).
 */
const OPT_OUT = new Set([
  "STOP",
  "STOPALL",
  "STOP ALL",
  "UNSUBSCRIBE",
  "CANCEL",
  "END",
  "QUIT",
  "REVOKE",
  "OPT OUT",
  "OPTOUT",
  "OPT-OUT",
  "ARRET",
  "ARRETER",
]);

export interface Keyword {
  kind: "opt_out";
  keyword: string;
}

const INVISIBLE = /[\u00ad\u200b-\u200f\u2060\ufeff]/gu;
const QUOTES = "\"'\u2018\u2019\u201c\u201d\u00ab\u00bb";
const LEADING = new RegExp(`^[${QUOTES}\\s]+`, "u");
const TRAILING = new RegExp(`[${QUOTES}\\s.!]+$`, "u");

/**
 * Fullwidth and other compatibility forms folded (NFKC), invisible characters removed, accents
 * removed, spaces collapsed to one, surrounding quotes and a trailing "." or "!" dropped: CASL
 * errs toward honouring an opt-out ("STOP.", "\"stop\"", "ＳＴＯＰ" all count; "S T O P" does not).
 */
function normalise(text: string): string {
  return text
    .normalize("NFKC")
    .replace(INVISIBLE, "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/gu, " ")
    .replace(LEADING, "")
    .replace(TRAILING, "")
    .toUpperCase();
}

export function keywordOf(text: string): Keyword | undefined {
  if (text.length > 40) return undefined;
  const word = normalise(text);
  if (OPT_OUT.has(word)) return { kind: "opt_out", keyword: word };
  return undefined;
}

/**
 * START / UNSTOP on WhatsApp and RCS, where Telnyx's SMS block does not apply and no flag is
 * documented (D-114): the whole message, case and spaces only. REPRENDRE is never an opt-in word.
 */
export function isOptInWord(text: string): boolean {
  return /^(START|UNSTOP)$/u.test(text.trim().replace(/\s+/gu, " ").toUpperCase());
}

/**
 * Telnyx's `autoresponse_type`: exactly "STOP", "START" or "HELP" (Telnyx messaging guide, "Track
 * opt-out behavior via webhooks" and "Limitations"). Telnyx's START is the one source of opt-in;
 * HELP is an ordinary message (Telnyx also replies to it).
 */
export function autoresponseKind(value: string | undefined): "opt_out" | "opt_in" | undefined {
  const flag = value?.toUpperCase();
  if (flag === "STOP") return "opt_out";
  if (flag === "START") return "opt_in";
  return undefined;
}
