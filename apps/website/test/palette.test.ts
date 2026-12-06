import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The website's colours: Hey Dovo's brand palette as packages/ui defines it (D-065; the owner chose
 * it again over D-155's warm palette on 2026-12-06). The app's stylesheets set no colour token, and
 * the only literal colours in them are the phone's iOS colours, the dark pill's lip and the legal
 * pages' print rules, so the values are read from the theme packages/ui exports
 * (`@heydovo/ui/theme.css`, its root block), every one a `light-dark()` pair (the money panel is a
 * nested dark Theme). Each text and background pair listed below, the ones the page uses, meets
 * WCAG 2.2 AA: 4.5:1 for text, 3:1 for large text (24 px and up, or 19 px bold), focus rings,
 * control borders and list markers. The phone's own iOS colours are checked the same way.
 */

const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
/** Every source file under `src`, as paths relative to it ("app/landing.css"). */
const srcFiles = readdirSync(srcDir, { recursive: true, encoding: "utf8" }).map((f) =>
  f.split("\\").join("/"),
);
const stripComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "");
/** Every stylesheet the app ships, anywhere under `src`, comments removed. */
const appCss: Record<string, string> = Object.fromEntries(
  srcFiles
    .filter((name) => name.endsWith(".css"))
    .map((name) => [name, stripComments(readFileSync(`${srcDir}${name}`, "utf8"))]),
);
const css = appCss["app/landing.css"] ?? "";

const themeCss = readFileSync(
  createRequire(import.meta.url).resolve("@heydovo/ui/theme.css"),
  "utf8",
);

/** The theme's root block (`:scope` in its astryx-theme layer), where every token is set once. */
function themeRootBlock(): string {
  const layer = themeCss.indexOf("@layer astryx-theme");
  const start = themeCss.indexOf(":scope {", layer);
  expect(layer).toBeGreaterThan(-1);
  expect(start).toBeGreaterThan(layer);
  return themeCss.slice(start, themeCss.indexOf("}", start));
}

const themeRoot = themeRootBlock();

/** A token's [light, dark] pair from the theme's root block, following `var()` references. */
function pair(name: string): [string, string] {
  const match = new RegExp(`\\s${name}:\\s*([^;]+);`).exec(themeRoot);
  if (match?.[1] === undefined) throw new Error(`${name} is not in the theme's root block`);
  const value = match[1].trim().toLowerCase();
  const ref = /^var\((--[a-z0-9-]+)\)$/.exec(value);
  if (ref?.[1] !== undefined) return pair(ref[1]);
  const lightDark = /^light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)$/.exec(value);
  if (lightDark?.[1] === undefined || lightDark[2] === undefined) {
    throw new Error(`${name} is not a light-dark() pair of hex colours: ${value}`);
  }
  return [lightDark[1], lightDark[2]];
}

