/**
 * The Stripe publishable key for the pay page's Payment Element (D-152; docs/ENV.md: a public
 * value, inlined at build time, one per build). A staging or production build needs one; a live
 * key (`pk_live_`) goes only into a production build, and a production build takes only a live
 * one. A local build may go without (the pay page then cannot embed the card form).
 */
const PUBLISHABLE_KEY = /^pk_(test|live)_[A-Za-z0-9]+$/;

export function publishableKeyProblem(
  environment: string | undefined,
  key: string | undefined,
): string | undefined {
  const value = (key ?? "").trim();
  if (value === "") {
    if (environment !== "staging" && environment !== "production") return undefined;
    return `Set NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY to build the secure pages for ${environment}`;
  }
  const mode = PUBLISHABLE_KEY.exec(value)?.[1];
  if (mode === undefined) {
    return "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY must be a Stripe publishable key (pk_test_ or pk_live_)";
  }
  if (mode === "live" && environment !== "production") {
    return "A live Stripe key (pk_live_) goes only into a production build";
  }
  if (mode === "test" && environment === "production") {
    return "A production build needs the live Stripe key (pk_live_), not a test key";
  }
  return undefined;
}
