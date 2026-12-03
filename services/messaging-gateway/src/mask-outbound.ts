/**
 * The stored copy of an outbound message (CLAUDE.md "Added scope"; docs/ALGORITHMS.md §23): the
 * person gets the real text, `outbound_messages.text_redacted` never holds anything that works
 * as a key. Erring toward hiding, since the stored copy is only a record:
 * - every link keeps its host only (`https://heydovo.com/l/[REDACTED]`), so no secure-link token,
 *   payment link or one-tap vendor link survives;
 * - a word shaped like a pickup code (packages/contracts `PickupCode`: 6 of the code alphabet,
 *   at least one letter and one digit), in either case, is hidden;
 * - any run of 4 or more digits standing alone, or two groups of 3 split by a space or a hyphen
 *   ("123 456"), is hidden (one-time codes); refs such as D4821 are glued to a letter and stay,
 *   and so do prices ("$12.50");
 * - a vendor button token, `va:<token>`, becomes `va:[REDACTED]`.
 * Linear: each pattern is one pass with no nested quantifiers.
 */

const URL = /\bhttps?:\/\/([A-Za-z0-9.-]+)(?::\d+)?[^\s<>"')\]]*/giu;
const PICKUP =
  /(?<![A-Za-z0-9])(?=[A-Z2-9]{0,5}[A-Z])(?=[A-Z2-9]{0,5}[2-9])[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{6}(?![A-Za-z0-9])/giu;
const SPLIT_CODE = /(?<![\p{L}\p{N}])\p{N}{3}[ -]\p{N}{3}(?![\p{L}\p{N}])/gu;
const DIGITS = /(?<![\p{L}\p{N}])\p{N}{4,}(?![\p{L}\p{N}])/gu;
/** A link written without its scheme, on our own domain ("heydovo.com/l/<token>"). */
const BARE = /(?<![\w./-])((?:[a-z0-9-]+\.)*heydovo\.com)\/[^\s<>"')\]]*/giu;
const VENDOR_TOKEN = /\bva:[A-Za-z0-9_-]+/giu;

export const REDACTED = "[REDACTED]";

export function maskOutbound(text: string): string {
  return text
    .replace(URL, (_whole, host: string) => `https://${host.toLowerCase()}/${REDACTED}`)
    .replace(BARE, (_whole, host: string) => `${host.toLowerCase()}/${REDACTED}`)
    .replace(VENDOR_TOKEN, `va:${REDACTED}`)
    .replace(SPLIT_CODE, REDACTED)
    .replace(PICKUP, REDACTED)
    .replace(DIGITS, REDACTED);
}
