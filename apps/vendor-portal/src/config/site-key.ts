/**
 * The Turnstile site key (docs/ENV.md: a public value, inlined at build time). Without one no call
 * can be made, so a staging or production build is refused, as LEGAL_VERSION's (next.config.ts).
 */
export function siteKeyProblem(
  environment: string | undefined,
  siteKey: string | undefined,
): string | undefined {
  if (environment !== "staging" && environment !== "production") return undefined;
  if ((siteKey ?? "").trim() === "") {
    return `Set NEXT_PUBLIC_TURNSTILE_SITE_KEY to build the vendor portal for ${environment}`;
  }
  return undefined;
}
