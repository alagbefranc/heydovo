/**
 * Hey Dovo design tokens: docs/design/website/research.md §4.0 (D-065).
 *
 * The colour values and roles are §4.0's; the token names, type scale, spacing, shape and motion are
 * §4.2's (everything in §4.2 that is not a colour or a font stands). The Astryx theme in
 * `src/theme/heydovo` is built from this file, so this is the one place a value changes.
 *
 * Colours are `[light, dark]`. The website ships light only (research.md §4.3: the source style is
 * light-only); the dark set is §4.0's derived one, for the apps that offer dark mode at their own
 * steps. A dark value equal to the light one is written twice on purpose.
 */

export type ColorPair = readonly [light: string, dark: string];

/** research.md §4.0, light and dark tables. Keys are CSS custom property names. */
export const colorTokens = {
  // Surfaces
  "--color-canvas": ["#FFFFFF", "#0F0F0F"],
  "--color-surface": ["#FFFFFF", "#222222"],
  "--color-soft": ["#EFEFEF", "#222222"],
  /** Was a light blue; the soft grey since D-178 (no blue). */
  "--color-tint": ["#EFEFEF", "#222222"],
  "--color-ink": ["#0F0F0F", "#0F0F0F"],
  "--color-ink-raised": ["#222222", "#222222"],
  // Text
  "--color-text": ["#0F0F0F", "#FFFFFF"],
  "--color-text-muted": ["#4C4C4C", "#B2B2B2"],
  /** The second phrase of a two-tone headline, 24 px and larger only (AA large text). */
  "--color-text-echo": ["#898989", "#9D9D9D"],
  "--color-on-dark": ["#FFFFFF", "#FFFFFF"],
  "--color-on-dark-muted": ["#B2B2B2", "#B2B2B2"],
  // Lines
  /** See-through ink (D-178): on white it lands on the old #DBDBDB, and it blends over any fill. */
  "--color-hairline": ["rgba(0, 0, 0, 0.14)", "rgba(255, 255, 255, 0.12)"],
  "--color-control-border": ["#4C4C4C", "#898989"],
  // Accents: the role is part of the token. No blue anywhere (D-178): these roles are ink on
  // light surfaces and white in the dark set; the names stay so the apps' CSS keeps working.
  /** Dots, drawn marks, small icons. */
  "--color-wayfinding": ["#0F0F0F", "#FFFFFF"],
  /** Link text and the focus ring. */
  "--color-wayfinding-strong": ["#0F0F0F", "#FFFFFF"],
  /** Links and the focus ring on a dark surface. */
  "--color-link-on-dark": ["#FFFFFF", "#FFFFFF"],
  /** The one conversion action per screen ("Text Dovo"). Never a background, icon or hover elsewhere. */
  "--color-cta": ["#DCF58F", "#DCF58F"],
  "--color-on-cta": ["#0F0F0F", "#0F0F0F"],
  "--color-cta-pressed": ["#CDE87C", "#CDE87C"],
  // Conversation mock-up only
  "--color-message": ["#EFEFEF", "#222222"],
  "--color-message-reply": ["#EFEFEF", "#222222"],
} as const satisfies Record<`--color-${string}`, ColorPair>;

export type ColorToken = keyof typeof colorTokens;

/**
 * Fonts. The `--hd-font-*-face` variables are set by the app that loads the self-hosted files
 * (next/font/local in the Next.js apps; see packages/ui/CLAUDE.md, "Fonts"). Without them the
 * named family, then the system stack, is used.
 */
export const fontTokens = {
  "--font-display":
    'var(--hd-font-display-face, "Funnel Display"), system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  "--font-body":
    'var(--hd-font-body-face, "Funnel Sans"), system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  /** Labels: Funnel Sans 500, uppercase (critique.md item 14; no third family). */
  "--font-label": "var(--font-body)",
} as const;

/** research.md §4.2: type scale (rem), label tracking, weights. */
export const typeTokens = {
  "--text-caption": "0.75rem",
  "--text-body-sm": "0.875rem",
  "--text-body": "1rem",
  "--text-subheading": "1.125rem",
  "--text-heading-sm": "1.5rem",
  "--text-heading": "clamp(1.75rem, 1.2rem + 2.2vw, 2.25rem)",
  "--text-heading-lg": "clamp(2rem, 1.2rem + 3.4vw, 3rem)",
  "--text-display": "clamp(2.5rem, 1.3rem + 5.2vw, 4rem)",
  "--text-label": "0.8125rem",
  "--text-label-sm": "0.75rem",
  "--tracking-label": "0.12em",
  "--tracking-button": "0.08em",
  "--weight-regular": "400",
  "--weight-medium": "500",
  "--weight-strong": "600",
} as const;

/** research.md §4.2: 4 px spacing scale and page measures. */
export const spaceTokens = {
  "--space-1": "4px",
  "--space-2": "8px",
  "--space-3": "12px",
  "--space-4": "16px",
  "--space-5": "20px",
  "--space-6": "24px",
  "--space-8": "32px",
  "--space-10": "40px",
  "--space-12": "48px",
  "--space-16": "64px",
  "--space-20": "80px",
  "--space-30": "120px",
  "--page-max": "1280px",
  "--page-gutter": "16px",
} as const;

/** research.md §4.2: pills, 12 px cards, hairlines, touch sizes. No shadows. */
export const shapeTokens = {
  "--radius-pill": "9999px",
  "--radius-card": "12px",
  "--radius-inner": "8px",
  "--radius-bubble": "18px",
  "--size-touch": "44px",
  "--size-touch-main": "48px",
  "--focus-width": "2px",
  "--focus-offset": "3px",
  "--grid-pitch": "24px",
} as const;

/** research.md §4.2: motion. Durations drop to 0 under prefers-reduced-motion in the stylesheet. */
export const motionTokens = {
  "--duration-fast": "120ms",
  "--duration-default": "200ms",
  "--duration-slow": "320ms",
  "--ease-out": "cubic-bezier(0, 0, 0.2, 1)",
} as const;

/** Every non-colour token, for the theme's local tokens. */
export const scalarTokens = {
  ...fontTokens,
  ...typeTokens,
  ...spaceTokens,
  ...shapeTokens,
  ...motionTokens,
} as const;
