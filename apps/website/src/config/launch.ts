import { legalBlockers } from "../content/legal";
import { CHANNELS, type ChannelDefinition, type Mark } from "./channels";
import { BUILD_ENVIRONMENTS, type BuildEnvironment } from "./environment";
import { placeholdersInUse } from "./site";

export { BUILD_ENVIRONMENTS } from "./environment";

/**
 * The honesty gate. Every product claim the pages make (the landing page, `/start`, `/stop` and the security note),
 * with the build step (docs/BUILD_PLAN.md) that makes it true. Staging may show a claim before it is true; production
 * may not: `assertLaunchReady("production")` throws while any claim is not `ready` (except the two
 * kinds below) or any placeholder (src/config/site.ts) is left, and next.config.ts calls it, so
 * `ENVIRONMENT=production next build` fails. Turn `ready` on only when the step is done and the
 * claim works end to end on staging; remove the claim's words from the copy instead if it will not
 * be true at launch (docs/design/website/README.md: only what is true on the day is published).
 *
 * `evidence` is a phrase the page uses for the claim, in each language (for a permission to show a
 * file, such as a mark or the mascot, the file the page shows): a test checks every claim is still
 * on the page, so the list follows the copy.
 *
 * Two kinds of claim do not always block (D-071):
 * - `whileNotReady: "withhold"`: production builds, and leaves out what the claim backs (a channel
 *   in the hero row and on `/start`, src/config/channels.ts). Only for a claim whose words appear
 *   nowhere else on the pages; a test renders the production pages and checks they are gone.
 * - `mark`: the owner's confirmation that Meta allows a mark of theirs on a website. It blocks
 *   only while production would show that mark (`marksShownInProduction`).
 */
export interface LaunchClaim {
  id: string;
  claim: string;
  /** The docs/BUILD_PLAN.md steps that make it true. */
  steps: readonly number[];
  ready: boolean;
  evidence: { en: RegExp; fr: RegExp };
  /** What a production build does while the claim is not ready: fail (the default) or leave it out. */
  whileNotReady?: "block" | "withhold";
  /** For the permission to show a third-party mark: which one. */
  mark?: Mark;
  /** Where the test finds `evidence`: the page's words (the default) or, for a file, its markup. */
  evidenceIn?: "markup";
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
    id: "whatsapp-mark-permission",
    claim:
      "The owner has confirmed Meta's permission to show WhatsApp's official glyph on the website (Meta's permission page is unclear on websites; D-071)",
    steps: [8],
    ready: false,
    evidence: { en: /\/images\/whatsapp-glyph-56\.png/, fr: /\/images\/whatsapp-glyph-56\.png/ },
    mark: "whatsapp",
  },
  {
    id: "meta-muse",
    claim: "Use Dovo from Muse, Meta's assistant, through Hey Dovo's connector",
    steps: [22],
    ready: false,
    evidence: { en: /\bMuse\b/, fr: /\bMuse\b/ },
    // Named only in the channel row, so production leaves it out until it is built (D-071).
    whileNotReady: "withhold",
  },
  {
    id: "muse-mark-permission",
    claim:
      "The owner has confirmed Meta's permission to show Muse's official mark on the website (D-071)",
    steps: [22],
    ready: false,
    evidence: { en: /\/images\/muse-mark\.svg/, fr: /\/images\/muse-mark\.svg/ },
    mark: "muse",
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
    id: "saved-card-pin",
    claim:
      "A saved card kept by Stripe (the Vault, D-089); every charge approved with a PIN on a secure heydovo.com page, as a hold charged when the order is fulfilled",
    steps: [6, 12, 14],
    ready: false,
    evidence: { en: /saved card/, fr: /carte enregistrée/ },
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
    id: "stop-is-everything",
    claim:
      "After STOP nothing is sent to that number on any channel, order news included (messaging-gateway refuses only low-priority messages itself, and everything on iMessage; the phone companies block the rest on SMS alone; D-253)",
    steps: [8],
    ready: false,
    evidence: { en: /sends nothing more to your number/, fr: /n’envoie plus rien à votre numéro/ },
  },
  {
    id: "stop-cancels-waiting",
    claim:
      "STOP cancels an order waiting for an answer (D-060, D-111; no service reads `messaging.opted_out` yet; D-253)",
    steps: [13, 16],
    ready: false,
    evidence: {
      en: /waiting for your answer is cancelled/,
      fr: /attend votre réponse est annulée/,
    },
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
    id: "rcs-rich-card",
    claim:
      "Dovo's order summary arrives as an RCS rich card as the example phone shows it (photo, lines, bold total, two of the summary's buttons: Place order and Change), so before this is ready the phone must match what steps 8 and 16 really send (an RCS card's description is plain text) or be redrawn; on iPhone only where the carrier supports business RCS, otherwise as SMS (docs/OPEN_ITEMS.md, D-155)",
    steps: [8, 16],
    ready: false,
    evidence: { en: /Text Message • RCS/, fr: /Message texte • RCS/ },
  },
  {
    id: "mascot-image-rights",
    claim:
      "The owner has confirmed the commercial-use terms of the endpoint that made the mascot images (docs/design/website/mascot/README.md, D-155)",
    steps: [23],
    ready: false,
    evidence: { en: /\/images\/dovo-wave-\d+\.webp/, fr: /\/images\/dovo-wave-\d+\.webp/ },
    evidenceIn: "markup",
  },
  {
    id: "vendor-orders-by-text",
    claim: "Vendors accept orders by replying in their own words, or in the dashboard",
    steps: [8, 13, 17, 18],
    ready: false,
    evidence: { en: /replying in your own words/, fr: /en répondant avec vos mots/ },
  },
];

