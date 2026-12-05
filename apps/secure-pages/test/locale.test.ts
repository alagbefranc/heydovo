import { describe, expect, it } from "vitest";

import { localeFromAcceptLanguage } from "../src/lib/locale";

describe("localeFromAcceptLanguage", () => {
  it.each([
    [null, "en"],
    ["", "en"],
    ["fr-CA,fr;q=0.9,en;q=0.8", "fr"],
    ["en-CA,en;q=0.9,fr;q=0.8", "en"],
    ["de-DE,fr;q=0.5", "fr"],
    ["es", "en"],
    ["en;q=0.2,fr;q=0.7", "fr"],
  ])("%s → %s", (header, locale) => {
    expect(localeFromAcceptLanguage(header)).toBe(locale);
  });
});
