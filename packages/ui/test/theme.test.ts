import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { heydovoTheme as built } from "../src/theme/heydovo/heydovo.js";
import { colorTokens, scalarTokens } from "../src/tokens";

const css = readFileSync(
  fileURLToPath(new URL("../src/theme/heydovo/heydovo.css", import.meta.url)),
  "utf8",
);

describe("the built Hey Dovo theme", () => {
  it("is a built theme, so Astryx injects no <style> at runtime (strict CSP)", () => {
    expect(built.name).toBe("heydovo");
    expect((built as unknown as { __built?: boolean }).__built).toBe(true);
  });

  it("scopes its tokens to the heydovo theme attribute", () => {
    expect(css).toContain('@scope ([data-astryx-theme="heydovo"])');
  });

  it.each(Object.entries(colorTokens))("declares %s as its light-dark pair", (name, [l, d]) => {
    expect(css).toContain(`${name}: light-dark(${l}, ${d});`);
  });

  it.each(Object.entries(scalarTokens))("declares %s", (name, value) => {
    expect(css).toContain(`${name}: ${value};`);
  });

  it("maps Astryx's accent and focus ring to the AA link blue, not the wayfinding blue", () => {
    expect(css).toContain("--color-accent: light-dark(#0164E3, #3A90FE);");
    expect(css).toContain("--focus-outline-color: light-dark(#0164E3, #3A90FE);");
    expect(css).not.toMatch(/--color-accent: [^;]*#0C76FE/);
  });

  it("has no shadows (the style's depth is tone and hairlines)", () => {
    expect(css).toContain("--shadow-low: none;");
    expect(css).toContain("--shadow-med: none;");
    expect(css).toContain("--shadow-high: none;");
  });

  it("paints the primary pill lime and the secondary pill ink, through the tokens", () => {
    expect(css).toMatch(
      /data-variant="primary"\] \{\s*background-color: var\(--color-cta\);\s*color: var\(--color-on-cta\);/,
    );
    expect(css).toMatch(
      /data-variant="secondary"\] \{\s*background-color: var\(--color-ink\);\s*color: var\(--color-on-dark\);/,
    );
    expect(css).toMatch(
      /\.astryx-badge \{\s*background-color: var\(--color-soft\);\s*color: var\(--color-text\);/,
    );
  });

  it("writes no colour literal in its component overrides (tokens are the one source)", () => {
    const rules = [...css.matchAll(/\.astryx-(?:button|badge)[^{]*\{[^}]*\}/g)].map((m) => m[0]);
    expect(rules.length).toBeGreaterThan(3);
    for (const rule of rules) {
      expect(rule).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    }
  });
});
