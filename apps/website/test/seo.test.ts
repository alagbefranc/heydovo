import { describe, expect, it } from "vitest";

import { en } from "../src/content/en";
import { fr } from "../src/content/fr";
import { absoluteUrl, alternates, landingMetadata } from "../src/lib/seo";

describe("absoluteUrl", () => {
  it("puts a path on the canonical www origin", () => {
    expect(absoluteUrl("/")).toBe("https://www.heydovo.com/");
    expect(absoluteUrl("/fr")).toBe("https://www.heydovo.com/fr");
  });

  it("refuses query strings, fragments and relative paths (canonicals carry none)", () => {
    expect(() => absoluteUrl("/start?src=nav")).toThrow();
    expect(() => absoluteUrl("/#how")).toThrow();
    expect(() => absoluteUrl("fr")).toThrow();
  });
});

describe("alternates", () => {
  it("lists the page, its twin and x-default (English), with each page canonical to itself", () => {
    expect(alternates({ en: "/", fr: "/fr" }, "en")).toEqual({
      canonical: "https://www.heydovo.com/",
      languages: {
        "en-CA": "https://www.heydovo.com/",
        "fr-CA": "https://www.heydovo.com/fr",
        "x-default": "https://www.heydovo.com/",
      },
    });
    expect(alternates({ en: "/", fr: "/fr" }, "fr").canonical).toBe("https://www.heydovo.com/fr");
  });
});

describe("landingMetadata", () => {
  it.each([en, fr])("$lang: title and description from research.md §8.2", (copy) => {
    const meta = landingMetadata(copy);
    expect(meta.title).toBe(copy.meta.title);
    expect(copy.meta.title.endsWith(" | Hey Dovo")).toBe(true);
    expect(copy.meta.title.length).toBeLessThanOrEqual(60);
    expect(copy.meta.description.length).toBeGreaterThanOrEqual(120);
    expect(copy.meta.description.length).toBeLessThanOrEqual(160);
    expect(meta.openGraph?.locale).toBe(copy.meta.ogLocale);
  });

  it("uses the §8.2 titles", () => {
    expect(en.meta.title).toBe("Order groceries and book trades by text | Hey Dovo");
    expect(fr.meta.title).toBe("Épicerie et réparations par texto | Hey Dovo");
  });
});
