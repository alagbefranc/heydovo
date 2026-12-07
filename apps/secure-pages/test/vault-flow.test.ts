import { describe, expect, it } from "vitest";

import {
  ASKS_PIN_WHEN_LOST,
  CHANGE_HANDLED,
  CHANGE_PIN_HANDLED,
  changeKeys,
  changeRefusal,
} from "../src/lib/vault-flow";

/**
 * The Vault's change rules (D-156 items 3, 5, 6 and 9), pure so CI runs them: which calls ask for
 * the PIN again after a lost answer, one idempotency key per change and card, and what each
 * refusal does to the list, the key and the page.
 */

describe("ASKS_PIN_WHEN_LOST (a lost answer, D-156 item 9 and the one-time passes)", () => {
  it("asks for the PIN again for every call that sends a PIN or spends a pass used once", () => {
    expect(ASKS_PIN_WHEN_LOST.verifyVaultPin).toBe(true);
    expect(ASKS_PIN_WHEN_LOST.getVault).toBe(true);
    expect(ASKS_PIN_WHEN_LOST.startCardSetup).toBe(true);
  });

  it("sends a change again under the same key (the wallet answers a repeat from its store)", () => {
    expect(ASKS_PIN_WHEN_LOST.setDefaultCard).toBe(false);
    expect(ASKS_PIN_WHEN_LOST.removeCard).toBe(false);
  });
});

describe("changeKeys (one idempotency key per change and card)", () => {
  let n = 0;
  const fresh = () => `key-${String(++n)}`;

  it("gives the same key for the same change and card, across tries and PIN re-entries", () => {
    const keys = changeKeys(fresh);
    const first = keys.get("remove_card", "card-a");
    expect(keys.get("remove_card", "card-a")).toBe(first);
  });

  it("never shares a key between two changes or two cards", () => {
    const keys = changeKeys(fresh);
    const remove = keys.get("remove_card", "card-a");
    const makeDefault = keys.get("set_default", "card-a");
    const otherCard = keys.get("remove_card", "card-b");
    expect(new Set([remove, makeDefault, otherCard]).size).toBe(3);
  });

  it("gives a new key once the change was answered (the same change later is a new one)", () => {
    const keys = changeKeys(fresh);
    const first = keys.get("set_default", "card-a");
    keys.drop("set_default", "card-a");
    expect(keys.get("set_default", "card-a")).not.toBe(first);
  });

  it("forgets every key once the person leaves the change: a later change is a new one, never a stored answer", () => {
    const keys = changeKeys(fresh);
    const makeDefault = keys.get("set_default", "card-a");
    const remove = keys.get("remove_card", "card-b");
    keys.clear();
    expect(keys.get("set_default", "card-a")).not.toBe(makeDefault);
    expect(keys.get("remove_card", "card-b")).not.toBe(remove);
  });
});

describe("changeRefusal (what a refused change does)", () => {
  it("a spent or voided pass asks for the PIN again and keeps the key (the change was not made)", () => {
    expect(changeRefusal("APPROVAL_INVALID")).toEqual({ kind: "pin_again", dropKey: false });
  });

  it("a card no longer saved leaves the list, and its key goes", () => {
    expect(changeRefusal("NOT_FOUND")).toEqual({ kind: "card_gone", dropKey: true });
  });

  it("a card an order is still paying with stays; the person is back on the list, so its key goes (the wallet stores no refusal)", () => {
    expect(changeRefusal("OPEN_HOLDS")).toEqual({ kind: "open_holds", dropKey: true });
  });

  it("a freeze or the 24 hours after a PIN reset make the Vault view-only (D-089 readings)", () => {
    expect(changeRefusal("ACCOUNT_FROZEN")).toEqual({ kind: "read_only", reason: "frozen" });
    expect(changeRefusal("PIN_RESET_HOLD")).toEqual({ kind: "read_only", reason: "hold" });
  });

  it("leaves every other code to the page's usual handling (full-page states, try again)", () => {
    for (const code of ["BLOCKED", "PIN_LOCKED", "LINK_EXPIRED", "NETWORK", "UNAVAILABLE"]) {
      expect(changeRefusal(code)).toBeNull();
    }
  });

  it("each step hands over exactly the codes it has a rule for", () => {
    expect(CHANGE_PIN_HANDLED).toEqual(["ACCOUNT_FROZEN", "PIN_RESET_HOLD"]);
    expect(CHANGE_HANDLED.set_default).toEqual(["APPROVAL_INVALID", "NOT_FOUND"]);
    expect(CHANGE_HANDLED.remove_card).toEqual(["APPROVAL_INVALID", "NOT_FOUND", "OPEN_HOLDS"]);
    for (const code of [...CHANGE_PIN_HANDLED, ...CHANGE_HANDLED.remove_card]) {
      expect(changeRefusal(code)).not.toBeNull();
    }
  });
});
