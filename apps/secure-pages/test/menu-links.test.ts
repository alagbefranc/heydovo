import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Action and menu items never underline, at rest or on hover (D-178): the Vault's text actions
 * ("Make default", "Remove") and the footer's legal links get a quiet colour change on fine pointers.
 */
const css = readFileSync(
  fileURLToPath(new URL("../src/app/secure.css", import.meta.url)),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

const rulesFor = (selector: string): string[] =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => (m[1] ?? "").includes(selector))
    .map((m) => `${(m[1] ?? "").trim()} { ${(m[2] ?? "").trim()} }`);

describe("no blue in the sketches (D-178)", () => {
  it("draws the sketches in greys: their small blue accent stroke is filtered out, as in the portal", () => {
    expect(rulesFor(".sp-art").join("\n")).toMatch(/filter: grayscale\(1\)/);
  });
});

describe("action and menu items (D-178)", () => {
  it.each([".sp-text-action", ".sp-footer a"])("%s never underlines", (selector) => {
    const rules = rulesFor(selector);
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).not.toMatch(/text-decoration(-line)?:\s*underline/);
  });

  it.each([".sp-text-action", ".sp-footer a"])(
    "%s changes colour on hover, fine pointers only, 150 ms ease-out",
    (selector) => {
      const hover = new RegExp(
        `@media \\(hover: hover\\) and \\(pointer: fine\\) \\{[^@]*${selector.replace(/[.]/g, "\\.")}[^{]*:hover[^{]*\\{\\s*color: var\\(--color-(text-muted|ink)\\);`,
      );
      expect(css).toMatch(hover);
      expect(rulesFor(selector).join("\n")).toMatch(/transition: color 150ms var\(--ease-out\)/);
    },
  );
});
