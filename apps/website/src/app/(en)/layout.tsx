import "../globals.css";

import type { Viewport } from "next";
import type { ReactNode } from "react";

import { RootDocument } from "../../components/RootDocument";

/**
 * Every page renders on request, so every response carries its own CSP nonce (D-066). RootDocument
 * also reads the request headers; this makes the choice explicit, and test/dynamic.test.ts checks it.
 */
export const dynamic = "force-dynamic";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#FFFFFF",
  colorScheme: "light",
};

/** Root layout for the English pages (<html lang="en-CA">). French pages have their own under (fr). */
export default function EnglishLayout({ children }: { children: ReactNode }): ReactNode {
  return <RootDocument lang="en-CA">{children}</RootDocument>;
}
