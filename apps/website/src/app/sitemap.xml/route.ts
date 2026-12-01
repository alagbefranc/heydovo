import { sitemapXml } from "../../lib/crawl";

/** Rendered on request, like every page (no build-time copy to go stale). */
export const dynamic = "force-dynamic";

/** `sitemap.xml` with hreflang alternates (src/lib/crawl.ts). */
export function GET(): Response {
  return new Response(sitemapXml(), {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
