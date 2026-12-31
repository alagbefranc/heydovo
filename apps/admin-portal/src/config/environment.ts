/**
 * The environment this build was made for: `local`, `staging` or `production` (the website's
 * build stamp, apps/website/CLAUDE.md "Build stamp"). next.config.ts inlines ENVIRONMENT as
 * `process.env.HEYDOVO_BUILD_ENVIRONMENT`; scripts/build-stamp.mjs copies it into the Worker, which
 * refuses to serve when the runtime ENVIRONMENT var differs (src/worker/build-stamp.ts).
 */

export const BUILD_ENVIRONMENTS = ["local", "staging", "production"] as const;
export type BuildEnvironment = (typeof BUILD_ENVIRONMENTS)[number];

export function isBuildEnvironment(value: unknown): value is BuildEnvironment {
  return (BUILD_ENVIRONMENTS as readonly unknown[]).includes(value);
}
