import type { VendorActor } from "@heydovo/contracts";
import type { z } from "zod";

import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { refuse } from "./refuse";
import { matchedWords, textKey } from "./restricted-words";
import type { CheckedText } from "./restricted-words";
import type { MistakenRow, Tx } from "./store";

/**
 * What holds a listing or a draft item back for its words, and the store's "this is a mistake"
 * (D-221 item 18). An answer is of one item and one text: another word, or changed text, is held
 * again; a new price asks nothing. Each answer is a row of its own, never changed (0054).
 */

type Actor = z.infer<typeof VendorActor>;

/** A listing or a draft item, and its text as it will be saved. */
export type Subject = CheckedText & { id: string };

/** The words still holding it back, and what the store said of this same text. */
export async function heldBy(
  deps: Pick<Deps, "restricted">,
  tx: Tx,
  subject: Subject,
  /** A draft item whose answers count for this listing too: the one it is made from. */
  from?: string,
): Promise<{ matched: string[]; held: string[]; said: MistakenRow[] }> {
  const matched = matchedWords(deps.restricted, subject);
  if (matched.length === 0) return { matched, held: [], said: [] };
  const text = await textKey(subject);
  const ids = from === undefined ? [subject.id] : [subject.id, from];
  const said = (await tx.mistaken(ids)).filter((m) => m.textKey === text);
  return { matched, held: matched.filter((w) => !said.some((m) => m.word === w)), said };
}

/** VALIDATION_FAILED for a word that did not match, so no page can send a list of them ahead. */
export async function sayMistaken(
  deps: Pick<Deps, "now">,
  tx: Tx,
  actor: Actor,
  subject: Subject,
  found: { matched: readonly string[]; held: readonly string[] },
  words: readonly string[] = [],
): Promise<string[]> {
  if (words.some((word) => !found.matched.includes(word))) throw refuse("VALIDATION_FAILED");
  for (const word of words) {
    if (!found.held.includes(word)) continue;
    await tx.insertMistaken({
      ...{ id: uuidv7(deps.now()), vendorId: actor.vendorId, listingId: subject.id, word },
      ...{ itemName: subject.name ?? "", textKey: await textKey(subject) },
      ...{ staffId: actor.id, saidAt: new Date(deps.now()) },
    });
  }
  return found.held.filter((word) => !words.includes(word));
}

/**
 * RESTRICTED_ITEM unless every word its text holds is a mistake, said now or before. What was said
 * of the draft item it is made from is kept for the listing too: the same words, person and time.
 */
export async function passWords(
  deps: Pick<Deps, "now" | "restricted">,
  tx: Tx,
  actor: Actor,
  product: Subject,
  { words, from }: { words?: readonly string[] | undefined; from?: string | undefined } = {},
): Promise<void> {
  const found = await heldBy(deps, tx, product, from);
  const left = await sayMistaken(deps, tx, actor, product, found, words);
  if (left.length > 0) throw refuse("RESTRICTED_ITEM");
  for (const row of found.said) {
    const isKept = found.said.some((m) => m.listingId === product.id && m.word === row.word);
    if (!isKept) {
      await tx.insertMistaken({ ...row, id: uuidv7(deps.now()), listingId: product.id });
    }
  }
}
