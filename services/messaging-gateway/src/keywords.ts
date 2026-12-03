/**
 * Keywords (D-111, D-110 item 3, D-048): matched on the whole message, case- and space-insensitive,
 * as Telnyx matches them (docs/design/telnyx-assistant.md Q5). Telnyx sends the one reply to an
 * opt-out word, in our words; Dovo sends none. HELP / AIDE are not here: they reach the agent.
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

/** Telnyx's opt-in words (START, UNSTOP) and REPRENDRE; only from a number that is opted out. */
const OPT_IN = new Set(["START", "UNSTOP", "REPRENDRE"]);

export interface Keyword {
  kind: "opt_out" | "opt_in";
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
  if (OPT_IN.has(word)) return { kind: "opt_in", keyword: word };
  return undefined;
}

/**
 * Telnyx's `autoresponse_type`: Telnyx registered an opt-out or opt-in itself (its op names are
 * stop, start and info). [CONFIRM the exact values on staging.]
 */
export function autoresponseKind(value: string | undefined): Keyword["kind"] | undefined {
  if (value === undefined) return undefined;
  if (/^(stop|opt[_-]?out)$/i.test(value)) return "opt_out";
  if (/^(start|unstop|opt[_-]?in)$/i.test(value)) return "opt_in";
  return undefined;
}
