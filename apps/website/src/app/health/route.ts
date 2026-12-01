/**
 * Rendered on request: the answer must come from the running Worker (its build stamp checked,
 * Next.js serving), never from a copy made at build time.
 */
export const dynamic = "force-dynamic";

/**
 * `/health` (infra/CLAUDE.md, "Monitoring and backups"): ops-monitor and the staging deploy check
 * want a 200 whose JSON says `"status": "ok"`. Not a page: the middleware skips it, and worker.ts
 * gives it the non-HTML CSP, the static headers and, outside production, noindex. It names
 * nothing about the environment or the build.
 */
export function GET(): Response {
  return new Response(JSON.stringify({ status: "ok", service: "website" }), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