/** The theme's colour tokens: every custom property in its root block whose value is a colour. */
const themeColourTokens = new Set(
  [...themeRoot.matchAll(/\s(--[a-z0-9-]+):\s*([^;]+);/g)]
    .filter(([, , value]) =>
      /^(light-dark\(|#|rgba?\(|hsla?\(|var\(--color-)/i.test(value?.trim() ?? ""),
    )
    .map(([, name]) => name),
);

/** The selector of the rule around `index` and the declaration `index` sits in. */
function contextOf(text: string, index: number): { selector: string; declaration: string } {
  const open = text.lastIndexOf("{", index);
  const before = Math.max(
    text.lastIndexOf("}", open),
    text.lastIndexOf("{", open - 1),
    text.lastIndexOf(";", open),
  );
  const declStart = Math.max(text.lastIndexOf(";", index), open) + 1;
  const declEnd = text.slice(index).search(/[;}]/);
  return {
    selector: text.slice(before + 1, open).trim(),
    declaration: text.slice(declStart, declEnd === -1 ? undefined : index + declEnd).trim(),
  };
}

/** Every `@media print { … }` block in `text`, as [start, end] (brace-matched). */
function printBlocks(text: string): [number, number][] {
  const blocks: [number, number][] = [];
  for (const m of text.matchAll(/@media print\b/g)) {
    let depth = 0;
    for (let i = text.indexOf("{", m.index); i !== -1 && i < text.length; i++) {
      if (text[i] === "{") depth++;
      if (text[i] === "}" && --depth === 0) {
        blocks.push([m.index, i]);
        break;
      }
    }
  }
  return blocks;
}

/** The phone's own chrome: `.phone`, its `__` parts and the `.ios-*` classes (every selector in a list). */
const PHONE_CHROME = /^\.(phone(__[\w-]+)?|ios-[\w-]+)(?=$|[\s:.[>+~])/;

/**
 * Literal colours a stylesheet may hold: the phone's iOS colours (`--ios-*`, set on `.phone-figure`)
 * and chrome, the dark pill's lip (`--hd-lip`, on the theme root), and the legal pages' print rules.
 */
function allowedLiteral(file: string, text: string, index: number): boolean {
  const { selector, declaration } = contextOf(text, index);
  if (file === "app/landing.css") {
    if (selector === ".phone-figure" && declaration.startsWith("--ios-")) return true;
    if (selector === '[data-astryx-theme="heydovo"]' && declaration.startsWith("--hd-lip:"))
      return true;
    if (selector.split(",").every((part) => PHONE_CHROME.test(part.trim()))) return true;
  }
  return printBlocks(text).some(([from, to]) => index > from && index < to);
}

/** Colour functions and hex values written into a declaration's value (not selectors, not url(#…)). */
const LITERAL_COLOUR =
  /(?<!url\()#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\(/gi;
/** A colour property set to a bare keyword: only these keywords are not colours of their own. */
const COLOUR_KEYWORD =
  /(?:^|[\s;{])((?:background|background-color|color|border(?:-top|-right|-bottom|-left)?-color|outline-color|text-decoration-color|caret-color|accent-color|fill|stroke)\s*:\s*([a-z]+))\s*(?:!important\s*)?[;}]/gi;
const NOT_A_COLOUR = new Set([
  "transparent",
  "currentcolor",
  "inherit",
  "initial",
  "unset",
  "revert",
  "none",
]);

/** True when `index` sits in a rule's selector (the next `{` comes before any `;` or `}`). */
function inSelector(text: string, index: number): boolean {
  const brace = text.indexOf("{", index);
  const ends = [text.indexOf(";", index), text.indexOf("}", index)].filter((i) => i !== -1);
  return brace !== -1 && (ends.length === 0 || brace < Math.min(...ends));
}

function luminance(hex: string): number {
  const channel = (i: number): number => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const LIGHT = 0;
const DARK = 1;
type Mode = typeof LIGHT | typeof DARK;

/** [foreground token, background token, mode, minimum ratio, where it is used]. */
const PAIRS: [string, string, Mode, number, string][] = [
  ["--color-text", "--color-canvas", LIGHT, 4.5, "page text"],
  ["--color-text", "--color-surface", LIGHT, 4.5, "card text"],
  ["--color-text", "--color-soft", LIGHT, 4.5, "second step's and Trades wells, FAQ icon disc"],
  ["--color-text", "--color-tint", LIGHT, 4.5, "first and third steps' and Groceries wells"],
  ["--color-text-muted", "--color-canvas", LIGHT, 4.5, "ledes, footer"],
  ["--color-text-muted", "--color-surface", LIGHT, 4.5, "card bodies, FAQ answers"],
  ["--color-text-muted", "--color-soft", LIGHT, 4.5, "muted text on a soft well"],
  ["--color-text-muted", "--color-tint", LIGHT, 4.5, "muted text on a tint well"],
  ["--color-text-echo", "--color-canvas", LIGHT, 3, "headline echo (large text only)"],
  ["--color-wayfinding-strong", "--color-canvas", LIGHT, 4.5, "links"],
  ["--color-wayfinding-strong", "--color-surface", LIGHT, 4.5, "links on cards"],
  ["--color-wayfinding-strong", "--color-soft", LIGHT, 4.5, "links on a soft well or the band"],
  ["--color-wayfinding-strong", "--color-tint", LIGHT, 4.5, "links on a tint well"],
  ["--color-wayfinding", "--color-surface", LIGHT, 3, "the vendor panel's list markers"],
  ["--color-wayfinding", "--color-canvas", LIGHT, 3, "the hero notes' drawn arrows (non-text)"],
  ["--color-on-cta", "--color-cta", LIGHT, 4.5, "the top bar's lime Text Dovo"],
  ["--color-on-cta", "--color-cta-pressed", LIGHT, 4.5, "the lime pill pressed"],
  ["--focus-outline-color", "--color-canvas", LIGHT, 3, "focus ring"],
  ["--focus-outline-color", "--color-surface", LIGHT, 3, "focus ring on cards"],
  ["--focus-outline-color", "--color-soft", LIGHT, 3, "focus ring on the closing band"],
  ["--color-control-border", "--color-canvas", LIGHT, 3, "language switch, placeholder tag"],
  ["--color-control-border", "--color-surface", LIGHT, 3, "placeholder tag in the vendor panel"],
  [
    "--color-control-border",
    "--color-soft",
    LIGHT,
    3,
    "control edges on a soft panel (legal pages)",
  ],
  ["--color-on-dark", "--color-ink", LIGHT, 4.5, "dark pill label"],
  ["--color-on-dark", "--color-ink-raised", LIGHT, 4.5, "dark pill label on hover"],
  ["--color-ink", "--color-message", LIGHT, 4.5, "request bubble in the Ask cards"],
  ["--color-ink", "--color-soft", LIGHT, 4.5, "closing band text and placeholder marks"],
  ["--color-text", "--color-canvas", DARK, 4.5, "money panel text"],
  ["--color-text", "--color-surface", DARK, 4.5, "money facts"],
  ["--color-text-muted", "--color-canvas", DARK, 4.5, "money lede and footnote"],
  ["--color-text-muted", "--color-surface", DARK, 4.5, "money fact details"],
  ["--color-text-echo", "--color-canvas", DARK, 3, "money heading echo (large text only)"],
  ["--color-wayfinding-strong", "--color-canvas", DARK, 4.5, "refunds link in the panel"],
  ["--color-wayfinding-strong", "--color-surface", DARK, 4.5, "a link on a raised dark surface"],
  ["--focus-outline-color", "--color-canvas", DARK, 3, "focus ring in the panel"],
];

describe("the brand's colours (D-065; the owner, 2026-12-06)", () => {
  it("finds the stylesheets and the theme's colour tokens it checks", () => {
    expect(Object.keys(appCss)).toEqual(
      expect.arrayContaining([
        "app/globals.css",
        "app/landing.css",
        "app/legal.css",
        "app/start.css",
      ]),
    );
    for (const token of [
      "--color-canvas",
      "--color-tint",
      "--focus-outline-color",
      "--color-text-primary",
    ]) {
      expect(themeColourTokens.has(token), token).toBe(true);
    }
  });

  it.each(Object.keys(appCss))("%s sets no colour token packages/ui defines", (file) => {
    const declared = [...(appCss[file] ?? "").matchAll(/(?:^|[\s;{])(--[a-z0-9-]+)\s*:/g)].map(
      (m) => m[1],
    );
    expect(declared.filter((name) => name !== undefined && themeColourTokens.has(name))).toEqual(
      [],
    );
  });

  it.each(Object.keys(appCss))(
    "%s holds no literal colour outside the phone, the pill's lip and print rules",
    (file) => {
      const text = appCss[file] ?? "";
      const literals = [...text.matchAll(LITERAL_COLOUR)]
        .filter((m) => !inSelector(text, m.index) && !allowedLiteral(file, text, m.index))
        .map(
          (m) => `${contextOf(text, m.index).selector} { ${contextOf(text, m.index).declaration} }`,
        );
      const keywords = [...text.matchAll(COLOUR_KEYWORD)]
        .filter((m) => !NOT_A_COLOUR.has((m[2] ?? "").toLowerCase()))
        .filter((m) => !allowedLiteral(file, text, m.index + m[0].indexOf(m[1] ?? "")))
        .map((m) => m[1]);
      expect([...literals, ...keywords]).toEqual([]);
    },
  );

  it("keeps none of D-155's warm palette (cream, espresso, apricot, lilac, coral, rust) in the app", () => {
    // Every value of D-155's palette block, light and dark (git history: landing.css before item 4).
    const warm =
      /#(140f0a|2a2118|3a2d22|3d3126|4d3e31|6b5a49|8c7660|8f7a65|9a3412|a8937b|bba88f|d9cbb8|e6d8c3|e7e0f4|f0643c|f3e7d6|fbf4e9|ff8c69|ff9a7a|ffb89e|ffc7a6)\b|rgb\(42 33 24/i;
    const files = srcFiles.filter((f) => /\.(css|tsx?|svg)$/.test(f));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files)
      expect(readFileSync(`${srcDir}${file}`, "utf8"), file).not.toMatch(warm);
    expect(pair("--color-canvas")).toEqual(["#ffffff", "#0f0f0f"]);
  });
});

describe("the website palette", () => {
  it.each(PAIRS)("%s on %s (mode %i) is at least %f:1 (%s)", (fg, bg, mode, min) => {
    expect(contrast(pair(fg)[mode], pair(bg)[mode])).toBeGreaterThanOrEqual(min);
  });

  it("keeps lime for the top bar's action only: no lime in the app's stylesheets", () => {
    for (const [file, text] of Object.entries(appCss)) {
      expect(text.toLowerCase(), file).not.toContain("dcf58f");
      expect(text.match(/--color-cta\b/g) ?? [], file).toHaveLength(0);
    }
  });

  it("relies on the brand theme mapping Astryx's own names to the palette's values", () => {
    expect(pair("--color-text-accent")).toEqual(pair("--color-wayfinding-strong"));
    expect(pair("--color-text-primary")).toEqual(pair("--color-text"));
    expect(pair("--color-background-body")).toEqual(pair("--color-canvas"));
  });
});

/** The phone's iOS colours (landing.css, `.phone-figure`): plain values, light mode only. */
function iosColour(name: string): string {
  const start = css.indexOf(".phone-figure {");
  expect(start).toBeGreaterThan(-1);
  const phone = css.slice(start, css.indexOf("}", start));
  const value = new RegExp(`\\s${name}:\\s*(#[0-9a-f]{6});`).exec(phone)?.[1];
  if (value === undefined) throw new Error(`${name} is not a colour of the phone`);
  return value;
}

/** [foreground, background, where it is used]; all small text, so 4.5:1. */
const IOS_PAIRS: [string, string, string][] = [
  ["#ffffff", "--ios-green", "the customer's bubbles"],
  ["--ios-text", "--ios-grey", "Dovo's bubbles and the order card"],
  ["--ios-secondary-on-grey", "--ios-grey", "the card's store line"],
  ["--ios-secondary", "--ios-screen", "time, status and the compose field"],
  ["--ios-secondary", "--ios-bar", "Dovo's line in the header"],
  ["--ios-blue", "--ios-screen", "the suggested replies"],
  ["--ios-blue", "--ios-bar", "the back chevron"],
];

describe("the phone's iOS colours (D-155)", () => {
  it.each(IOS_PAIRS)("%s on %s is at least 4.5:1 (%s)", (fg, bg) => {
    const colour = (token: string): string => (token.startsWith("#") ? token : iosColour(token));
    expect(contrast(colour(fg), colour(bg))).toBeGreaterThanOrEqual(4.5);
  });
});
