import { findActionCode } from "./codes";
import type { CodePick } from "./codes";
import { matchesWholly } from "./consent";
import { isPlainText, normalize } from "./text";

/**
 * Replies that act without a PIN after them, so a model never decides them, and a question or a
 * "no" sign never counts as one (D-035, D-046, D-047).
 */

// --- "That wasn't me" -------------------------------------------------------------------------

/** Wordings of "that wasn't me" (normalised). The code is what counts; the wording says intent. */
export const NOT_ME_WORDINGS: readonly string[] = [
  "not me",
  "no not me",
  "wasnt me",
  "wasn't me",
  "it wasnt me",
  "it wasn't me",
  "that wasnt me",
  "that wasn't me",
  "it was not me",
  "that was not me",
  "no it wasn't me",
  // French [CONFIRM with a native speaker, FRENCH_COPY]
  "pas moi",
  "non pas moi",
  "c'etait pas moi",
  "ce n'etait pas moi",
  "ce netait pas moi",
  "non ce n'etait pas moi",
];

/** What to do with a typed answer to a "Was this you?" alert by SMS. */
export type NotMeAction =
  /** Call `auth.freeze({ phoneE164, code })`; auth-security checks the code. */
  | { kind: "freeze"; code: string }
  /** Unclear (a code with no wording, wording with no code, several codes, a question): ask. */
  | { kind: "ask" }
  /** Not an answer to the alert. */
  | { kind: "none" };

export function notMeAction(text: string): NotMeAction {
  const normal = normalize(text);
  const mentions = NOT_ME_WORDINGS.some(
    (phrase) =>
      normal === phrase ||
      normal.startsWith(`${phrase} `) ||
      normal.endsWith(` ${phrase}`) ||
      normal.includes(` ${phrase} `),
  );
  const code: CodePick = findActionCode(text);
  // A freeze needs the whole message to be the wording and the code, in plain text: "not me 4F9
  // just kidding" or "not me 4F9 ❓" is asked about, never acted on.
  if (code.kind === "one" && isPlainText(text)) {
    const rest = normalize(withoutCode(text, code.code));
    if (NOT_ME_WORDINGS.includes(rest)) return { kind: "freeze", code: code.code };
  }
  if (mentions || code.kind !== "none") return { kind: "ask" };
  return { kind: "none" };
}

// --- Cancellation --------------------------------------------------------------------------------

/**
 * Words that confirm a cancellation. Deliberately not the order-approval words: "place the order",
 * "book it" or "commande" never confirm a cancellation. [CONFIRM French, FRENCH_COPY]
 */
export const CANCEL_CONFIRM_WORDS: readonly string[] = [
  "yes",
  "y",
  "yep",
  "yeah",
  "ok",
  "okay",
  "sure",
  "confirm",
  "confirmed",
  "i confirm",
  "cancel",
  "cancel it",
  "yes cancel",
  "yes cancel it",
  "yes please",
  "oui",
  "ouais",
  "d'accord",
  "confirmer",
  "je confirme",
  "annuler",
  "annule",
  "annulez",
  "oui annuler",
  "oui annulez",
];

export type CancelDecision =
  | { kind: "approved"; code?: string }
  /** By SMS, a cancellation that costs money also needs the code from our message. */
  | { kind: "code_needed" }
  | { kind: "ask" };

/** The message without its code tokens, for the wording check. */
function withoutCode(text: string, code: string): string {
  // Token spans from a fixed pattern (no regular expression built from input): letters or digits of
  // any script, so a word like "нет" is a token and is never swallowed into a spaced code.
  const spans = Array.from(text.normalize("NFKC").matchAll(/[\p{L}\p{N}]+/gu), (match) => ({
    token: match[0].toUpperCase(),
    start: match.index,
    end: match.index + match[0].length,
  }));
  const normalized = text.normalize("NFKC");
  const cut = (start: number, end: number): string =>
    `${normalized.slice(0, start)} ${normalized.slice(end)}`;
  const whole = spans.find((span) => span.token === code);
  if (whole !== undefined) return cut(whole.start, whole.end);
  for (let index = 0; index + 2 < spans.length; index++) {
    const run = spans.slice(index, index + 3);
    const first = run[0];
    const last = run[2];
    if (
      first !== undefined &&
      last !== undefined &&
      run.every((span) => span.token.length === 1) &&
      run.map((span) => span.token).join("") === code
    ) {
      return cut(first.start, last.end);
    }
  }
  return normalized;
}

