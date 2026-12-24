import type { Locale, TemplateKey } from "@heydovo/contracts";
import { hasQuestionOrNegation, normalize, templateFor } from "@heydovo/sdk";
import { fromTemplate } from "./messages";
import type { RedactionKind } from "./types";

/**
 * The checks that need no model (docs/design/telnyx-assistant.md §1; this folder's CLAUDE.md, "Flow
 * per inbound message"), in code, before the kill switch and before any model call.
 */

export type Hazard = "gas" | "fire" | "electrical" | "carbon_monoxide";

/** Whole words or phrases after normalising (accents and case removed). [CONFIRM French] */
const HAZARDS: readonly [Hazard, RegExp][] = [
  [
    "carbon_monoxide",
    /\b(carbon monoxide|co alarm|co detector|monoxyde de carbone|detecteur de co)\b/,
  ],
  [
    "gas",
    /\b(gas leak|smell gas|smells like gas|smell of gas|gas smell|fuite de gaz|odeur de gaz|sent le gaz)\b/,
  ],
  [
    "fire",
    /\b(on fire|fire in|house fire|kitchen fire|flames|smoke everywhere|en feu|incendie|feu dans)\b/,
  ],
  [
    "electrical",
    /\b(sparking|sparks|sparked|electrical fire|burning smell from (the )?(outlet|panel|plug)|water (in|on|near) (the )?(outlet|panel|breaker|electrical)|etincelles|ca fait des etincelles|eau (dans|sur|pres) (de )?(la |le )?(prise|panneau))\b/,
  ],
];

const hazardIn = (normal: string): Hazard | undefined =>
  HAZARDS.find(([, pattern]) => pattern.test(normal))?.[0];

/**
 * The sentences of our own safety text that name a hazard ("If you smell gas, leave now."). A robot
 * that quotes what it got would set the text off again, for ever: they are taken out first.
 */
const OWN_SENTENCES = (["en", "fr"] as const).flatMap((locale) =>
  HAZARDS.flatMap(([hazard]) =>
    fromTemplate("emergency.safety_first", locale, { hazard })
      .text.split(/(?<=[.!?])\s+/)
      .map(normalize)
      .filter((sentence) => hazardIn(sentence) !== undefined),
  ),
);

export function emergencyHazard(text: string): Hazard | undefined {
  return hazardIn(OWN_SENTENCES.reduce((t, own) => t.replaceAll(own, " / "), normalize(text)));
}

/**
 * Any word of danger, for a message nobody will read (past the limit on answers, src/limits.ts):
 * wide on purpose, since its false alarm costs one text where the reply would have been silence.
 * Never used on a message the model reads: "a fire pit" and "my car burns oil" are ordinary ones.
 */
const DANGER_WORDS: readonly [Hazard, RegExp][] = [
  [
    "carbon_monoxide",
    /\b(monoxide|monoxyde|co (alarms?|detectors?)|(detecteur|avertisseur|alarme)s? (de )?co)\b/,
  ],
  ["gas", /\b(gas|gaz|propane)\b/],
  ["electrical", /\b(sparks?|sparking|sparked|etincelles?|electrocut(ed|ion|e|es))\b/],
  [
    "fire",
    /\b(fires?|flames?|flammes?|smoke|smoking|smoky|burn(s|t|ed|ing)?|feux?|incendies?|fumee|fume|brule(r|nt)?)\b/,
  ],
];

/** Every sentence of our own safety texts, longest first: most hold one of the words above. */
const OWN_TEXT = (["en", "fr"] as const)
  .flatMap((locale) =>
    HAZARDS.flatMap(([hazard]) =>
      fromTemplate("emergency.safety_first", locale, { hazard }).text.split(/(?<=[.!?])\s+/),
    ),
  )
  .map(normalize)
  .sort((a, b) => b.length - a.length);

export function mentionedHazard(text: string): Hazard | undefined {
  const rest = OWN_TEXT.reduce((t, own) => t.replaceAll(own, " / "), normalize(text));
  return DANGER_WORDS.find(([, pattern]) => pattern.test(rest))?.[0];
}

export interface TemplateReply {
  key: TemplateKey;
  vars: Record<string, unknown>;
}

/**
 * The `secret.*` reply for what the gateway hid (docs/ALGORITHMS.md §15), from the kinds only.
 * Phase 1 has no auth-security binding, so no change-PIN link can be made: the templates offer to
 * send one ("ask me for a link"), as D-051's `changePinLater` does.
 */
export function redactionReply(redactions: readonly RedactionKind[]): TemplateReply | undefined {
  const key = templateFor(redactions, { choosingPin: false });
  switch (key) {
    case undefined:
      return undefined;
    case "secret.exposed_warning":
      return { key, vars: { kind: redactions.includes("pin") ? "pin" : "card" } };
    case "secret.otp_in_chat":
      return { key, vars: {} };
    case "secret.reminder":
    case "secret.number_hidden":
      return { key, vars: { changePinLater: true } };
  }
}

const FRENCH =
  /\b(bonjour|salut|allo|merci|oui|non|svp|stp|je|j|vous|tu|est ce|commande|commander|livraison|plombier|electricien|besoin|aujourd hui|demain|s il|ca|epicerie|d accord)\b/;
const ENGLISH =
  /\b(hi|hello|hey|thanks|yes|no|please|i|you|order|need|delivery|plumber|today|tomorrow|ok)\b/;

/** The language of a message, when it says clearly; otherwise the one already in use. */
export function detectLocale(text: string, current: Locale): Locale {
  const normal = normalize(text).replace(/'/g, " ");
  const fr = FRENCH.test(normal) || /[éèêàçù]/i.test(text);
  const en = ENGLISH.test(normal);
  if (fr && !en) return "fr";
  if (en && !fr) return "en";
  return current;
}

/**
 * Asks for Dovo back during a handoff (D-150): the whole message, normalised (case, accents,
 * punctuation, spaces, quotes), is one of these, with at most a trailing "please". A small explicit
 * list: "Dovo is useless", "don't talk to Dovo" or a greeting ("Hi Dovo", meant for the person
 * waited for) are not in it, and a "no" sign ("Dovo 👎") refuses. Matched in code, like HELP / AIDE.
 */
const DOVO_BACK: Readonly<Record<string, Locale | "either">> = {
  dovo: "either",
  "talk to dovo": "en",
  "talk to dovo again": "en",
  "can i talk to dovo": "en",
  "back to dovo": "en",
  "go back to dovo": "en",
  "i want to talk to dovo": "en",
  "i want dovo back": "en",
  "bring back dovo": "en",
  "parler a dovo": "fr",
  "reparler a dovo": "fr",
  "retour a dovo": "fr",
  "revenir a dovo": "fr",
  "retourner a dovo": "fr",
  "je veux parler a dovo": "fr",
};
const POLITE = / (please|pls|svp|stp|s'il vous plait|s'il te plait)$/;
/** The sdk's "no" signs; a question mark alone ("Dovo?") still asks for Dovo. */
const QUESTION_MARKS = /[?？؟¿⸮]/gu;

/** The language of a message asking for Dovo back ("either" for a bare "Dovo"), else undefined. */
export function asksForDovo(text: string): Locale | "either" | undefined {
  if (hasQuestionOrNegation(text.replace(QUESTION_MARKS, ""))) return undefined;
  const asked = normalize(text)
    .replace(/^'+|'+$/g, "")
    .trim()
    .replace(POLITE, "");
  return Object.hasOwn(DOVO_BACK, asked) ? DOVO_BACK[asked] : undefined;
}
