/**
 * The text side of hybrid search (docs/ALGORITHMS.md §2): the customer's words become terms,
 * synonyms are added, and the full-text and vector result lists are merged with Reciprocal Rank
 * Fusion. The words are untrusted: only letters and digits survive, so nothing the customer types
 * can act as a search operator, and the terms reach Postgres as one parameter of
 * `websearch_to_tsquery`, which never fails on its input.
 */

export const RRF_K = 60;
const MAX_WORDS = 12;
/** The longest synonym phrase looked up, in words (the `synonyms.term` check allows 4). */
const MAX_PHRASE = 4;

export function tokenize(query: string): string[] {
  return (
    query
      .normalize("NFC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).slice(0, MAX_WORDS);
}

/** Every word and phrase (up to 4 words) of the query a synonym could be listed under. */
export function lookupKeys(words: readonly string[]): string[] {
  const keys = new Set<string>();
  for (let size = 1; size <= MAX_PHRASE; size++) {
    for (let i = 0; i + size <= words.length; i++) keys.add(words.slice(i, i + size).join(" "));
  }
  return [...keys];
}

/** The words, then each phrase's and word's equivalents, each term once, in that order. */
export function expandTerms(
  words: readonly string[],
  synonyms: ReadonlyMap<string, readonly string[]>,
): string[] {
  const terms = new Set<string>(words);
  for (const key of lookupKeys(words)) {
    const equivalents = synonyms.get(key);
    if (equivalents === undefined) continue;
    if (key.includes(" ")) terms.add(key);
    for (const term of equivalents) terms.add(term);
  }
  return [...terms];
}

/** `websearch_to_tsquery` text: terms joined with `or`, a phrase quoted. */
export function websearchText(terms: readonly string[]): string {
  return terms
    .filter((term) => term !== "or")
    .map((term) => (term.includes(" ") ? `"${term}"` : term))
    .join(" or ");
}

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Reciprocal Rank Fusion: Σ 1 / (k + rank), rank from 1; ties by the best rank, then the id. */
export function rrf(lists: readonly (readonly string[])[], k = RRF_K): string[] {
  const score = new Map<string, number>();
  const best = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, index) => {
      const position = index + 1;
      score.set(id, (score.get(id) ?? 0) + 1 / (k + position));
      best.set(id, Math.min(best.get(id) ?? Infinity, position));
    });
  }
  return [...score.keys()].sort(
    (a, b) =>
      (score.get(b) ?? 0) - (score.get(a) ?? 0) ||
      (best.get(a) ?? 0) - (best.get(b) ?? 0) ||
      byId(a, b),
  );
}
