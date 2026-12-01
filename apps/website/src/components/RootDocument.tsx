import { HeyDovoTheme, themeRootAttributes } from "@heydovo/ui";
import { headers } from "next/headers";
import type { ReactNode } from "react";

import { funnelDisplay, funnelSans } from "../app/fonts";
import { WEB_ANALYTICS_TOKEN } from "../config/site";
import { nonceFromCsp } from "../lib/nonce";
import { AnalyticsBeacon } from "./AnalyticsBeacon";

/**
 * The <html> shell shared by the English and French root layouts. Reading the request headers makes
 * every page render on request, so each response gets its own CSP nonce (D-066), which Next.js adds
 * to its scripts and this shell to the analytics beacon (off unless configured).
 */
export async function RootDocument({
  lang,
  children,
}: {
  lang: "en-CA" | "fr-CA";
  children: ReactNode;
}): Promise<ReactNode> {
  // Awaiting headers() opts the page into per-request rendering; Next.js applies the nonce to its
  // own scripts, and the beacon takes it from the same request header.
  const nonce = nonceFromCsp((await headers()).get("content-security-policy"));
  return (
    <html
      lang={lang}
      className={`${funnelDisplay.variable} ${funnelSans.variable}`}
      {...themeRootAttributes}
    >
      <body>
        <HeyDovoTheme>{children}</HeyDovoTheme>
        <AnalyticsBeacon token={WEB_ANALYTICS_TOKEN} nonce={nonce} />
      </body>
    </html>
  );
}
