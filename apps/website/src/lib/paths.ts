import type { Language } from "@heydovo/ui";

/** Every internal route the pages link to, per language (research.md §8.1: same slugs under /fr). */
export interface LocalePaths {
  home: string;
  start: string;
  terms: string;
  privacy: string;
  refunds: string;
  vendorTerms: string;
  /** The security disclosure note (security.txt's Policy). */
  security: string;
  /** Where the reply to STOP sends people (D-111 item 3). */
  stop: string;
}

export const PATHS: Readonly<Record<Language, LocalePaths>> = {
  en: {
    home: "/",
    start: "/start",
    terms: "/terms",
    privacy: "/privacy",
    refunds: "/refunds",
    vendorTerms: "/vendor-terms",
    security: "/security",
    stop: "/stop",
  },
  fr: {
    home: "/fr",
    start: "/fr/start",
    terms: "/fr/terms",
    privacy: "/fr/privacy",
    refunds: "/fr/refunds",
    vendorTerms: "/fr/vendor-terms",
    security: "/fr/security",
    stop: "/fr/stop",
  },
};

/** The home page in each language, for LanguageToggle and hreflang. */
export const HOME_HREFS: Readonly<Record<Language, string>> = {
  en: PATHS.en.home,
  fr: PATHS.fr.home,
};

/** A page and its twin, for LanguageToggle, hreflang and the sitemap. */
export function twinsOf(key: keyof LocalePaths): Readonly<Record<Language, string>> {
  return { en: PATHS.en[key], fr: PATHS.fr[key] };
}
