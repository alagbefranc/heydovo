// Hey Dovo · Quiet Ledger theme for Meta Astryx (@astryxdesign/core 0.7.11).
// Source of truth: ../../tokens.json. Rule: cobalt only on the primary Button.
// --color-accent is INK so focus rings, checkboxes, segmented selection and links stay ink.
import { defineTheme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral";

const t = {
  canvas: ["#f9fafc", "#0b1016"],
  card: ["#ffffff", "#131921"],
  mist: ["#edf0f4", "#1b222b"],
  sunken: ["#e6eaef", "#070a10"],
  hairline: ["#dadee3", "#272e38"],
  strong: ["#b9bec6", "#404854"],
  input: ["#808790", "#6d7580"],
  ink: ["#111b28", "#f1f4f6"],
  ink2: ["#404854", "#bec5cc"],
  muted: ["#616a75", "#979faa"],
  disabled: ["#9a9fa6", "#585e66"],
  cobalt: ["#2955d3", "#3a68e0"],
  cobaltHover: ["#2048be", "#325fd6"],
  cobaltPressed: ["#1b3ea5", "#2c55c5"],
  okFg: ["#386649", "#8ec7a1"],
  okBg: ["#e6f4ea", "#18281e"],
  warnFg: ["#805b2c", "#e3be80"],
  warnBg: ["#fbf1dc", "#302412"],
  errFg: ["#a04038", "#ef958b"],
  errBg: ["#ffebe9", "#381e1c"],
  infoFg: ["#495e6d", "#a1bbcf"],
  infoBg: ["#eaf1f6", "#1b252d"],
} as const;
const ld = (k: keyof typeof t) => [t[k][0], t[k][1]] as [string, string];
const cssLD = (k: keyof typeof t) => `light-dark(${t[k][0]}, ${t[k][1]})`;

export const heydovoTheme = defineTheme({
  name: "heydovo",
  extends: neutralTheme,
  typography: {
    scale: { base: 16, ratio: 1.2 },
    body: {
      family: "Funnel Sans",
      fallbacks: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    },
    heading: {
      family: "Funnel Display",
      fallbacks: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
      weights: { 1: "normal", 2: "normal", 3: "normal", 4: "medium" },
    } /* Cohere: regular-weight headings; scale and space carry hierarchy */,
  },
  motion: { fast: 150, medium: 250, slow: 400, ratio: 0.75 },
  tokens: {
    "--color-background-body": ld("canvas"),
    "--color-background-surface": ld("card"),
    "--color-background-card": ld("card"),
    "--color-background-popover": ld("card"),
    "--color-background-muted": ld("mist"),
    "--color-accent": ld("ink"),
    "--color-accent-muted": ld("mist"),
    "--color-on-accent": [t.card[0], t.canvas[1]],
    "--color-text-primary": ld("ink"),
    "--color-text-secondary": ld("muted"),
    "--color-text-disabled": ld("disabled"),
    "--color-text-accent": ld("ink"),
    "--color-icon-primary": ld("ink"),
    "--color-icon-secondary": ld("muted"),
    "--color-icon-accent": ld("ink"),
    "--color-border": ld("hairline"),
    "--color-border-emphasized": ld("input"),
    "--color-skeleton": ld("mist"),
    "--color-success": ld("okFg"),
    "--color-success-muted": ld("okBg"),
    "--color-text-success": ld("okFg"),
    "--color-on-success-muted": ld("okFg"),
    "--color-warning": ld("warnFg"),
    "--color-warning-muted": ld("warnBg"),
    "--color-text-warning": ld("warnFg"),
    "--color-on-warning-muted": ld("warnFg"),
    "--color-on-warning": [t.card[0], t.canvas[1]],
    "--color-error": ld("errFg"),
    "--color-error-muted": ld("errBg"),
    "--color-text-error": ld("errFg"),
    "--color-on-error-muted": ld("errFg"),
    "--color-info": ld("infoFg"),
    "--color-info-muted": ld("infoBg"),
    "--color-text-info": ld("infoFg"),
    "--color-on-info-muted": ld("infoFg"),
    // 44px minimum targets (WCAG 2.5.5-style, Francis's checklist #8): Astryx defaults are 28/32/36.
    "--size-element-sm": "36px",
    "--size-element-md": "44px",
    "--size-element-lg": "52px",
    // Radii and type scale derived from Refero style d8062331 (Cohere, organic enterprise agency):
    // controls 4px -> 6px, panels 20px, lead-form panel 22px, buttons pill (component override below).
    "--radius-element": "6px",
    "--radius-container": "20px",
    "--radius-page": "22px",
    // display = Cohere "display" (96/1, 400, -0.02em) scaled for a 13-word promise; display-2 = "heading" 48/1.2; display-3 = "heading-small" 32/1.2
    "--text-display-1-size": "72px",
    "--text-display-1-leading": "76px",
    "--text-display-1-weight": "400",
    "--text-display-2-size": "48px",
    "--text-display-2-leading": "58px",
    "--text-display-2-weight": "400",
    "--text-display-3-size": "32px",
    "--text-display-3-leading": "38px",
    "--text-display-3-weight": "400",
    "--text-body-size": "16px",
    "--text-body-leading": "22px",
    "--text-large-size": "18px",
    "--text-large-leading": "25px",
    "--text-large-weight": "400",
    "--text-supporting-size": "14px",
    "--text-supporting-leading": "20px",
    "--text-label-size": "14px",
    "--text-label-leading": "20px",
    "--text-label-weight": "560",
  },
  adaptations: {
    rules: [
      {
        when: { width: { below: "md" } },
        value: {
          tokens: {
            "--text-display-1-size": "44px",
            "--text-display-1-leading": "48px",
            "--text-display-2-size": "32px",
            "--text-display-2-leading": "38px",
            "--text-display-3-size": "26px",
            "--text-display-3-leading": "32px",
          },
        },
      },
    ],
  },
  components: {
    button: {
      // Cohere capsule: 9999px radius, 24px side padding, regular weight
      base: { borderRadius: "9999px", paddingInline: "24px", fontWeight: "400" },
      "variant:primary": { backgroundColor: cssLD("cobalt"), color: "#ffffff" },
      // Quiet Ledger secondary = outlined card-white, not the neutral theme's grey fill
      "variant:secondary": {
        backgroundColor: "transparent",
        boxShadow: "inset 0 0 0 1px var(--color-text-primary)",
      },
    },
  },
});
