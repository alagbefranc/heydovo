import { HeyDovoTheme, themeRootAttributes } from "@heydovo/ui";
import { headers } from "next/headers";
import type { ReactNode } from "react";

import { funnelDisplay, funnelSans } from "../app/fonts";

/**
 * The <html> shell shared by the English and French root layouts. Reading the request headers makes
 * every page render on request, so each response gets its own CSP nonce (D-066), which Next.js adds
 * to its scripts.
 */
export async function RootDocument({
  lang,
  children,
}: {
  lang: "en-CA" | "fr-CA";
  children: ReactNode;
}): Promise<ReactNode> {
  // The nonce itself is applied by Next.js; awaiting headers() opts the page into per-request rendering.
  await headers();
  return (
    <html
      lang={lang}
      className={`${funnelDisplay.variable} ${funnelSans.variable}`}
      {...themeRootAttributes}
    >
      <body>
        <HeyDovoTheme>{children}</HeyDovoTheme>
      </body>
    </html>
  );
}
