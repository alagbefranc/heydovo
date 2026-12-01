import type { Language } from "@heydovo/ui";

/** Every internal route the landing page links to, per language (research.md §8.1: same slugs under /fr). */
export interface LocalePaths {
  home: string;
  terms: string;
  privacy: string;
  refunds: string;
  vendorTerms: string;
  security: string;
}

export const PATHS: Readonly<Record<Language, LocalePaths>> = {
  en: {
    home: "/",
    terms: "/terms",
    privacy: "/privacy",
    refunds: "/refunds",
    vendorTerms: "/vendor-terms",
    security: "/.well-known/security.txt",
  },
  fr: {
    home: "/fr",
    terms: "/fr/terms",
    privacy: "/fr/privacy",
    refunds: "/fr/refunds",
    vendorTerms: "/fr/vendor-terms",
    security: "/.well-known/security.txt",
  },
};

/** The home page in each language, for LanguageToggle and hreflang. */
export const HOME_HREFS: Readonly<Record<Language, string>> = {
  en: PATHS.en.home,
  fr: PATHS.fr.home,
};
