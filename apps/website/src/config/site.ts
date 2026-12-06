import type { Language } from "@heydovo/ui";

import { PATHS } from "../lib/paths";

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

/**
 * Dovo's RCS agent (Google RCS Business Messaging, through Telnyx: services/messaging-gateway
 * CLAUDE.md, "Entry links"). PLACEHOLDER until the agent is registered (docs/BUILD_PLAN.md step 8).
 * `/start` builds the Android RCS deep link from it, with Dovo's number as the fallback the link
 * format carries, so a phone without RCS still reaches the same number by SMS.
 */
export const RCS_AGENT: { id: string; isPlaceholder: boolean } = {
  id: "heydovo_placeholder_agent@rbm.goog",
  isPlaceholder: true,
};

/**
 * Dovo's WhatsApp number: the same one number (CLAUDE.md, "Telnyx ... on one number"), once
 * WhatsApp Business is approved for it (step 8). PLACEHOLDER with the phone number above.
 */
export const WHATSAPP_NUMBER: { e164: string; isPlaceholder: boolean } = {
  e164: DOVO_PHONE.e164,
  isPlaceholder: true,
};

/**
 * Email addresses the pages print. support@ is an Email Routing forward the owner set up (D-062). security@ is decided (D-067) but its forward is added by the owner in the
 * dashboard: until it is confirmed, the launch claim `security-contact` (src/config/launch.ts)
 * keeps it out of production.
 */
export const SUPPORT_EMAIL = "support@heydovo.com";
export const SECURITY_EMAIL = "security@heydovo.com";

/**
 * `/.well-known/security.txt` (RFC 9116). `Expires` is a fixed date less than a year ahead, renewed
 * by hand: test/seo-files.test.tsx fails within 30 days of it, so it never lapses unnoticed.
 */
export const SECURITY_TXT_EXPIRES = "2027-11-30T00:00:00.000Z";

/**
 * Cloudflare Web Analytics (cookieless; apps/website/CLAUDE.md "Analytics"). OFF until a site token
 * is set here: the beacon's site token is public (it is printed in every page), so it lives in
 * config, not in a secret. With `null` no beacon script is rendered.
 */
export const WEB_ANALYTICS_TOKEN: string | null = null;

/** The names of the values above that are still placeholders. */
export function placeholdersInUse(): string[] {
  const values: [string, boolean][] = [
    ["phone number", DOVO_PHONE.isPlaceholder],
    ["RCS agent", RCS_AGENT.isPlaceholder],
    ["WhatsApp number", WHATSAPP_NUMBER.isPlaceholder],
    ["legal name", LEGAL_NAME.isPlaceholder],
    ["mailing address", MAILING_ADDRESS.isPlaceholder],
    ["vendor sign-up path", VENDOR_PORTAL.signUp.isPlaceholder],
  ];
  return values.filter(([, isPlaceholder]) => isPlaceholder).map(([name]) => name);
}

/** The landing page's placements that open `/start` (each tag matches `/start`'s `src` rule). */
export type StartPlacement = "nav" | "hero" | "ask-groceries" | "ask-trades" | "close";

/**
 * Where "Text Dovo" and the cards' "Ask Dovo" go: the device-aware entry page `/start` in the
 * page's language, tagged by placement. `lang` is required, so no caller can send French visitors
 * to the English page.
 */
export function startHref(src: StartPlacement, lang: Language): string {
  return `${PATHS[lang].start}?src=${src}`;
}
