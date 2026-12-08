import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Action items never underline, at rest or on hover (D-178): the sign-in's "Change" beside the
 * email is an action, so its hover is a quiet colour change on fine pointers. Links in running
 * text (`.vp-help a`) stay underlined.
 */
const css = readFileSync(
  fileURLToPath(new URL("../src/app/portal.css", import.meta.url)),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

const rulesFor = (selector: string): string[] =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => (m[1] ?? "").includes(selector))
    .map((m) => `${(m[1] ?? "").trim()} { ${(m[2] ?? "").trim()} }`);

describe("action items (D-178)", () => {
  it("keeps the sign-in's Change free of underline", () => {
    const rules = rulesFor(".vp-who button");
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).not.toMatch(/text-decoration(-line)?:\s*underline/);
  });

  it("gives Change a quiet colour hover, fine pointers only, 150 ms ease-out", () => {
    expect(css).toMatch(
      /@media \(hover: hover\) and \(pointer: fine\) \{[^@]*\.vp-who button:hover[^{]*\{\s*color: var\(--color-text-muted\);/,
    );
    expect(rulesFor(".vp-who button").join("\n")).toMatch(
      /transition: color 150ms var\(--ease-out\)/,
    );
  });

  it("still underlines links in running text (WCAG 1.4.1)", () => {
    expect(rulesFor(".vp-help a").join("\n")).toMatch(/text-decoration-line: underline/);
  });
});
