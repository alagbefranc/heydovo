/**
 * The environment this build was made for: `local`, `staging` or `production`.
 *
 * next.config.ts validates ENVIRONMENT (src/config/launch.ts, fail closed) and inlines it into the
 * build as `process.env.HEYDOVO_BUILD_ENVIRONMENT`; scripts/build-stamp.mjs copies the same value
 * into the Worker's build stamp, and worker.ts refuses to serve when the runtime ENVIRONMENT var
 * differs (src/worker/build-stamp.ts). So inside a page this value is also the runtime's.
 *
 * Anything other than "production" (including no value, as under Vitest) counts as not production:
 * pages stay out of search engines and drafts are allowed, never the other way round.
 */

export const BUILD_ENVIRONMENTS = ["local", "staging", "production"] as const;
export type BuildEnvironment = (typeof BUILD_ENVIRONMENTS)[number];

export function isBuildEnvironment(value: unknown): value is BuildEnvironment {
  return (BUILD_ENVIRONMENTS as readonly unknown[]).includes(value);
}

/** The build's environment; `local` when none was inlined (tests, tooling). */
export function buildEnvironment(): BuildEnvironment {
  // Inlined at build time by next.config.ts (`env`): dot access, so the bundler replaces it with a
  // literal (src/types/env.d.ts declares it).
  const value = process.env.HEYDOVO_BUILD_ENVIRONMENT;
  return isBuildEnvironment(value) ? value : "local";
}

/** Only production is indexed by search engines (robots.txt, X-Robots-Tag, sitemap). */
export function isIndexable(environment: BuildEnvironment): boolean {
  return environment === "production";
}

/**
 * The origin a printed QR code or absolute link should open for this environment. Canonical URLs
 * stay on `www.heydovo.com` everywhere (research.md §8.1); this is only for links a person follows
 * from a staging page, which should stay on staging (D-066: www-staging.heydovo.com).
 */
export function visitorOrigin(environment: BuildEnvironment): string {
  return environment === "staging" ? "https://www-staging.heydovo.com" : "https://www.heydovo.com";
}
