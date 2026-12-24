import { RESTRICTED_WORDS_MAX } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { matchedWords, RESTRICTED_WORDS, textKey } from "../src/restricted-words";
import type { RestrictedWords } from "../src/restricted-words";

/** A short list made up for these tests; the real one is the owner's to approve (D-221). */
const LIST: RestrictedWords = {
  words: ["beer", "bière", "gin", "whisky", "eau-de-vie", "hard root beer"],
  safe: ["root beer", "bière d'épinette"],
};
const matches = (name: string, description?: string, sizeLabel?: string, brand?: string) =>
  matchedWords(LIST, { name, description, sizeLabel, brand });

describe("the list itself", () => {
  it("is empty until the owner approves one, and an empty list holds nothing back", () => {
    expect(RESTRICTED_WORDS).toEqual({ words: [], safe: [] });
    expect(
      matchedWords(RESTRICTED_WORDS, { name: "Beer, bière, gin", description: "whisky" }),
    ).toEqual([]);
  });
});

describe("a word of the list in an item's text", () => {
  it.each<[string, string[]]>([
    ["Beer", ["beer"]],
    ["Craft BEER, 6 cans", ["beer"]],
    ["beers", ["beer"]],
    ["Bière blonde", ["bière"]],
    ["biere", ["bière"]],
    ["BIÈRES", ["bière"]],
    ["Bie\u0300re", ["bière"]],
    ["Two whiskies", ["whisky"]],
    ["Eau-de-vie de poire", ["eau-de-vie"]],
    ["Eaux de vie", ["eau-de-vie"]],
    ["Ｂｅｅｒ", ["beer"]],
    ["Gin/tonic (beer)", ["beer", "gin"]],
  ])("%j holds %j", (name, words) => {
    expect(matches(name)).toEqual(words);
  });

  it.each(["Ginger", "Ginseng tea", "Beerenauslese", "Jollof rice", "Eau de source", "Imagine"])(
    "%j holds none: whole words only",
    (name) => {
      expect(matches(name)).toEqual([]);
    },
  );

  it.each([
    ["a zero-width space", "Be\u200ber"],
    ["a soft hyphen", "Be\u00ader"],
    ["a joiner", "Be\u200d\u2060er"],
    ["a variation selector", "Bee\ufe0fr"],
    ["a filler letter that shows nothing", "Be\u3164er"],
    ["a control character", "Be\u0001er"],
  ])("is found with %s inside it, which nobody sees", (_, name) => {
    expect(matches(name)).toEqual(["beer"]);
  });

  it.each(["Beer™", "Beer℠", "Beer®", "Beer²", "Beer24", "24beers", "Beer①", "6×Beer"])(
    "is found beside a sign or a number: %j",
    (name) => {
      expect(matches(name)).toEqual(["beer"]);
    },
  );

  it("with a number in it is found as it is written, close or apart", () => {
    const list = { words: ["151 rum", "vk6"], safe: [] };
    expect(matchedWords(list, { name: "151Rum" })).toEqual(["151 rum"]);
    expect(matchedWords(list, { name: "VK6" })).toEqual(["vk6"]);
    expect(matchedWords(list, { name: "VK 7" })).toEqual([]);
  });

  it.each(["B\u0435\u0435r", "B33r", "B.e.e.r", "Beerpack", "6xBeer"])(
    "%j is a known limit: another letter that looks the same, a number for a letter, a word taken apart or joined",
    (name) => {
      expect(matches(name)).toEqual([]);
    },
  );

  it("is looked for in the name, the description, the size and the brand, each on its own", () => {
    expect(matches("Gift box", "With two beers")).toEqual(["beer"]);
    expect(matches("Glass", undefined, "for gin")).toEqual(["gin"]);
    expect(matches("Tonic", undefined, undefined, "The Gin Company")).toEqual(["gin"]);
    expect(matches("Tonic", undefined, "eau de", "vie")).toEqual([]);
    // The end of one text and the start of the next are not a phrase.
    expect(matches("Hard root", "Beer")).toEqual(["beer"]);
    expect(matches("Eau de", "vie")).toEqual([]);
  });

  it("names a word once, in the list's order, and never more than an answer can hold", () => {
    expect(matches("Gin, beer, gin", "beer")).toEqual(["beer", "gin"]);
    const words = Array.from({ length: RESTRICTED_WORDS_MAX + 5 }, (_, i) => `word${i}`);
    expect(matchedWords({ words, safe: [] }, { name: words.join(" ") })).toEqual(words);
  });
});

describe("a safe phrase", () => {
  it.each(["Root beer", "ROOT BEERS 2 L", "root-beer", "Bière d'épinette", "Bières d’épinette"])(
    "%j is taken out before the check",
    (name) => {
      expect(matches(name)).toEqual([]);
    },
  );

  it("covers itself only: another word beside it is still found", () => {
    expect(matches("Root beer with gin")).toEqual(["gin"]);
    expect(matches("Root beer or beer")).toEqual(["beer"]);
  });

  it("never covers a word of the list that is longer than it", () => {
    expect(matches("Hard root beer")).toEqual(["hard root beer"]);
  });
});

describe("the text an answer was given for", () => {
  const key = (name: string, description?: string, sizeLabel?: string, brand?: string) =>
    textKey({ name, description, sizeLabel, brand });

  it("is the same whatever its capitals, accents and spaces, which the check does not see", async () => {
    expect(await key("Root Beer", "Très  bon")).toBe(await key("root beer", "tres bon"));
    expect(await key("Root beer")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is another one when a word changes, or moves to another field", async () => {
    const said = await key("Root beer", "Cold");
    expect(await key("Beer", "Cold")).not.toBe(said);
    expect(await key("Root beer", "Very cold")).not.toBe(said);
    expect(await key("Root beer Cold")).not.toBe(said);
    expect(await key("Root beer", undefined, "Cold")).not.toBe(said);
    expect(await key("Root beer", "Cold", undefined, "Gin Co")).not.toBe(said);
  });
});
