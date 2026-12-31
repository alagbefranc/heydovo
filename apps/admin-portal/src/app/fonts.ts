import localFont from "next/font/local";

/** Funnel Display and Funnel Sans (SIL OFL), self-hosted from packages/ui: the CSP allows 'self'. */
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
