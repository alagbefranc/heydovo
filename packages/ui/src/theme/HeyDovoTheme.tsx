"use client";

import { Theme } from "@astryxdesign/core/theme";
import type { ReactNode } from "react";

import { heydovoTheme } from "./heydovo/heydovo.js";

export interface HeyDovoThemeProps {
  children: ReactNode;
  /**
   * `light` for the public website (research.md §4.3: the source style is light-only). A nested
   * `dark` Theme draws one region with §4.0's dark set (the landing page's "your money" chapter).
   */
  mode?: "light" | "dark" | "system";
}

/**
 * The Hey Dovo Astryx theme, built (`heydovo.js` + `heydovo.css`): Astryx skips runtime <style>
 * injection for a built theme, so the strict CSP holds. The app also loads `@heydovo/ui/theme.css`
 * and puts `themeRootAttributes` on <html> so the first paint is themed before hydration.
 */
export function HeyDovoTheme({ children, mode = "light" }: HeyDovoThemeProps): ReactNode {
  return (
    <Theme theme={heydovoTheme} mode={mode}>
      {children}
    </Theme>
  );
}
