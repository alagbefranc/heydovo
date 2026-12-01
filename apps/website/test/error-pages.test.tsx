import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { NotFoundPage } from "../src/components/NotFoundPage";
import { en } from "../src/content/en";
import { fr } from "../src/content/fr";

vi.mock("next/font/local", () => ({
  default: () => ({ className: "font", variable: "font-variable", style: {} }),
}));

describe.each([
  ["en", en, "We can’t find that page."],
  ["fr", fr, "Cette page est introuvable."],
] as const)("404 page (%s)", (_lang, copy, lead) => {
  const html = renderToStaticMarkup(<NotFoundPage copy={copy} />);

  it("has one h1 in the page's language, a way home and the usual header and footer", () => {
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain(lead);
    expect(html).toContain(`href="${copy.lang === "en" ? "/" : "/fr"}"`);
    expect(html).toContain('class="hd-header"');
    expect(html).toContain('class="footer"');
  });

  it("renders no inline style, style element or script", () => {
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toContain("<style");
    expect(html).not.toContain("<script");
  });
});

describe("global error page", () => {
  it("brings its own themed <html>, says it in English and French, with no inline style", async () => {
    const { default: GlobalError } = await import("../src/app/global-error");
    const html = renderToStaticMarkup(
      <GlobalError
        error={new Error("boom")}
        reset={() => {
          /* not called in a static render */
        }}
      />,
    );
    expect(html).toMatch(/^<html lang="en-CA"/);
    expect(html).toContain('data-astryx-theme="heydovo"');
    expect(html).toContain("This page didn’t load.");
    expect(html).toContain('<div lang="fr-CA">');
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toContain("boom");
  });
});
