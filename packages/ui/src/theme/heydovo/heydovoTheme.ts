/**
 * The Hey Dovo Astryx theme: research.md §4.0 (D-065) mapped onto Astryx's semantic tokens, plus
 * every Hey Dovo token as a theme-local token so the four web apps read one set of names.
 *
 * This is the source. Apps import the BUILT files (`heydovo.css` + `heydovo.js`, written beside this
 * file by `pnpm --filter @heydovo/ui build:theme`), never this module: a runtime theme injects a
 * <style> element at hydration, which the strict CSP blocks. `pnpm --filter @heydovo/ui test` fails
 * when the built files are stale.
 */
import { defineTheme } from "@astryxdesign/core/theme";

import { colorTokens, scalarTokens } from "../../tokens";

const c = colorTokens;

/** A `[light, dark]` pair as Astryx's tuple type. */
function pair(token: keyof typeof colorTokens): [string, string] {
  return [c[token][0], c[token][1]];
}

/** Astryx's own semantic tokens, set from §4.0. */
const astryxTokens: Record<string, string | [string, string]> = {
  // Astryx semantic roles, from §4.0. Accent = the wayfinding-strong blue: link text and focus.
  "--color-accent": pair("--color-wayfinding-strong"),
  "--color-text-accent": pair("--color-wayfinding-strong"),
  "--color-icon-accent": pair("--color-wayfinding-strong"),
  "--color-on-accent": ["#FFFFFF", "#0F0F0F"],
  "--color-background-body": pair("--color-canvas"),
  "--color-background-surface": pair("--color-surface"),
  "--color-background-card": pair("--color-surface"),
  "--color-background-popover": pair("--color-surface"),
  "--color-background-muted": pair("--color-soft"),
  "--color-background-inverted": ["#0F0F0F", "#FFFFFF"],
  "--color-text-primary": pair("--color-text"),
  "--color-text-secondary": pair("--color-text-muted"),
  "--color-icon-primary": pair("--color-text"),
  "--color-icon-secondary": pair("--color-text-muted"),
  "--color-border": pair("--color-hairline"),
  "--color-border-emphasized": pair("--color-control-border"),
  "--color-on-dark": pair("--color-on-dark"),
  "--focus-outline-color": pair("--color-wayfinding-strong"),
  "--focus-outline-width": "2px",
  "--focus-outline-offset": "3px",
  // No elevation in this style: depth is tone and hairlines.
  "--shadow-low": "none",
  "--shadow-med": "none",
  "--shadow-high": "none",
  "--border-width": "1px",
  "--radius-inner": "8px",
  "--radius-container": "12px",
  "--radius-page": "12px",
  "--duration-fast": "120ms",
  "--duration-medium": "200ms",
  "--duration-slow": "320ms",
  "--font-family-body": "var(--font-body)",
  "--font-family-heading": "var(--font-display)",
};

/**
 * Hey Dovo's own names (research.md §4.2 names, §4.0 values) for custom components and app CSS.
 * A name Astryx already owns (`--color-on-dark`, `--duration-fast`, `--radius-inner`, ...) is set
 * once, in `astryxTokens`, to the same value.
 */
const hdEntries: [string, string | [string, string]][] = [
  ...(Object.keys(colorTokens) as (keyof typeof colorTokens)[]).map(
    (name): [string, [string, string]] => [name, pair(name)],
  ),
  ...Object.entries(scalarTokens),
];
const hdTokens: Record<string, string | [string, string]> = Object.fromEntries(
  hdEntries.filter(([name]) => !(name in astryxTokens)),
);

export const heydovoTheme = defineTheme({
  name: "heydovo",
  tokens: astryxTokens,
  localTokens: hdTokens,

  components: {
    // Colours are token references, never literals: the tokens above are the one source.
    // Pills: 44 px, or 48 px for the main action (packages/ui/CLAUDE.md touch targets). Labels are
    // Funnel Sans uppercase with label tracking (critique.md item 14).
    button: {
      base: {
        borderRadius: "9999px",
        fontFamily: "var(--font-body)",
        fontWeight: "600",
        letterSpacing: "0.08em",
        textTransform: "uppercase",
        boxShadow: "none",
      },
      "size:md": { height: "44px", minHeight: "44px", paddingInline: "22px", fontSize: "13px" },
      "size:lg": { height: "48px", minHeight: "48px", paddingInline: "28px", fontSize: "14px" },
      // primary = the lime conversion action ("Text Dovo", once per screen: the top bar).
      "variant:primary": {
        backgroundColor: "var(--color-cta)",
        color: "var(--color-on-cta)",
        ":hover": { backgroundColor: "var(--color-cta-pressed)" },
        ":active": { backgroundColor: "var(--color-cta-pressed)" },
      },
      // secondary = the black pill for every other in-page action (research.md §5.4).
      "variant:secondary": {
        backgroundColor: "var(--color-ink)",
        color: "var(--color-on-dark)",
        borderColor: "var(--color-ink)",
        ":hover": { backgroundColor: "var(--color-ink-raised)" },
      },
    },
    badge: {
      base: {
        backgroundColor: "var(--color-soft)",
        color: "var(--color-text)",
        borderRadius: "9999px",
        fontWeight: "500",
        letterSpacing: "0.12em",
        textTransform: "uppercase",
      },
    },
  },
});
