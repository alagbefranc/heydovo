// @heydovo/ui: the Hey Dovo Astryx theme, tokens and the shared components the four web apps use.
// Read packages/ui/CLAUDE.md before adding a component.

export { BrandHeader } from "./components/BrandHeader";
export { ConversationThread, type ThreadMessage } from "./components/ConversationThread";
export { Eyebrow } from "./components/Eyebrow";
export { LanguageToggle, type Language } from "./components/LanguageToggle";
export { PhotoTile } from "./components/PhotoTile";
export { TwoToneHeading } from "./components/TwoToneHeading";
export { Wordmark } from "./components/Wordmark";
export { type DisplayLocale } from "./money";
export { HeyDovoTheme } from "./theme/HeyDovoTheme";

/**
 * Attributes for the server-rendered <html>, so the theme's tokens apply on first paint, before the
 * root Theme syncs them on hydration (Astryx: "set data-theme on <html> in your root layout").
 */
export const themeRootAttributes = {
  "data-astryx-theme": "heydovo",
  "data-theme": "light",
} as const;
