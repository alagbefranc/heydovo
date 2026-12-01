import { legalBlockers } from "../content/legal";
import { BUILD_ENVIRONMENTS } from "./environment";
import { placeholdersInUse } from "./site";

export { BUILD_ENVIRONMENTS } from "./environment";

/**
 * The honesty gate. Every product claim the pages make (the landing page and the security note),
 * with the build step (docs/BUILD_PLAN.md) that makes it true. Staging may show a claim before it is true; production
 * may not: `assertLaunchReady("production")` throws while any claim is not `ready` or any
 * placeholder (src/config/site.ts) is left, and next.config.ts calls it, so
 * `ENVIRONMENT=production next build` fails. Turn `ready` on only when the step is done and the
 * claim works end to end on staging; remove the claim's words from the copy instead if it will not
 * be true at launch (docs/design/website/README.md: only what is true on the day is published).
 *
 * `evidence` is a phrase the page uses for the claim, in each language: a test checks every claim
 * is still on the page, so the list follows the copy.
 */
export interface LaunchClaim {
  id: string;
  claim: string;
  /** The docs/BUILD_PLAN.md steps that make it true. */
  steps: readonly number[];
  ready: boolean;
  evidence: { en: RegExp; fr: RegExp };
}

export const CLAIMS: readonly LaunchClaim[] = [
  {
    id: "order-by-text",
    claim: "Order from local grocers by text (SMS and RCS), with the full price before any charge",
    steps: [8, 9, 11, 13, 16],
    ready: false,
    evidence: { en: /store by text/, fr: /épicerie de quartier par texto/ },
  },
  {
    id: "phone-calls",
    claim: "Call the number and talk to Dovo",
    steps: [21],
    ready: false,
    evidence: { en: /Text or call/, fr: /Textez ou appelez/ },
  },
  {
    id: "voice-notes",
    claim: "Send a voice note",
    steps: [21],
    ready: false,
    evidence: { en: /voice note/, fr: /message vocal/ },
  },
  {
    id: "whatsapp",
    claim: "Use Dovo on WhatsApp",
    steps: [8],
    ready: false,
    evidence: { en: /WhatsApp/, fr: /WhatsApp/ },
  },
  {
    id: "photo-lists",
    claim: "Send a photo of your list",
    steps: [16],
    ready: false,
    evidence: { en: /photo of your list/, fr: /photo de votre liste/ },
  },
  {
    id: "trades-booking",
    claim: "Book plumbers, electricians, handypeople and cleaners registered with Hey Dovo",
    steps: [9, 11, 13],
    ready: false,
    evidence: { en: /Book a plumber/, fr: /Réservez un plombier/ },
  },
  {
    id: "wallet-pin",
    claim: "Prepaid wallet; every charge approved with a PIN on a secure heydovo.com page",
    steps: [6, 12, 14],
    ready: false,
    evidence: { en: /prepaid wallet/, fr: /portefeuille prépayé/ },
  },
  {
    id: "payment-link",
    claim: "Pay once by card through a one-time link (Stripe)",
    steps: [12],
    ready: false,
    evidence: { en: /one-time link/, fr: /lien à usage unique/ },
  },
  {
    id: "delivery-or-pickup",
    claim: "A courier delivers, or you pick up with no delivery fee",
    steps: [10, 13],
    ready: false,
    evidence: { en: /a courier brings it/, fr: /un livreur vous l’apporte/ },
  },
  {
    id: "postal-code-check",
    claim: "Text your postal code to learn whether Dovo serves you",
    steps: [7, 16],
    ready: false,
    evidence: { en: /postal code/, fr: /code postal/ },
  },
  {
    id: "updates-by-text",
    claim: "Order updates come by text until it is done",
    steps: [17],
    ready: false,
    evidence: { en: /Updates come by text/, fr: /arrivent par texto/ },
  },
  {
    id: "person-joins",
    claim: "A person from the Hey Dovo team can join the same conversation",
    steps: [19],
    ready: false,
    evidence: { en: /A person from/, fr: /Une personne de/ },
  },
  {
    id: "english-and-french",
    claim: "Dovo speaks English and French",
    steps: [16],
    ready: false,
    evidence: { en: /speaks English and French/, fr: /parle français et anglais/ },
  },
  {
    id: "stop-messages",
    claim: "Text STOP at any time to stop messages",
    steps: [8],
    ready: false,
    evidence: { en: /Text STOP/, fr: /Textez STOP/ },
  },
  {
    id: "security-contact",
    claim:
      "security@heydovo.com reaches a person who reads every report (security.txt and the /security note); the owner adds its Email Routing forward (D-067)",
    steps: [23],
    ready: false,
    evidence: { en: /security@heydovo\.com/, fr: /security@heydovo\.com/ },
  },
  {
    id: "vendor-orders-by-text",
    claim: "Vendors accept orders by replying in their own words, or in the dashboard",
    steps: [8, 13, 17, 18],
    ready: false,
    evidence: { en: /replying in your own words/, fr: /en répondant avec vos mots/ },
  },
];

/**
 * What still stands between this build and production: placeholders, claims not yet true, and
 * legal pages that are drafts or have no French text (D-066: production shows only approved text).
 */
export function launchBlockers(): string[] {
  return [
    ...placeholdersInUse().map((name) => `placeholder: ${name}`),
    ...CLAIMS.filter((c) => !c.ready).map(
      (c) => `claim not yet true: ${c.id} (step ${c.steps.join(", ")})`,
    ),
    ...legalBlockers(),
  ];
}

/**
 * Throws unless `environment` is one of BUILD_ENVIRONMENTS (src/config/environment.ts), so a build
 * with ENVIRONMENT missing or misspelled ("prod") never passes the gate by accident; and throws in
 * production while anything in `launchBlockers()` remains. Every new product claim the copy makes
 * gets a row in CLAIMS above.
 */
export function assertLaunchReady(environment: string | undefined): void {
  if (!(BUILD_ENVIRONMENTS as readonly (string | undefined)[]).includes(environment)) {
    throw new Error(
      `ENVIRONMENT must be one of ${BUILD_ENVIRONMENTS.join(", ")} for a website build (got ${environment === undefined ? "nothing" : JSON.stringify(environment)}).`,
    );
  }
  if (environment !== "production") return;
  const blockers = launchBlockers();
  if (blockers.length > 0) {
    throw new Error(
      `The website is not ready for production (src/config/launch.ts):\n- ${blockers.join("\n- ")}`,
    );
  }
}
