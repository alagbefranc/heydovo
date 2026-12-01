import { securityTxt } from "../../../lib/security-txt";

/** Rendered on request, like every page (no build-time copy to go stale). */
export const dynamic = "force-dynamic";

/** RFC 9116 security.txt (src/lib/security-txt.ts). */
export function GET(): Response {
  return new Response(securityTxt(), {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
