/**
 * The start message's source tag (CLAUDE.md, "Entry links"): one fixed shape, `(ref <tag>)`, at the
 * start or the end of the message, with the tag matching `^[a-z0-9_-]{1,40}$`. That `(ref …)` is
 * removed, so no tag reaches the model; only a valid one is kept, for attribution. A tag with a run
 * of 4 digits or more, or only digits, is never kept: it could be a PIN, a code or a card (§15),
 * and it is gone from the text too. A `(ref …)` inside the text is not a start message's tag and is
 * left to the masker like any words. Linear: one bounded match at each end.
 */
const AT_START = /^\s*\(\s*ref\s+([^()]{0,100})\)/iu;
const AT_END = /\(\s*ref\s+([^()]{0,100})\)\s*$/iu;
const TAG = /^[a-z0-9_-]{1,40}$/;

export function stripSourceTag(text: string): { text: string; tag?: string } {
  const match = AT_END.exec(text) ?? AT_START.exec(text);
  if (match === null) return { text };
  const before = text.slice(0, match.index).trimEnd();
  const after = text.slice(match.index + match[0].length).trimStart();
  const clean = before === "" || after === "" ? before + after : `${before} ${after}`;
  const candidate = (match[1] ?? "").trim();
  const kept = TAG.test(candidate) && !/\d{4}/.test(candidate) && !/^\d+$/.test(candidate);
  return kept ? { text: clean, tag: candidate } : { text: clean };
}
