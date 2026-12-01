import localFont from "next/font/local";

/**
 * Funnel Display and Funnel Sans (SIL Open Font License, packages/ui/fonts/OFL.txt), self-hosted
 * from packages/ui (D-066: the CSP allows fonts from 'self' only). next/font serves them from the
 * site, preloads them, uses font-display: swap and generates a size-adjusted fallback face so the
 * swap does not shift the layout (research.md §8.5). The files are Google Fonts' "latin" subset:
 * Basic Latin, Latin-1 Supplement (French accents, « », ×) and general punctuation.
 */
export const funnelDisplay = localFont({
  src: "../../node_modules/@heydovo/ui/fonts/funnel-display-latin.woff2",
  weight: "300 800",
  style: "normal",
  display: "swap",
  preload: true,
  variable: "--hd-font-display-face",
  adjustFontFallback: "Arial",
});

export const funnelSans = localFont({
  src: "../../node_modules/@heydovo/ui/fonts/funnel-sans-latin.woff2",
  weight: "300 800",
  style: "normal",
  display: "swap",
  preload: true,
  variable: "--hd-font-body-face",
  adjustFontFallback: "Arial",
});
