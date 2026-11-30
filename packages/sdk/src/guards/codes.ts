import { ActionCode, PickupCode } from "@heydovo/contracts";

/**
 * Finding codes in what people type (D-048). Only a token that is a well-formed code (the contract
 * regex: at least one letter and one digit, never digits then letters) is a candidate, so "YES",
 * "THE", "5PM" or "2KG" are never codes and never count as a wrong try. A candidate is only a
 * candidate: auth-security checks it (`verifyActionCode`, `freeze`), never a model.
 *
 * Callers look for a code only where one is expected (a live action, a step-up hour, an alert):
 * a few ordinary tokens are well-formed codes ("GR8", "4X4"), and every wrong one counts.
 */

/** The message's tokens in upper case. */
export function codeTokens(text: string): string[] {
  return (
    text
      .normalize("NFKC")
      .toUpperCase()
      // Split on what is not a letter or digit of any script, so a word like "нет" stays a token
      // (and breaks a spaced code) instead of disappearing as a separator.
      .split(/[^\p{L}\p{N}]+/u)
      .filter((part) => part !== "")
  );
}

/**
 * "4 F 9" or "4-F-9": a run of exactly three single characters (no longer, no shorter) joined.
 * "D 4 8 2 1" (five) or "2 x 4 x 6" are left alone. Used only where a code is expected.
 */
export function spacedCode(tokens: readonly string[]): string | undefined {
  const runs: string[][] = [];
  let run: string[] = [];
  for (const token of tokens) {
    if (token.length === 1 && /^[A-Z0-9]$/.test(token)) run.push(token);
    else {
      if (run.length > 0) runs.push(run);
      run = [];
    }
  }
  if (run.length > 0) runs.push(run);
  const threes = runs.filter((candidate) => candidate.length === 3).map((r) => r.join(""));
  return threes.length === 1 && ActionCode.safeParse(threes[0]).success ? threes[0] : undefined;
}

export type CodePick =
  | { kind: "none" }
  | { kind: "one"; code: string }
  /** More than one different candidate: re-prompt, never try each (each wrong one would count). */
  | { kind: "many" };

const pick = (candidates: readonly string[]): CodePick => {
  const unique = [...new Set(candidates)];
  if (unique.length === 0) return { kind: "none" };
  if (unique.length === 1 && unique[0] !== undefined) return { kind: "one", code: unique[0] };
  return { kind: "many" };
};

/** Reply, alert and step-up code candidates (3 characters), including one typed with spaces. */
export function findActionCode(text: string): CodePick {
  const tokens = codeTokens(text);
  const direct = tokens.filter((token) => ActionCode.safeParse(token).success);
  const spaced = spacedCode(tokens);
  return pick(spaced === undefined ? direct : [...direct, spaced]);
}

/** Pickup code candidates (6 characters), including one typed in two halves ("K7P 2QX"). */
export function findPickupCode(text: string): CodePick {
  const tokens = codeTokens(text);
  const direct = tokens.filter((token) => PickupCode.safeParse(token).success);
  const halves: string[] = [];
  for (let index = 0; index + 1 < tokens.length; index++) {
    const joined = `${tokens[index] ?? ""}${tokens[index + 1] ?? ""}`;
    if (tokens[index]?.length === 3 && tokens[index + 1]?.length === 3) {
      if (PickupCode.safeParse(joined).success) halves.push(joined);
    }
  }
  return pick([...direct, ...halves]);
}

/**
 * Something that looks like an attempt at a code but is not a well-formed one ("4O9", "41F"): it
 * is never sent for verification; Dovo re-prompts in plain words (D-048).
 */
export const hasMistypedCode = (text: string): boolean =>
  codeTokens(text).some(
    (token) =>
      token.length === 3 &&
      /\d/.test(token) &&
      /[A-Z]/.test(token) &&
      !ActionCode.safeParse(token).success &&
      !/^[2-9]+[A-Z]+$/.test(token),
  );
