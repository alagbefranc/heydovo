import type { Locale } from "@heydovo/contracts";

/** The page's language, kept for the way back from Stripe (D-255): "en" or "fr", nothing personal. */
export const LANG_COOKIE = "__Host-vp-lang";

/**
 * The language of the page before the link is resolved (the link then names its own): French when
 * the browser prefers French over English, else English. Never stored.
 */
export function localeFromAcceptLanguage(header: string | null): Locale {
  if (header === null) return "en";
  let best: { lang: Locale; q: number } = { lang: "en", q: -1 };
  for (const part of header.split(",")) {
    const [tag = "", ...params] = part.trim().toLowerCase().split(";");
    const lang = tag.startsWith("fr") ? "fr" : tag.startsWith("en") ? "en" : null;
    if (lang === null) continue;
    const qParam = params.find((p) => p.trim().startsWith("q="));
    const q = qParam === undefined ? 1 : Number(qParam.trim().slice(2));
    if (Number.isFinite(q) && q > best.q) best = { lang, q };
  }
  return best.lang;
}
