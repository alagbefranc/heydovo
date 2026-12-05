import "./globals.css";

import { HeyDovoTheme, themeRootAttributes } from "@heydovo/ui";
import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";

import { localeFromAcceptLanguage } from "../lib/locale";
import { funnelDisplay, funnelSans } from "./fonts";

/** Every page renders on request, so every response carries its own CSP nonce. */
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Hey Dovo",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
  formatDetection: { telephone: false, email: false, address: false },
};

/** Opened from a text on a phone: edge to edge, the keyboard resizes the layout, zoom stays on. */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: "#FFFFFF",
  colorScheme: "light",
};

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}): Promise<ReactNode> {
  const locale = localeFromAcceptLanguage((await headers()).get("accept-language"));
  return (
    <html
      lang={locale === "fr" ? "fr-CA" : "en-CA"}
      className={`${funnelDisplay.variable} ${funnelSans.variable}`}
      {...themeRootAttributes}
    >
      <body>
        <HeyDovoTheme>{children}</HeyDovoTheme>
      </body>
    </html>
  );
}