/** Inputs of the gate, replaceable in tests. */
export interface GateInput {
  claims?: readonly LaunchClaim[];
  channels?: readonly ChannelDefinition[];
}

function claimOf(claims: readonly LaunchClaim[], id: string): LaunchClaim {
  const claim = claims.find((c) => c.id === id);
  if (claim === undefined) throw new Error(`No launch claim "${id}" (src/config/launch.ts)`);
  return claim;
}

function blocksWhileNotReady(claim: LaunchClaim): boolean {
  return (claim.whileNotReady ?? "block") === "block";
}

/**
 * The channels a build renders (the hero row and `/start`): every one outside production; in
 * production only those whose claim is ready (D-071: no greyed "soon" item, nothing that does not
 * work yet).
 */
export function channelsFor(
  environment: BuildEnvironment,
  { claims = CLAIMS, channels = CHANNELS }: GateInput = {},
): readonly ChannelDefinition[] {
  if (environment !== "production") return channels;
  return channels.filter((channel) => claimOf(claims, channel.claim).ready);
}

/**
 * The third-party marks a production build would show: those of channels whose claim is ready, or
 * blocks while it is not (a production build exists only once it is ready).
 */
export function marksShownInProduction({
  claims = CLAIMS,
  channels = CHANNELS,
}: GateInput = {}): ReadonlySet<Mark> {
  const marks = new Set<Mark>();
  for (const channel of channels) {
    const claim = claimOf(claims, channel.claim);
    if (channel.icon.kind === "mark" && (claim.ready || blocksWhileNotReady(claim))) {
      marks.add(channel.icon.mark);
    }
  }
  return marks;
}

/**
 * What still stands between this build and production: placeholders, claims not yet true (except
 * one production leaves out, and a mark's permission while production would not show the mark),
 * and legal pages that are drafts or have no French text (D-066: production shows only approved
 * text).
 */
export function launchBlockers({ claims = CLAIMS, channels = CHANNELS }: GateInput = {}): string[] {
  const marks = marksShownInProduction({ claims, channels });
  const blocks = (c: LaunchClaim): boolean =>
    c.mark !== undefined ? marks.has(c.mark) : blocksWhileNotReady(c);
  return [
    ...placeholdersInUse().map((name) => `placeholder: ${name}`),
    ...claims
      .filter((c) => !c.ready && blocks(c))
      .map((c) => `claim not yet true: ${c.id} (step ${c.steps.join(", ")})`),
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
