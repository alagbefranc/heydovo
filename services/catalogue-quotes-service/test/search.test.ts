import { describe, expect, it } from "vitest";

import { expandTerms, RRF_K, rrf, tokenize, websearchText } from "../src/search";

describe("tokenize", () => {
  it("lowercases, keeps letters (accents too) and digits, drops the rest", () => {
    expect(tokenize("  Garri, 2kg!! Épices & <script>")).toEqual([
      "garri",
      "2kg",
      "épices",
      "script",
    ]);
  });

  it("never keeps a search operator or quote from the customer's words", () => {
    expect(tokenize('yam -flour "or" OR (x)')).toEqual(["yam", "flour", "or", "or", "x"]);
  });

  it("keeps at most 12 words", () => {
    expect(tokenize(Array.from({ length: 20 }, (_, i) => `w${i}`).join(" "))).toHaveLength(12);
  });
});

describe("expandTerms (synonyms before full-text search, §2)", () => {
  const synonyms = new Map([
    ["garri", ["gari"]],
    ["yam flour", ["elubo"]],
    ["elubo", ["yam flour"]],
  ]);

  it("adds the equivalents of a word and of a phrase", () => {
    expect(expandTerms(["garri"], synonyms)).toEqual(["garri", "gari"]);
    expect(expandTerms(["yam", "flour"], synonyms)).toEqual(["yam", "flour", "yam flour", "elubo"]);
    expect(expandTerms(["elubo"], synonyms)).toEqual(["elubo", "yam flour"]);
  });

  it("keeps words with no synonym and lists each term once", () => {
    expect(expandTerms(["garri", "garri", "rice"], synonyms)).toEqual(["garri", "rice", "gari"]);
  });

  it("an empty query has no terms", () => {
    expect(expandTerms([], synonyms)).toEqual([]);
  });
});

describe("websearchText", () => {
  it("joins terms with or, a phrase in quotes", () => {
    expect(websearchText(["garri", "yam flour"])).toBe('garri or "yam flour"');
  });

  it("drops the word or itself, which websearch would read as an operator", () => {
    expect(websearchText(["or", "rice"])).toBe("rice");
  });
});

describe("rrf (Reciprocal Rank Fusion, k = 60)", () => {
  it("uses k = 60", () => {
    expect(RRF_K).toBe(60);
  });

  it("an id high in both lists beats one first in only one", () => {
    expect(
      rrf([
        ["a", "b", "c"],
        ["b", "c", "a"],
      ]),
    ).toEqual(["b", "a", "c"]);
    expect(
      rrf([
        ["x", "y"],
        ["y", "z"],
      ]),
    ).toEqual(["y", "x", "z"]);
  });

  it("with one list (no embeddings) keeps its order", () => {
    expect(rrf([["c", "a", "b"], []])).toEqual(["c", "a", "b"]);
  });

  it("breaks equal scores by the best rank, then the id", () => {
    // p and q are each first in one list: equal scores, equal best rank, so by id.
    expect(rrf([["p"], ["q"]])).toEqual(["p", "q"]);
  });
});
