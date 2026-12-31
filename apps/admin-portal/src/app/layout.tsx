import "./globals.css";

import { HeyDovoTheme, themeRootAttributes } from "@heydovo/ui";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import { funnelDisplay, funnelSans } from "./fonts";

/** Every page renders on request, so every response carries its own CSP nonce. */
export const dynamic = "force-dynamic";

/** Not indexed: here, and as X-Robots-Tag on every response (src/lib/security-headers.ts). */
export const metadata: Metadata = {
  title: "Hey Dovo staff",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
  formatDetection: { telephone: false, email: false, address: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: "#FFFFFF",
  colorScheme: "light",
};

export default function RootLayout({ children }: { children: ReactNode }): ReactNode {
  return (
    <html
      lang="en-CA"
      className={`${funnelDisplay.variable} ${funnelSans.variable}`}
      {...themeRootAttributes}
    >
      <head>
        {/* Astryx's menu and select placement rules as a file: Astryx finds this id and adds no
            inline <style>, which the CSP blocks (test/layer-rules.test.ts keeps it in step). */}
        <link id="astryx-layer-slide-rules" rel="stylesheet" href="/astryx-layer-slide-rules.css" />
      </head>
      <body>
        <HeyDovoTheme>{children}</HeyDovoTheme>
      </body>
    </html>
  );
}
