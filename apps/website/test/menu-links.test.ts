import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Menu, nav and action items never underline, at rest or on hover (D-178): their hover is a quiet
 * colour change on fine pointers. Underline stays only for links inside running text.
 */
const read = (file: string): string =>
  readFileSync(fileURLToPath(new URL(`../src/app/${file}`, import.meta.url)), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );

const ITEMS: [file: string, selector: string][] = [
  ["landing.css", ".footer__link"],
  ["landing.css", ".text-link"],
  ["landing.css", "a.channels__link"],
  ["start.css", ".start__lang"],
  ["start.css", ".start-footer__links a"],
];

/** Every rule (selector and body) whose selector names `selector`. */
const rulesFor = (css: string, selector: string): string[] =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => (m[1] ?? "").includes(selector))
    .map((m) => `${(m[1] ?? "").trim()} { ${(m[2] ?? "").trim()} }`);

describe("menu and action items (D-178)", () => {
  it.each(ITEMS)("%s %s never underlines", (file, selector) => {
    const rules = rulesFor(read(file), selector);
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).not.toMatch(/text-decoration(-line)?:\s*underline/);
  });

  it.each(ITEMS)("%s %s turns muted on hover, fine pointers only, 150 ms ease-out", (file, sel) => {
    const css = read(file);
    const hover = new RegExp(
      `@media \\(hover: hover\\) and \\(pointer: fine\\) \\{[^@]*${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:hover[^{]*\\{\\s*color: var\\(--color-text-muted\\);`,
    );
    expect(css).toMatch(hover);
    expect(rulesFor(css, sel).join("\n")).toMatch(/transition: color 150ms var\(--ease-out\)/);
  });

  it("sets the dark pills' labels in sentence case with normal tracking (CRAFT_RULES T8)", () => {
    const pill = rulesFor(read("landing.css"), ".pill").join("\n");
    expect(pill).toContain("border-radius");
    expect(pill).not.toMatch(/text-transform|letter-spacing/);
  });

  it("has no hover underline left in the site's stylesheets", () => {
    for (const file of ["landing.css", "start.css", "legal.css"]) {
      const hoverUnderline = [...read(file).matchAll(/([^{}]+):hover[^{]*\{([^{}]*)\}/g)].filter(
        (m) => (m[2] ?? "").includes("underline"),
      );
      expect(
        hoverUnderline.map((m) => m[1]?.trim()),
        file,
      ).toEqual([]);
    }
  });
});
