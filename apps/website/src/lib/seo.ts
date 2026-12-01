import type { Metadata } from "next";

import { SITE_ORIGIN } from "../config/site";
import type { LandingCopy } from "../content/types";
import { HOME_HREFS } from "./paths";

/** An absolute URL on the canonical origin, without a query string (research.md §8.1). */
export function absoluteUrl(path: string): string {
  if (!path.startsWith("/") || path.includes("?") || path.includes("#")) {
    throw new Error(`Expected a bare site path, got ${path}`);
  }
  return new URL(path, SITE_ORIGIN).toString();
}

/**
 * Canonical and hreflang for a page and its twin: each page lists itself and its twin, and
 * x-default points to English (research.md §8.1).
 */
export function alternates(
  twins: { en: string; fr: string },
  lang: "en" | "fr",
): NonNullable<Metadata["alternates"]> {
  return {
    canonical: absoluteUrl(twins[lang]),
    languages: {
      "en-CA": absoluteUrl(twins.en),
      "fr-CA": absoluteUrl(twins.fr),
      "x-default": absoluteUrl(twins.en),
    },
  };
}

/** Title, description, canonical, hreflang and Open Graph for the landing page (research.md §8.2). */
export function landingMetadata(copy: LandingCopy): Metadata {
  const url = absoluteUrl(HOME_HREFS[copy.lang]);
  return {
    metadataBase: new URL(SITE_ORIGIN),
    title: copy.meta.title,
    description: copy.meta.description,
    alternates: alternates(HOME_HREFS, copy.lang),
    openGraph: {
      type: "website",
      siteName: "Hey Dovo",
      title: copy.meta.title,
      description: copy.meta.description,
      url,
      locale: copy.meta.ogLocale,
      alternateLocale: [copy.meta.ogAlternateLocale],
    },
    twitter: {
      card: "summary",
      title: copy.meta.title,
      description: copy.meta.description,
    },
    formatDetection: { telephone: false, email: false, address: false },
  };
}
