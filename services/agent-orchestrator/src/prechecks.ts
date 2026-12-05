import type { Locale, TemplateKey } from "@heydovo/contracts";
import { normalize, templateFor } from "@heydovo/sdk";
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

export function emergencyHazard(text: string): Hazard | undefined {
  const normal = normalize(text);
  return HAZARDS.find(([, pattern]) => pattern.test(normal))?.[0];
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
