import type { Language } from "@heydovo/ui";
import type { Metadata } from "next";

import { SITE_ORIGIN } from "../config/site";
import { type LegalDocument, isPublishable } from "../content/legal";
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
  lang: Language,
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

/**
 * The 1200 x 630 card image for Open Graph and Twitter (research.md §8.2): the "on the counter"
 * photograph and the landing page's headline, pre-rendered by scripts/make-og-images.py.
 */
export const OG_IMAGES: Readonly<
  Record<Language, { url: string; width: 1200; height: 630; alt: string }>
> = {
  en: {
    url: "/images/og-en.jpg",
    width: 1200,
    height: 630,
    alt: "Hey Dovo: Order from your African grocer by text. Book a plumber the same way.",
  },
  fr: {
    url: "/images/og-fr.jpg",
    width: 1200,
    height: 630,
    alt: "Hey Dovo\u00A0: Commandez à votre épicerie africaine par texto. Réservez un plombier de la même façon.",
  },
};

const OG_LOCALES: Readonly<Record<Language, "en_CA" | "fr_CA">> = { en: "en_CA", fr: "fr_CA" };

export interface PageMetadataInput {
  lang: Language;
  title: string;
  description: string;
  /** The page in each language. */
  twins: { en: string; fr: string };
  /**
   * False keeps the page out of search engines (`<meta name="robots" content="noindex, nofollow">`):
   * draft legal pages and pages waiting for their French text (D-066).
   */
  indexable?: boolean;
}

/**
 * Title, description, canonical, hreflang, Open Graph and Twitter card for any page (research.md
 * §8.1, §8.2). Outside production every response also carries `X-Robots-Tag: noindex, nofollow`
 * (src/worker/secure-worker.ts).
 */
export function pageMetadata({
  lang,
  title,
  description,
  twins,
  indexable = true,
}: PageMetadataInput): Metadata {
  const other: Language = lang === "en" ? "fr" : "en";
  const image = OG_IMAGES[lang];
  return {
    metadataBase: new URL(SITE_ORIGIN),
    title,
    description,
    alternates: alternates(twins, lang),
    openGraph: {
      type: "website",
      siteName: "Hey Dovo",
      title,
      description,
      url: absoluteUrl(twins[lang]),
      locale: OG_LOCALES[lang],
      alternateLocale: [OG_LOCALES[other]],
      images: [{ ...image, url: absoluteUrl(image.url), type: "image/jpeg" }],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [{ url: absoluteUrl(image.url), alt: image.alt }],
    },
    ...(indexable ? {} : { robots: { index: false, follow: false } }),
    formatDetection: { telephone: false, email: false, address: false },
  };
}

/** The landing page's metadata (research.md §8.2). */
export function landingMetadata(copy: LandingCopy): Metadata {
  return pageMetadata({
    lang: copy.lang,
    title: copy.meta.title,
    description: copy.meta.description,
    twins: HOME_HREFS,
  });
}

/**
 * A legal page's metadata (research.md §8.2). A page without approved text in its language is kept
 * out of search engines (D-066).
 */
export function legalMetadata(doc: LegalDocument, lang: Language): Metadata {
  return pageMetadata({
    lang,
    title: doc.meta[lang].title,
    description: doc.meta[lang].description,
    twins: doc.paths,
    indexable: isPublishable(doc, lang),
  });
}
