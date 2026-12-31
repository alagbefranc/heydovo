import { type BuildEnvironment, isBuildEnvironment } from "../config/environment";

/**
 * The build stamp check (apps/website/CLAUDE.md "Build stamp", reused here): a build is made for one
 * environment (next.config.ts validates and inlines ENVIRONMENT; scripts/build-stamp.mjs copies it
 * into `.open-next/build-stamp.mjs`), and the Worker serves only where its runtime ENVIRONMENT var
 * names the same one. A staging build deployed to production (with drafts, placeholders and
 * `noindex`) or a production build on staging fails closed instead of serving.
 */
export type StampCheck =
  { ok: true; environment: BuildEnvironment } | { ok: false; built: string; runtime: string };

function describe(value: unknown): string {
  if (value === undefined) return "(missing)";
  if (isBuildEnvironment(value)) return value;
  return "(not a build environment)";
}

export function checkBuildStamp(stamp: unknown, runtime: unknown): StampCheck {
  if (isBuildEnvironment(stamp) && stamp === runtime) return { ok: true, environment: stamp };
  return { ok: false, built: describe(stamp), runtime: describe(runtime) };
}

/** The plain 500 a mismatched Worker answers with. It names no environment; the log does. */
export function stampMismatchResponse(): Response {
  return new Response(
    "This site is unavailable: this deployment does not match its environment.\n",
    {
      status: 500,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    },
  );
}
