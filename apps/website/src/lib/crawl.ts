import type { Language } from "@heydovo/ui";

import { type BuildEnvironment, isIndexable } from "../config/environment";
import { LEGAL_DOCUMENTS, isPublishable } from "../content/legal";
import { type LocalePaths, twinsOf } from "./paths";
import { absoluteUrl } from "./seo";

/**
 * `robots.txt` (research.md §8.1). Production allows everything and names the sitemap. Every other
 * environment (staging, local) allows crawling too, without the sitemap: a crawler must be able to
 * fetch a page to read its `X-Robots-Tag: noindex, nofollow` (and the pages' `noindex` meta); a
 * `Disallow: /` would hide that, and a URL linked from elsewhere could then be listed anyway.
 */
export function robotsTxt(environment: BuildEnvironment): string {
  if (!isIndexable(environment)) {
    return [
      "# Not production: every response says X-Robots-Tag: noindex, nofollow.",
      "User-agent: *",
      "Allow: /",
      "",
    ].join("\n");
  }
  return ["User-agent: *", "Allow: /", "", `Sitemap: ${absoluteUrl("/sitemap.xml")}`, ""].join(
    "\n",
  );
}

/**
 * The pages a search engine may index, each with its twin: the landing page, `/start`, the
 * security note, `/stop`, and every legal page whose text is approved in that language. Pages still waiting
 * for approved text are left out (they are `noindex`, D-066).
 */
export function sitemapPages(): { path: string; twins: Readonly<Record<Language, string>> }[] {
  const keys: (keyof LocalePaths)[] = ["home", "start", "security", "stop"];
  const pages: { path: string; twins: Readonly<Record<Language, string>> }[] = [];
  for (const key of keys) {
    const twins = twinsOf(key);
    pages.push({ path: twins.en, twins }, { path: twins.fr, twins });
  }
  for (const doc of LEGAL_DOCUMENTS) {
    for (const lang of ["en", "fr"] as const) {
      if (isPublishable(doc, lang)) pages.push({ path: doc.paths[lang], twins: doc.paths });
    }
  }
  return pages;
}

/**
 * The sitemap's URLs come only from the site's own fixed page list, so they never need escaping:
 * this checks that each one is a plain https URL of lower-case letters, digits, dots, hyphens and
 * slashes, and throws otherwise, rather than escaping by hand.
 */
const SAFE_URL = /^https:\/\/[a-z0-9.-]+(?:\/[a-z0-9./-]*)?$/;

export function sitemapUrl(value: string): string {
  if (!SAFE_URL.test(value)) {
    throw new Error(
      `sitemap.xml: refusing a URL outside the safe pattern: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * `sitemap.xml` with hreflang alternates (research.md §8.1): each URL lists itself, its twin and
 * x-default (English), as `xhtml:link` elements.
 */
export function sitemapXml(): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
  ];
  for (const page of sitemapPages()) {
    const alternates: [string, string][] = [
      ["en-CA", page.twins.en],
      ["fr-CA", page.twins.fr],
      ["x-default", page.twins.en],
    ];
    lines.push("  <url>", `    <loc>${sitemapUrl(absoluteUrl(page.path))}</loc>`);
    for (const [hreflang, path] of alternates) {
      lines.push(
        `    <xhtml:link rel="alternate" hreflang="${hreflang}" href="${sitemapUrl(absoluteUrl(path))}"/>`,
      );
    }
    lines.push("  </url>");
  }
  lines.push("</urlset>", "");
  return lines.join("\n");
}
