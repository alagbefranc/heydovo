import { describe, expect, it } from "vitest";

import { listCards, removeCard, setDefaultCard, startCardSetup } from "../src/vault";
import { CARD, harness, key, meta, NOW, placeHold, USER, withCard } from "./helpers";
import type { Harness } from "./helpers";

/**
 * The Vault (D-089, D-091): one Stripe Customer per customer, cards added through a SetupIntent
 * (saved only by the verified webhook, test/webhook.test.ts), listed as brand, last 4 and expiry,
 * a default, and removal at Stripe first. Built on no entrypoint until the Vault page's contract.
 */
const CARD_2 = "0193a000-0000-7000-8000-000000000302";

/** A second saved card, not the default. */
function withSecondCard(t: Harness) {
  withCard(t, USER, CARD_2);
  const second = t.db.state.cards.find((c) => c.id === CARD_2);
  if (second !== undefined) second.isDefault = false;
}

describe("the Vault: saved cards kept by Stripe (D-089)", () => {
  it("one Stripe Customer per customer; each setup a SetupIntent whose secret goes only to the page", async () => {
    const t = harness();
    const first = await startCardSetup(t.deps, { userId: USER, idempotencyKey: key() });
    const second = await startCardSetup(t.deps, { userId: USER, idempotencyKey: key() });
    expect(first.clientSecret).toMatch(/_secret_/);
    expect(second.clientSecret).not.toBe(first.clientSecret);
    expect(t.stripe.calls.filter((c) => c === "createCustomer")).toHaveLength(1);
    expect(t.db.state.customers.size).toBe(1);
    // A Stripe failure records nothing and is ours, never the customer's card.
    t.stripe.failNext("createSetupIntent", "unavailable");
    await expect(
      startCardSetup(t.deps, { userId: USER, idempotencyKey: key() }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("lists only brand, last 4, expiry and the default: never Stripe's ids", async () => {
    const t = harness();
    withCard(t);
    const cards = await listCards(t.deps, { userId: USER });
    expect(cards).toEqual([
      { cardId: CARD, brand: "visa", last4: "4242", expMonth: 8, expYear: 2028, isDefault: true },
    ]);
    expect(JSON.stringify(cards)).not.toMatch(/pm_|cus_/);
  });

  it("the default moves only to the customer's own card", async () => {
    const t = harness();
    withCard(t);
    withSecondCard(t);
    await setDefaultCard(t.deps, { userId: USER, cardId: CARD_2 });
    expect((await listCards(t.deps, { userId: USER })).map((c) => [c.cardId, c.isDefault])).toEqual(
      [
        [CARD, false],
        [CARD_2, true],
      ],
    );
    await expect(
      setDefaultCard(t.deps, { userId: "0193a000-0000-7000-8000-000000000199", cardId: CARD }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("removing: detached at Stripe first, then here; the next card becomes the default; refused while a hold rests", async () => {
    const t = harness();
    withCard(t);
    withSecondCard(t);
    const { holdId } = await placeHold(t);
    await expect(removeCard(t.deps, { userId: USER, cardId: CARD })).rejects.toMatchObject({
      code: "OPEN_HOLDS",
    });
    expect(t.stripe.detached).toEqual([]);
    await t.h.release({ holdId, idempotencyKey: key() }, meta());

    t.stripe.failNext("detachPaymentMethod", "unavailable");
    await expect(removeCard(t.deps, { userId: USER, cardId: CARD })).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    expect(t.db.state.cards).toHaveLength(2);

    await removeCard(t.deps, { userId: USER, cardId: CARD });
    expect(t.stripe.detached).toHaveLength(1);
    expect(await listCards(t.deps, { userId: USER })).toEqual([
      expect.objectContaining({ cardId: CARD_2, isDefault: true }),
    ]);
    await expect(removeCard(t.deps, { userId: USER, cardId: CARD })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(t.now()).toBe(NOW);
  });
});
