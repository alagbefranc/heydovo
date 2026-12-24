import "../globals.css";

import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import frFR from "@astryxdesign/core/locales/fr-FR.generated.js";
import { HeyDovoTheme, themeRootAttributes } from "@heydovo/ui";
import type { Metadata, Viewport } from "next";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";

import { isLang } from "../../lib/i18n";
import { funnelDisplay, funnelSans, handLabel } from "../fonts";

/** Every page renders on request, so every response carries its own CSP nonce. */
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Hey Dovo for stores",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
  formatDetection: { telephone: false, email: false, address: false },
};

/** A phone at the counter first: edge to edge, the keyboard resizes the layout, zoom stays on. */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  themeColor: "#FFFFFF",
  colorScheme: "light",
};

/** The root layout: `/en/…` or `/fr/…`; any other first segment is not a page. */
export default async function RootLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ lang: string }>;
}): Promise<ReactNode> {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const locale = lang === "fr" ? "fr-CA" : "en-CA";
  return (
    <html
      lang={locale}
      className={`${funnelDisplay.variable} ${funnelSans.variable} ${handLabel.variable}`}
      {...themeRootAttributes}
    >
      <head>
        {/* Astryx's menu and select placement rules as a file: Astryx finds this id and adds no
            inline <style>, which the CSP blocks (test/layer-rules.test.ts keeps it in step). */}
        <link id="astryx-layer-slide-rules" rel="stylesheet" href="/astryx-layer-slide-rules.css" />
      </head>
      <body>
        {/* Astryx's own words (navigation, loading labels) in the page's language. */}
        <InternationalizationProvider locale={locale} messages={{ "fr-CA": frFR }}>
          <HeyDovoTheme>{children}</HeyDovoTheme>
        </InternationalizationProvider>
      </body>
    </html>
  );
}
