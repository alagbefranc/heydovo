/**
 * The version of the Terms and Privacy Policy the setup page records (D-079, `recordConsent`).
 * `pending` is the website's own word for "no approved text yet" (apps/website
 * src/content/legal/types.ts): consent is never recorded against an invented version. A
 * production build is refused while it is pending (next.config.ts, docs/overnight D12). Set it
 * to the approved version from the legal pages when they arrive [CONFIRM].
 */
export const LEGAL_VERSION = "pending";

/** Why this build may not be made, or undefined when it may (the launch gate). */
export function legalVersionProblem(
  environment: string | undefined,
  version: string,
): string | undefined {
  if (environment !== "production") return undefined;
  const v = version.trim().toLowerCase();
  if (v === "" || v === "pending" || v === "draft") {
    return `LEGAL_VERSION is "${version}": set the approved Terms and Privacy version before a production build`;
  }
  if (version.length > 20)
    return "LEGAL_VERSION is longer than 20 characters (recordConsent.version)";
  return undefined;
}
