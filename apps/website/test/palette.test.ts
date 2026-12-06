import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * The website's palette (D-155), read from landing.css: every token is a `light-dark()` pair (the
 * money panel is a nested dark Theme), and each text and background pair listed below, the ones
 * the page uses, meets WCAG 2.2 AA: 4.5:1 for text, 3:1 for large text (24 px and up, or 19 px
 * bold), focus rings and control borders. The phone's own iOS colours are checked the same way.
 */

const css = readFileSync(fileURLToPath(new URL("../src/app/landing.css", import.meta.url)), "utf8");

function paletteBlock(): string {
  const start = css.indexOf('[data-astryx-theme="heydovo"] {');
  expect(start).toBeGreaterThan(-1);
  return css.slice(start, css.indexOf("}", start));
}

const block = paletteBlock();

/** A token's [light, dark] pair, following `var()` references inside the block. */
function pair(name: string): [string, string] {
  const match = new RegExp(`\\s${name}:\\s*([^;]+);`).exec(block);
  if (match?.[1] === undefined) throw new Error(`${name} is not in the palette`);
  const value = match[1].trim();
  const ref = /^var\((--[a-z-]+)\)$/.exec(value);
  if (ref?.[1] !== undefined) return pair(ref[1]);
  const lightDark = /^light-dark\((#[0-9a-f]{6}),\s*(#[0-9a-f]{6})\)$/.exec(value);
  if (lightDark?.[1] === undefined || lightDark[2] === undefined) {
    throw new Error(`${name} is not a light-dark() pair of hex colours: ${value}`);
  }
  return [lightDark[1], lightDark[2]];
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
  ["--color-text", "--color-soft", LIGHT, 4.5, "third step's well, FAQ icon disc"],
  ["--color-text-muted", "--color-canvas", LIGHT, 4.5, "ledes, footer"],
  ["--color-text-muted", "--color-surface", LIGHT, 4.5, "card bodies, FAQ answers"],
  ["--color-text-muted", "--color-soft", LIGHT, 4.5, "muted text on a soft well"],
  ["--color-text-echo", "--color-canvas", LIGHT, 3, "headline echo (large text only)"],
  ["--color-wayfinding-strong", "--color-canvas", LIGHT, 4.5, "links"],
  ["--color-wayfinding-strong", "--color-surface", LIGHT, 4.5, "links on cards"],
  ["--focus-outline-color", "--color-canvas", LIGHT, 3, "focus ring"],
  ["--color-control-border", "--color-canvas", LIGHT, 3, "language switch, placeholder tag"],
  ["--color-on-dark", "--color-ink", LIGHT, 4.5, "dark pill label"],
  ["--color-ink", "--color-message", LIGHT, 4.5, "request bubble in the Ask cards"],
  ["--color-ink", "--hd-apricot", LIGHT, 4.5, "closing band text"],
  ["--focus-outline-color", "--hd-apricot", LIGHT, 3, "focus ring on the closing band"],
  ["--color-control-border", "--color-surface", LIGHT, 3, "placeholder tag in the vendor panel"],
  ["--focus-outline-color", "--color-surface", LIGHT, 3, "focus ring on cards"],
  ["--color-on-dark", "--color-ink-raised", LIGHT, 4.5, "dark pill label on hover"],
  ["--color-text", "--color-canvas", DARK, 4.5, "money panel text"],
  ["--color-text", "--color-surface", DARK, 4.5, "money facts"],
  ["--color-text-muted", "--color-canvas", DARK, 4.5, "money lede and footnote"],
  ["--color-text-muted", "--color-surface", DARK, 4.5, "money fact details"],
  ["--color-text-echo", "--color-canvas", DARK, 3, "money heading echo (large text only)"],
  ["--color-wayfinding-strong", "--color-canvas", DARK, 4.5, "refunds link in the panel"],
  ["--focus-outline-color", "--color-canvas", DARK, 3, "focus ring in the panel"],
];

describe("the website palette (D-155)", () => {
  it.each(PAIRS)("%s on %s (mode %i) is at least %f:1 (%s)", (fg, bg, mode, min) => {
    expect(contrast(pair(fg)[mode], pair(bg)[mode])).toBeGreaterThanOrEqual(min);
  });

  it("keeps lime for the top bar's action only: no lime value in the palette", () => {
    expect(block.toLowerCase()).not.toContain("dcf58f");
    expect(css.match(/--color-cta\b/g) ?? []).toHaveLength(0);
  });

  it("gives Astryx's own names the palette's values", () => {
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
