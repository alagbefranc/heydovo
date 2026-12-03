import { buildEnvironment } from "../../config/environment";
import { robotsTxt } from "../../lib/crawl";

/** Rendered on request, like every page; its text depends only on the build environment. */
export const dynamic = "force-dynamic";

/** `robots.txt`: allow on production, disallow everything elsewhere (src/lib/crawl.ts). */
export function GET(): Response {
  return new Response(robotsTxt(buildEnvironment()), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
