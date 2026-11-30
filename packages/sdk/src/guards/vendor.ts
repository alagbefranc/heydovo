import { ActionCode, OrderRef, PickupCode } from "@heydovo/contracts";

import { spacedCode } from "./codes";
import { isPlainText, normalize } from "./text";

/**
 * Vendor short forms (docs/ALGORITHMS.md §14, §17): `YES D4821`, `READY D4821 4F9`, `Ready: 4 F 9.`,
 * `PICKED K7P2QX`, `NO D4821 out of stock`, `PAUSE`, in English and French. They still work, but
 * Dovo never asks for them; any other message goes to the vendor-mode agent. The grammar is the
 * whole message: one command word, at most one order ref, at most one code, and for a decline a
 * reason after the command word and the ref. Anything else, or any question, is not a short form.
 * The action itself always goes through the vendor tools and their checks.
 */

export type VendorAction = "accept" | "decline" | "ready" | "picked" | "pause" | "resume" | "help";

/** Command words, after normalising (accents and case removed). [CONFIRM French, FRENCH_COPY] */
export const VENDOR_WORDS: Readonly<Record<string, VendorAction>> = {
  yes: "accept",
  oui: "accept",
  no: "decline",
  non: "decline",
  ready: "ready",
  pret: "ready",
  prete: "ready",
  picked: "picked",
  remis: "picked",
  remise: "picked",
  pause: "pause",
  resume: "resume",
  reprendre: "resume",
  help: "help",
  aide: "help",
};

export interface ShortForm {
  action: VendorAction;
  ref?: string;
  /** A well-formed reply or step-up code, for auth-security to check. */
  code?: string;
  /** The customer's pickup code, for a hand-over. */
  pickupCode?: string;
  /** A decline's reason, as typed. */
  reason?: string;
  /** A token that looks like a code but is not a well-formed one: re-prompt, never verify. */
  mistypedCode: boolean;
}

const isCommand = (word: string): boolean => Object.hasOwn(VENDOR_WORDS, word);
/** An attempt at a code, not a time or a weight ("5PM", "17H", "2KG" are ordinary words). */
const looksLikeCode = (token: string): boolean =>
  token.length === 3 && /\d/.test(token) && /[A-Z]/.test(token) && !/^\d+[A-Z]+$/.test(token);

/** "Ready: 4 F 9." -> one code token. Only for ready and pause, the actions §17 codes. */
function joinSpacedCode(parts: readonly string[]): string[] {
  const spaced = spacedCode(parts.filter((part) => !isCommand(part)).map((p) => p.toUpperCase()));
  if (spaced === undefined) return [...parts];
  const start = parts.findIndex(
    (part, index) =>
      part.length === 1 &&
      `${part}${parts[index + 1] ?? ""}${parts[index + 2] ?? ""}`.toUpperCase() === spaced,
  );
  if (start < 0) return [...parts];
  return [...parts.slice(0, start), spaced.toLowerCase(), ...parts.slice(start + 3)];
}

/** "PICKED K7P 2QX" -> one pickup code token, only when exactly one adjacent pair makes one. */
function joinPickupHalves(parts: readonly string[]): string[] {
  const pairs: number[] = [];
  for (let index = 0; index + 1 < parts.length; index++) {
    const first = parts[index] ?? "";
    const second = parts[index + 1] ?? "";
    if (first.length === 3 && second.length === 3) {
      if (PickupCode.safeParse(`${first}${second}`.toUpperCase()).success) pairs.push(index);
    }
  }
  const index = pairs[0];
  if (pairs.length !== 1 || index === undefined) return [...parts];
  const joined = `${parts[index] ?? ""}${parts[index + 1] ?? ""}`;
  return [...parts.slice(0, index), joined, ...parts.slice(index + 2)];
}

export function parseShortForm(text: string): ShortForm | undefined {
  if (!isPlainText(text)) return undefined;
  const raw = normalize(text)
    .split(" ")
    .filter((part) => part !== "");
  if (raw.length === 0 || raw.length > 12) return undefined;
  const firstCommand = raw.find(isCommand);
  if (firstCommand === undefined) return undefined;
  const action = VENDOR_WORDS[firstCommand];
  if (action === undefined) return undefined;

  let parts = raw;
  if (action === "ready" || action === "pause") parts = joinSpacedCode(parts);
  if (action === "picked") parts = joinPickupHalves(parts);

  const result: ShortForm = { action, mistypedCode: false };
  let commandSeen = false;
  let reasonStart = -1;
  for (let at = 0; at < parts.length && reasonStart < 0; at++) {
    const part = parts[at] ?? "";
    const upper = part.toUpperCase();
    if (isCommand(part)) {
      if (!commandSeen) {
        commandSeen = true;
        continue;
      }
      // A second command word: only part of a decline's reason ("no D4821 no stock").
      if (action !== "decline" || result.ref === undefined) return undefined;
      reasonStart = at;
      continue;
    }
    if (OrderRef.safeParse(upper).success) {
      // Two different orders in one message: not a short form, the agent asks which.
      if (result.ref !== undefined && result.ref !== upper) return undefined;
      result.ref = upper;
      continue;
    }
    if (
      action === "picked" &&
      PickupCode.safeParse(upper).success &&
      result.pickupCode === undefined
    ) {
      result.pickupCode = upper;
      continue;
    }
    if (ActionCode.safeParse(upper).success) {
      // Two different codes: never try each (a wrong one counts); the agent re-prompts.
      if (result.code !== undefined && result.code !== upper) return undefined;
      result.code = upper;
      continue;
    }
    if (looksLikeCode(upper)) {
      result.mistypedCode = true;
      continue;
    }
    // An ordinary word: only a decline's reason, after the command word and the order ref. From
    // here on everything is the reason, as typed: no code or ref is read out of it.
    if (action !== "decline" || !commandSeen || result.ref === undefined) return undefined;
    reasonStart = at;
  }
  if (reasonStart >= 0) result.reason = parts.slice(reasonStart).join(" ");
  return result;
}

/**
 * A number that is both vendor staff and a customer (D-024): a short form from it acts on a store
 * order only when it names the order, by its ref or a live code (auth-security still checks the
 * code). A bare YES or OUI answers that person's own customer summary.
 */
export const actsOnStoreOrder = (form: ShortForm, dualRole: boolean): boolean =>
  !dualRole || form.ref !== undefined || form.code !== undefined || form.action === "help";
