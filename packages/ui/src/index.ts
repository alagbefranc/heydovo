// @heydovo/ui: the Hey Dovo Astryx theme, tokens and the shared components the four web apps use.
// Read packages/ui/CLAUDE.md before adding a component.

export { BrandHeader, type BrandHeaderProps, type HeaderLink } from "./components/BrandHeader";
export {
  ConversationThread,
  type ConversationThreadProps,
  type Receipt,
  type ReceiptLine,
  type ThreadMessage,
} from "./components/ConversationThread";
export { Eyebrow, type EyebrowProps } from "./components/Eyebrow";
export {
  LanguageToggle,
  type Language,
  type LanguageToggleProps,
} from "./components/LanguageToggle";
export { PhotoTile, type PhotoTileProps } from "./components/PhotoTile";
export { TwoToneHeading, type TwoToneHeadingProps } from "./components/TwoToneHeading";
export { BrandMark, DovoAvatar, Wordmark } from "./components/Wordmark";
export { type DisplayLocale, formatCad, sumCents } from "./money";
export { HeyDovoTheme, type HeyDovoThemeProps } from "./theme/HeyDovoTheme";
export { colorTokens, type ColorPair, type ColorToken, scalarTokens } from "./tokens";

/**
 * Attributes for the server-rendered <html>, so the theme's tokens apply on first paint, before the
 * root Theme syncs them on hydration (Astryx: "set data-theme on <html> in your root layout").
 */
export const themeRootAttributes = {
  "data-astryx-theme": "heydovo",
  "data-theme": "light",
} as const;
