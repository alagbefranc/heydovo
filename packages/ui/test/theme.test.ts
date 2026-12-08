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

  it("maps Astryx's accent and focus ring to ink, white in the dark set (D-178: no blue)", () => {
    expect(css).toContain("--color-accent: light-dark(#0F0F0F, #FFFFFF);");
    expect(css).toContain("--focus-outline-color: light-dark(#0F0F0F, #FFFFFF);");
  });

  it("overrides every blue role in Astryx's defaults, so no blue reaches a page (D-178)", () => {
    // Astryx's semantic tokens whose default is a blue (or its blue-tinted grey); its named hue
    // palette (`-blue`, `-cyan`, `data-categorical-*`, ...) is only used when a hue is asked for.
    const hue = /-(blue|cyan|teal|green|red|orange|pink|purple|yellow|gray|indigo|brown)$|data-/;
    const isBlue = (value: string): boolean =>
      [
        ...value.matchAll(
          /#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})|rgba?\((\d+),\s*(\d+),\s*(\d+)/gi,
        ),
      ]
        .map((m) =>
          m[1] === undefined
            ? [Number(m[4]), Number(m[5]), Number(m[6])]
            : [m[1], m[2], m[3]].map((x) => Number.parseInt(x ?? "", 16)),
        )
        .some(([r = 0, g = 0, b = 0]) => b - r > 40 && b - g > 20);
    const astryx = readFileSync(
      fileURLToPath(import.meta.resolve("@astryxdesign/core/astryx.css")),
      "utf8",
    );
    const blueRoles = [
      ...new Set(
        [...astryx.matchAll(/(--color-[a-z-]+):\s*([^;}]+)/g)]
          .filter((m) => !hue.test(m[1] ?? "") && isBlue(m[2] ?? ""))
          .map((m) => m[1] ?? ""),
      ),
    ];
    expect(blueRoles.length).toBeGreaterThan(5);
    for (const role of blueRoles) {
      const ours = new RegExp(`${role}: ([^;]+);`).exec(css);
      expect(ours, role).not.toBeNull();
      expect(isBlue(ours?.[1] ?? ""), `${role}: ${ours?.[1]}`).toBe(false);
    }
  });

  it("sets button labels in sentence case with normal tracking (CRAFT_RULES T8)", () => {
    const button = /\.astryx-button \{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(button).toContain("border-radius");
    expect(button).not.toMatch(/text-transform|letter-spacing/);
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
