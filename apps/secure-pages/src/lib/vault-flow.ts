/**
 * The Vault's change rules (D-156 items 3, 5, 6 and 9), kept out of React so CI runs them
 * (test/vault-flow.test.ts); src/components/flows-vault.tsx follows them.
 */

/** A change made from the Vault's list, each behind its own PIN and one-time pass. */
export type VaultChange = "set_default" | "remove_card";

/**
 * After a lost answer, whether the page asks for the PIN again (true) or offers "Try again" with
 * the same call (false). A PIN is never sent again by itself (every try counts, item 9), and
 * `getVault` and `startCardSetup` use their pass once, so a repeat would be refused. A change is
 * sent again under the same idempotency key, and the wallet answers a repeat from its store.
 */
export const ASKS_PIN_WHEN_LOST = {
  verifyVaultPin: true,
  getVault: true,
  startCardSetup: true,
  setDefaultCard: false,
  removeCard: false,
} as const;

/**
 * One idempotency key per change and card, kept across "Try again" and PIN re-entries (so a
 * change made whose answer was lost is answered from the wallet's store, never made twice), and
 * dropped once the change is answered (the same change later is a new one). Every key is forgotten
 * once the person leaves the change (`clear`, on any return to the list): a key kept past then could
 * meet a stored answer of an earlier change and claim a change that was not made now.
 */
export function changeKeys(newKey: () => string): {
  get: (change: VaultChange, cardId: string) => string;
  drop: (change: VaultChange, cardId: string) => void;
  clear: () => void;
} {
  const keys = new Map<string, string>();
  const name = (change: VaultChange, cardId: string) => `${change}:${cardId}`;
  return {
    get(change, cardId) {
      let key = keys.get(name(change, cardId));
      if (key === undefined) {
        key = newKey();
        keys.set(name(change, cardId), key);
      }
      return key;
    },
    clear() {
      keys.clear();
    },
    drop(change, cardId) {
      keys.delete(name(change, cardId));
    },
  };
}

export type ChangeRefusal =
  | { kind: "pin_again"; dropKey: false }
  | { kind: "card_gone"; dropKey: true }
  | { kind: "open_holds"; dropKey: true }
  | { kind: "read_only"; reason: "frozen" | "hold" };

/**
 * What a refused change does. A spent or voided pass (APPROVAL_INVALID) asks for the PIN again
 * and keeps the key, since nothing changed. A card no longer saved (NOT_FOUND) leaves the list and
 * its key goes. A card an order still pays with (OPEN_HOLDS) stays and the person is back on the
 * list, so its key goes too: a later try is a new change (the wallet stores no refusal, so either
 * key would do). A freeze or the 24 hours after a PIN reset, said at the PIN, make the
 * Vault view-only (D-089 readings). Anything else is the page's usual handling (null).
 */
export function changeRefusal(code: string): ChangeRefusal | null {
  switch (code) {
    case "APPROVAL_INVALID":
      return { kind: "pin_again", dropKey: false };
    case "NOT_FOUND":
      return { kind: "card_gone", dropKey: true };
    case "OPEN_HOLDS":
      return { kind: "open_holds", dropKey: true };
    case "ACCOUNT_FROZEN":
      return { kind: "read_only", reason: "frozen" };
    case "PIN_RESET_HOLD":
      return { kind: "read_only", reason: "hold" };
    default:
      return null;
  }
}

/** The codes the PIN step of a change hands to `changeRefusal`. */
export const CHANGE_PIN_HANDLED: readonly string[] = ["ACCOUNT_FROZEN", "PIN_RESET_HOLD"];

/** The codes each change hands to `changeRefusal` (only a removal can meet an open hold). */
export const CHANGE_HANDLED: Readonly<Record<VaultChange, readonly string[]>> = {
  set_default: ["APPROVAL_INVALID", "NOT_FOUND"],
  remove_card: ["APPROVAL_INVALID", "NOT_FOUND", "OPEN_HOLDS"],
};
