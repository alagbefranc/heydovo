import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const css = readFileSync(
  fileURLToPath(new URL("../src/styles/components.css", import.meta.url)),
  "utf8",
);

/** Every rule (selector and body) whose selector names `cls`. */
const rulesFor = (cls: string): string[] =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((m) => (m[1] ?? "").includes(cls))
    .map((m) => `${(m[1] ?? "").trim()} { ${(m[2] ?? "").trim()} }`);

describe("menu and action items never underline (D-178)", () => {
  it("keeps .hd-header__link free of underline, at rest and on hover", () => {
    const rules = rulesFor(".hd-header__link");
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).not.toMatch(/text-decoration:\s*underline/);
  });

  it("gives .hd-header__link a quiet colour hover, 150 ms ease-out, on fine pointers only", () => {
    expect(css).toMatch(
      /@media \(hover: hover\) and \(pointer: fine\) \{\s*\.hd-header__link:hover \{\s*color: var\(--color-text-muted\);/,
    );
    expect(rulesFor(".hd-header__link").join("\n")).toMatch(
      /transition: color 150ms var\(--ease-out\)/,
    );
  });
});
