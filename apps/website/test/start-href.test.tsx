import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { LandingPage } from "../src/components/landing/LandingPage";
import { startHref } from "../src/config/site";
import { en } from "../src/content/en";
import { fr } from "../src/content/fr";

describe("Text Dovo opens /start in the page's language", () => {
  it("builds the link per language", () => {
    expect(startHref("hero", "en")).toBe("/start?src=hero");
    expect(startHref("close", "en")).toBe("/start?src=close");
    expect(startHref("hero", "fr")).toBe("/fr/start?src=hero");
    expect(startHref("close", "fr")).toBe("/fr/start?src=close");
    expect(startHref("ask-groceries", "fr")).toBe("/fr/start?src=ask-groceries");
    expect(startHref("ask-trades", "en")).toBe("/start?src=ask-trades");
  });

  it("the French page's Text Dovo links (top bar, hero, closing) all go to /fr/start", () => {
    const html = renderToStaticMarkup(<LandingPage copy={fr} />);
    for (const src of ["nav", "hero", "ask-groceries", "ask-trades", "close"]) {
      expect(html).toContain(`href="/fr/start?src=${src}"`);
      expect(html).not.toContain(`href="/start?src=${src}"`);
    }
  });

  it("needs the language: without it, it neither type-checks nor falls back to English", () => {
    const withoutLanguage = (): string =>
      // @ts-expect-error -- `lang` is required (tsc fails here if it ever gets a default again).
      startHref("nav");
    expect(withoutLanguage).toThrow();
  });

  it("the English page's Text Dovo links go to /start", () => {
    const html = renderToStaticMarkup(<LandingPage copy={en} />);
    for (const src of ["nav", "hero", "ask-groceries", "ask-trades", "close"]) {
      expect(html).toContain(`href="/start?src=${src}"`);
    }
  });
});
