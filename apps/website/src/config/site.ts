/**
 * Site configuration: every value the pages print that is not copy. A value still waiting for the
 * owner is marked `isPlaceholder` and shows a visible marker on the page wherever it appears
 * (src/components/Placeholder.tsx); the launch gate (src/config/launch.ts) refuses a production
 * build while any is left.
 */

export interface ConfigValue {
  value: string;
  isPlaceholder: boolean;
}

/** Canonical origin: production `www`, also on staging (`www-staging`, D-066), which is kept out of search. */
export const SITE_ORIGIN = "https://www.heydovo.com";

/**
 * Dovo's phone number. PLACEHOLDER: the owner-approved mockup's stand-in in the 555-01xx range,
 * which North American numbering reserves for fiction. Replace with the real Dovo number before
 * launch; every page reads it from here.
 */
export const DOVO_PHONE: { display: string; e164: string; isPlaceholder: boolean } = {
  display: "(555) 010-4471",
  e164: "+15550104471",
  isPlaceholder: true,
};

/** PLACEHOLDERS until the lawyer and the owner confirm them (D-064 item 4, [OWNER] facts). */
export const LEGAL_NAME: ConfigValue = { value: "[LEGAL NAME]", isPlaceholder: true };
export const MAILING_ADDRESS: ConfigValue = { value: "[MAILING ADDRESS]", isPlaceholder: true };

/**
 * The vendor portal (apps/vendor-portal, D-054 hostnames). The sign-up path is a placeholder until
 * the portal is built (docs/BUILD_PLAN.md step 18) [CONFIRM].
 */
export const VENDOR_PORTAL: { signUp: ConfigValue; signIn: string } = {
  signUp: { value: "https://vendors.heydovo.com/signup", isPlaceholder: true },
  signIn: "https://vendors.heydovo.com/",
};

/** The names of the values above that are still placeholders. */
export function placeholdersInUse(): string[] {
  const values: [string, boolean][] = [
    ["phone number", DOVO_PHONE.isPlaceholder],
    ["legal name", LEGAL_NAME.isPlaceholder],
    ["mailing address", MAILING_ADDRESS.isPlaceholder],
    ["vendor sign-up path", VENDOR_PORTAL.signUp.isPlaceholder],
  ];
  return values.filter(([, isPlaceholder]) => isPlaceholder).map(([name]) => name);
}

/** Where "Text Dovo" goes: the device-aware entry page (built in part 2), tagged by placement. */
export function startHref(src: "nav" | "hero" | "close"): string {
  return `/start?src=${src}`;
}