/**
 * After the refund amount was shown (docs/ALGORITHMS.md §14): the confirm button for that message
 * or a confirming word; no classifier, because no PIN follows a cancellation. By SMS, when the
 * refund is less than what was paid, the reply must also carry the code (a reply that is only the
 * code confirms too); auth-security checks it (`verifyActionCode`, action `customer_cancel`).
 * Amounts that are not whole cents are treated as costing money: nothing fails open.
 */
export function cancelDecision(input: {
  text?: string;
  confirmButton?: boolean;
  /** Anything but "whatsapp" or "rcs" is treated as SMS (it needs the code). */
  channel: string;
  refundCents: number;
  paidCents: number;
}): CancelDecision {
  // Impossible amounts (not whole cents, negative, a refund above what was paid) are a caller's
  // bug: never act on them. An unknown channel is treated as SMS, which needs the code.
  const validAmounts =
    Number.isInteger(input.refundCents) &&
    Number.isInteger(input.paidCents) &&
    input.refundCents >= 0 &&
    input.refundCents <= input.paidCents;
  if (!validAmounts) return { kind: "ask" };
  const costsMoney = input.refundCents < input.paidCents;
  const verifiedSender = input.channel === "whatsapp" || input.channel === "rcs";
  const needsCode = costsMoney && !verifiedSender;
  const text = input.text ?? "";
  if (text !== "" && !isPlainText(text)) return { kind: "ask" };
  if (input.confirmButton === true && !needsCode) return { kind: "approved" };

  const code = findActionCode(text);
  if (code.kind === "many") return { kind: "ask" };
  const rest = code.kind === "one" ? withoutCode(text, code.code).trim() : text.trim();
  const confirms =
    input.confirmButton === true ||
    matchesWholly(rest, CANCEL_CONFIRM_WORDS) ||
    (code.kind === "one" && needsCode && rest.replace(/[\s.,!]+/g, "") === "");
  if (!confirms) return { kind: "ask" };
  if (!needsCode) return { kind: "approved" };
  if (code.kind === "one") return { kind: "approved", code: code.code };
  return { kind: "code_needed" };
}

// --- Courier over the cap ------------------------------------------------------------------------

export type OverCapChoice = "pay" | "pickup" | "cancel" | "unclear";

const OVER_CAP_WORDS: Readonly<Record<Exclude<OverCapChoice, "unclear">, readonly string[]>> = {
  pay: ["pay", "pay it", "pay the extra", "ill pay", "i'll pay", "payer", "je paie", "je paye"],
  pickup: [
    "pickup",
    "pick up",
    "pick it up",
    "i'll pick it up",
    "ill pick it up",
    "ramassage",
    "je passe le chercher",
    "je vais le chercher",
  ],
  cancel: ["cancel", "cancel it", "cancel the order", "annuler", "annule", "annulez"],
};

/**
 * The customer's choice when the courier costs more than the cap (D-022, D-037): a button id
 * (`overcap:pay|pickup|cancel`) or an obvious word, matched in code. Anything else, or a question,
 * is "unclear" and Dovo asks again with the three choices. Paying still needs its summary and PIN.
 */
export function overCapChoice(input: { buttonId?: string; text?: string }): OverCapChoice {
  const button = /^overcap:(pay|pickup|cancel)$/.exec(input.buttonId ?? "");
  if (button?.[1] !== undefined) return button[1] as OverCapChoice;
  const text = input.text ?? "";
  if (!isPlainText(text)) return "unclear";
  for (const [choice, phrases] of Object.entries(OVER_CAP_WORDS)) {
    if (matchesWholly(text, phrases)) return choice as OverCapChoice;
  }
  return "unclear";
}

// --- "Is that for store order D4821?" ------------------------------------------------------------

const YES_WORDS = ["yes", "y", "yep", "yeah", "oui", "ouais"];

/**
 * The answer to `vendor.which_do_you_mean` (D-047): a yes or its button, as the very next message
 * from that number, within 10 minutes, with no customer summary sent since the question, means the
 * store order; the original message is then applied to it. Anything else stays a customer message.
 */
export function whichDoYouMeanAnswer(input: {
  text?: string;
  buttonIsStore?: boolean;
  isNextMessage: boolean;
  questionSentAt: number;
  now: number;
  customerSummarySinceQuestion: boolean;
}): "store" | "customer" {
  if (!input.isNextMessage || input.customerSummarySinceQuestion) return "customer";
  if (
    !Number.isFinite(input.now) ||
    !Number.isFinite(input.questionSentAt) ||
    input.now - input.questionSentAt > 10 * 60 * 1_000 ||
    input.now < input.questionSentAt
  ) {
    return "customer";
  }
  if (input.buttonIsStore === true) return "store";
  const text = input.text ?? "";
  if (!isPlainText(text)) return "customer";
  return matchesWholly(text, YES_WORDS) ? "store" : "customer";
}
