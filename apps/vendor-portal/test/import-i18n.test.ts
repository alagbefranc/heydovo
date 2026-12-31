import { describe, expect, it } from "vitest";

import { IMPORT_TEXT, columnName, countText, problemText } from "../src/lib/import-i18n";
import type { Problem } from "../src/lib/import-sort";

describe("the words of adding many at once", () => {
  const { en, fr } = IMPORT_TEXT;

  it("has every key and the same blanks in both languages", () => {
    expect(Object.keys(fr).sort()).toEqual(Object.keys(en).sort());
    const blanks = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of Object.keys(en) as (keyof typeof en)[])
      expect(blanks(fr[key]), key).toEqual(blanks(en[key]));
  });

  it("French puts a hard space before ? ! : ; and between a number and its thousands", () => {
    for (const [key, text] of Object.entries(fr)) {
      expect(text, key).not.toMatch(/[^\u00a0\d][?!:;]/);
      expect(text, key).not.toMatch(/\d \d/);
    }
  });

  it("counts one and many as each language does", () => {
    expect(countText("en", "publish", 1)).toBe("Publish 1 item");
    expect(countText("en", "publish", 0)).toBe("Publish 0 items");
    expect(countText("en", "publish", 1240)).toBe("Publish 1,240 items");
    // None is one in French.
    expect(countText("fr", "publish", 0)).toBe("Publier 0 article");
    expect(countText("fr", "publish", 2)).toBe("Publier 2 articles");
  });

  it("names a column the file does not name by its place", () => {
    expect(columnName("en", " Item name ", 0)).toBe(" Item name ");
    expect(columnName("fr", "", 2)).toBe("Colonne 3");
  });

  it("cuts a long text of the file short wherever it is said", () => {
    const long = "a".repeat(5000);
    expect(columnName("en", long, 0)).toBe(`${"a".repeat(79)}…`);
    const problems: Exclude<Problem, { kind: "word" }>[] = [
      { kind: "price" },
      { kind: "alike", size: long },
      { kind: "alike", size: undefined },
      { kind: "which", cents: 1499, isMany: false },
      { kind: "which", cents: 1499, isMany: true },
      { kind: "which", cents: 1499, isMany: false, brand: long },
    ];
    for (const problem of problems)
      expect(
        problemText("en", problem, { name: long, said: long, cents: 1299 }).length,
        problem.kind,
      ).toBeLessThan(300);
  });

  it("names no store owner as a man or a woman", () => {
    for (const [key, text] of Object.entries(fr))
      expect(text, key).not.toMatch(/propriétaire|gérant|vendeur|marchand/i);
  });

  it("says what each thing to settle is, with what the file or the list says", () => {
    const item = { name: "Rice", said: "2 for $5", cents: 120_000 };
    expect(problemText("en", { kind: "price" }, item)).toContain("2 for $5");
    expect(problemText("en", { kind: "price" }, { ...item, said: "" })).toBe("It has no price.");
    expect(problemText("fr", { kind: "twice", cents: 1299 }, item)).toContain("12,99");
    expect(problemText("en", { kind: "twice", cents: undefined }, item)).not.toContain("$");
    const alike = { kind: "alike" as const };
    expect(problemText("en", { ...alike, size: "10 lb" }, item)).toContain("10 lb");
    expect(problemText("en", { ...alike, size: undefined }, item)).not.toContain("undefined");
    const which = { kind: "which", cents: 1499, isMany: false } as const;
    expect(problemText("en", { ...which, brand: "Tilda" }, item)).toBe(
      "Your list has this one from Tilda, at $14.99. Is it the same one?",
    );
    expect(problemText("fr", which, item)).toContain("14,99");
    expect(problemText("en", { ...which, isMany: true }, item)).toContain("more than once");
    // A price that looks high, and one far from what the store sells it at, higher or lower.
    expect(problemText("en", { kind: "unusual", was: undefined }, item)).toContain("$1,200.00");
    expect(problemText("en", { kind: "unusual", was: 1200 }, item)).toBe(
      "You sell it at $12.00 now, and this says $1,200.00. Is that right?",
    );
    // Nothing in a file or a list is a blank to fill.
    expect(problemText("en", { kind: "price" }, { ...item, said: "{price}" })).toContain("{price}");
  });
});
