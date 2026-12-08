import { describe, expect, it } from "vitest";

import { type ColorToken, colorTokens } from "../src/tokens";
import { contrast } from "./contrast";

const light = (t: ColorToken): string => colorTokens[t][0];
const dark = (t: ColorToken): string => colorTokens[t][1];

describe("colour tokens are research.md §4.0 (D-065), with no blue (D-178)", () => {
  it("keeps the decided light values", () => {
    expect(Object.fromEntries(Object.entries(colorTokens).map(([k, v]) => [k, v[0]]))).toEqual({
      "--color-canvas": "#FFFFFF",
      "--color-surface": "#FFFFFF",
      "--color-soft": "#EFEFEF",
      "--color-tint": "#EFEFEF",
      "--color-ink": "#0F0F0F",
      "--color-ink-raised": "#222222",
      "--color-text": "#0F0F0F",
      "--color-text-muted": "#4C4C4C",
      "--color-text-echo": "#898989",
      "--color-on-dark": "#FFFFFF",
      "--color-on-dark-muted": "#B2B2B2",
      "--color-hairline": "rgba(0, 0, 0, 0.14)",
      "--color-control-border": "#4C4C4C",
      "--color-wayfinding": "#0F0F0F",
      "--color-wayfinding-strong": "#0F0F0F",
      "--color-link-on-dark": "#FFFFFF",
      "--color-cta": "#DCF58F",
      "--color-on-cta": "#0F0F0F",
      "--color-cta-pressed": "#CDE87C",
      "--color-message": "#EFEFEF",
      "--color-message-reply": "#EFEFEF",
    });
  });

  it("keeps the derived dark values", () => {
    expect(dark("--color-canvas")).toBe("#0F0F0F");
    for (const t of [
      "--color-surface",
      "--color-soft",
      "--color-tint",
      "--color-ink-raised",
    ] as const) {
      expect(dark(t)).toBe("#222222");
    }
    expect(dark("--color-text")).toBe("#FFFFFF");
    expect(dark("--color-text-muted")).toBe("#B2B2B2");
    expect(dark("--color-text-echo")).toBe("#9D9D9D");
    expect(dark("--color-hairline")).toBe("rgba(255, 255, 255, 0.12)");
    expect(dark("--color-control-border")).toBe("#898989");
    expect(dark("--color-wayfinding-strong")).toBe("#FFFFFF");
    expect(dark("--color-wayfinding")).toBe("#FFFFFF");
    expect(dark("--color-cta")).toBe(light("--color-cta"));
    expect(dark("--color-message")).toBe("#222222");
    expect(dark("--color-message-reply")).toBe("#222222");
  });
});

describe("contrast holds (WCAG 2.2 AA)", () => {
  const AA = 4.5;
  const AA_LARGE = 3;

  it.each([
    ["text on canvas", light("--color-text"), light("--color-canvas"), AA],
    ["text on tint", light("--color-text"), light("--color-tint"), AA],
    ["muted on canvas", light("--color-text-muted"), light("--color-canvas"), AA],
    ["muted on tint", light("--color-text-muted"), light("--color-tint"), AA],
    ["muted on soft", light("--color-text-muted"), light("--color-soft"), AA],
    ["link on canvas", light("--color-wayfinding-strong"), light("--color-canvas"), AA],
    ["link on tint", light("--color-wayfinding-strong"), light("--color-tint"), AA],
    [
      "link on soft (Dovo bubble)",
      light("--color-wayfinding-strong"),
      light("--color-message-reply"),
      AA,
    ],
    ["text on customer bubble", light("--color-text"), light("--color-message"), AA],
    ["text on Dovo bubble", light("--color-text"), light("--color-message-reply"), AA],
    ["ink on lime", light("--color-on-cta"), light("--color-cta"), AA],
    ["ink on pressed lime", light("--color-on-cta"), light("--color-cta-pressed"), AA],
    ["white on the black pill", light("--color-on-dark"), light("--color-ink"), AA],
    ["on-dark on ink", light("--color-on-dark"), light("--color-ink"), AA],
    ["on-dark-muted on ink", light("--color-on-dark-muted"), light("--color-ink"), AA],
    [
      "on-dark-muted on ink-raised",
      light("--color-on-dark-muted"),
      light("--color-ink-raised"),
      AA,
    ],
    ["link on dark", light("--color-link-on-dark"), light("--color-ink"), AA],
    ["link on dark raised", light("--color-link-on-dark"), light("--color-ink-raised"), AA],
    [
      "control border on canvas (3:1 for controls)",
      light("--color-control-border"),
      light("--color-canvas"),
      AA_LARGE,
    ],
    [
      "echo on canvas, 24 px and up only",
      light("--color-text-echo"),
      light("--color-canvas"),
      AA_LARGE,
    ],
    ["dark: text on canvas", dark("--color-text"), dark("--color-canvas"), AA],
    ["dark: text on surface", dark("--color-text"), dark("--color-surface"), AA],
    ["dark: muted on surface", dark("--color-text-muted"), dark("--color-surface"), AA],
    ["dark: echo on canvas", dark("--color-text-echo"), dark("--color-canvas"), AA],
    ["dark: link on canvas", dark("--color-wayfinding-strong"), dark("--color-canvas"), AA],
    ["dark: link on surface", dark("--color-wayfinding-strong"), dark("--color-surface"), AA],
    [
      "dark: control border on canvas",
      dark("--color-control-border"),
      dark("--color-canvas"),
      AA_LARGE,
    ],
  ])("%s", (_name, fg, bg, floor) => {
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(floor);
  });

  it("has no blue token, light or dark (D-178: links, dots, focus and tints are ink or grey)", () => {
    const blue = (hex: string): boolean => {
      const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
      if (m === null) return false;
      const [r, g, b] = [m[1], m[2], m[3]].map((x) => Number.parseInt(x ?? "", 16));
      return (b ?? 0) - (r ?? 0) > 40 && (b ?? 0) - (g ?? 0) > 20;
    };
    expect(Object.values(colorTokens).flat().filter(blue)).toEqual([]);
  });

  it("draws the light hairline in see-through ink that lands on #DBDBDB over white (D-178)", () => {
    const m = /^rgba\(0, 0, 0, ([\d.]+)\)$/.exec(light("--color-hairline"));
    expect(m).not.toBeNull();
    const onWhite = Math.round(255 * (1 - Number(m?.[1])));
    expect(Math.abs(onWhite - 0xdb)).toBeLessThanOrEqual(2);
  });

  it("keeps the echo grey off the tint (3.06:1, no margin): TwoToneHeading's muted tone is for that", () => {
    expect(contrast(light("--color-text-echo"), light("--color-tint"))).toBeLessThan(3.1);
    expect(contrast(light("--color-text-muted"), light("--color-tint"))).toBeGreaterThanOrEqual(AA);
  });
});
