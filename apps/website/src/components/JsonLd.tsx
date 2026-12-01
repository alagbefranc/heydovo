import type { Language } from "@heydovo/ui";
import type { ReactNode } from "react";

import { LEGAL_NAME, SITE_ORIGIN, SUPPORT_EMAIL } from "../config/site";
import { absoluteUrl } from "../lib/seo";
import { HOME_HREFS } from "../lib/paths";

/**
 * Structured data for the home page (research.md §8.4): Organization and WebSite only. No FAQPage,
 * LocalBusiness, HowTo, Product or rating markup. Built from config at render time, and a value that
 * is still a placeholder (src/config/site.ts) is left out rather than stated as a fact: no legal
 * name, address or phone number until they are real; no logo until a light-background logo file
 * exists (D-065 "Open"); no `sameAs` until there are real profiles.
 */
export function structuredData(lang: Language): Record<string, unknown> {
  const home = absoluteUrl(HOME_HREFS[lang]);
  const organization: Record<string, unknown> = {
    "@type": "Organization",
    "@id": `${SITE_ORIGIN}/#organization`,
    name: "Hey Dovo",
    url: absoluteUrl("/"),
    areaServed: { "@type": "Country", name: "Canada" },
    contactPoint: {
      "@type": "ContactPoint",
      contactType: "customer service",
      email: SUPPORT_EMAIL,
      availableLanguage: ["en", "fr"],
    },
  };
  if (!LEGAL_NAME.isPlaceholder) organization["legalName"] = LEGAL_NAME.value;
  return {
    "@context": "https://schema.org",
    "@graph": [
      organization,
      {
        "@type": "WebSite",
        "@id": `${SITE_ORIGIN}/#website`,
        name: "Hey Dovo",
        url: home,
        inLanguage: lang === "fr" ? "fr-CA" : "en-CA",
        publisher: { "@id": `${SITE_ORIGIN}/#organization` },
      },
    ],
  };
}

/**
 * JSON for a `<script type="application/ld+json">` element, safe by construction: the data comes
 * from config (no request or user input), and `<`, `>`, `&`, U+2028 and U+2029 are written as
 * JSON escapes, so the text can never close the script element or start markup. React writes a
 * script element's text child without HTML escaping, so no dangerouslySetInnerHTML is needed.
 */
export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

/**
 * The home page's JSON-LD block. It is data, not script, so the CSP would not run it anyway; it
 * still carries this request's nonce, like every script element the server sends (the e2e tests
 * check each one).
 */
export function JsonLd({ lang, nonce }: { lang: Language; nonce: string | null }): ReactNode {
  return (
    <script type="application/ld+json" nonce={nonce ?? undefined}>
      {serializeJsonLd(structuredData(lang))}
    </script>
  );
}
