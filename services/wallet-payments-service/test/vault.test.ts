import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { CARD, harness, key, meta, NOW, OTHER_USER, placeHold, USER, withCard } from "./helpers";
import type { Harness } from "./helpers";

/**
 * The Vault (D-089, D-091, D-156): the customer's saved cards, kept by Stripe, behind the PIN's
 * one-time pass. These are what the real run (test/integration/stripe.test.ts, D-126) cannot reach:
 * the order of the steps, a Stripe failure after the pass is spent, the keys each redemption is
 * made under, and what is (never) stored. The passes themselves are auth-security's, redeemed for
 * real in the integration run; here the fake of test/helpers.ts stands in for them.
 */
const CARD_2 = "0193a000-0000-7000-8000-000000000302";
const DAY = 86_400_000;

/** A second saved card, not the default. */
function withSecondCard(t: Harness) {
  withCard(t, USER, CARD_2);
  const second = t.db.state.cards.find((c) => c.id === CARD_2);
  if (second !== undefined) second.isDefault = false;
}

function points(
  t: Harness,
  value: number,
  availableAt: number,
  kind: "earn" | "clawback" = "earn",
) {
  t.db.seed.points({
    id: uuidv7(),
    userId: USER,
    kind,
    points: value,
    refType: "order",
    refId: uuidv7(),
    entryKey: `${kind}:${uuidv7()}`,
    availableAt: new Date(availableAt),
    createdAt: new Date(NOW - 10 * DAY),
  });
}

describe("getVault: the Vault page after the PIN (D-156 item 3)", () => {
  it("redeems an `open` pass once and shows brand, last 4, expiry, the default and the points; nothing of it is stored", async () => {
    const t = harness();
    withCard(t);
    withSecondCard(t);
    points(t, 4, NOW - DAY);
    points(t, 2, NOW + 3 * DAY);
    points(t, 1, NOW + 5 * DAY);
    // Taken back while not yet arrived: cancels that arrival (§6).
    points(t, -1, NOW + 5 * DAY, "clawback");
    const pass = t.auth.vaultPass({ userId: USER, action: "open" });
    const out = await t.h.getVault({ userId: USER, vaultPass: pass }, meta());
    expect(out).toEqual({
      cards: [
        { cardId: CARD, brand: "visa", last4: "4242", expMonth: 8, expYear: 2028, isDefault: true },
        {
          cardId: CARD_2,
          brand: "visa",
          last4: "4242",
          expMonth: 8,
          expYear: 2028,
          isDefault: false,
        },
      ],
      points: {
        balance: 4,
        arriving: [{ points: 2, arrivesAt: new Date(NOW + 3 * DAY).toISOString() }],
      },
    });
    expect(JSON.stringify(out)).not.toMatch(/pm_|cus_/);
    // Used once: the same pass again shows nothing, and the page asks for the PIN again.
    await expect(t.h.getVault({ userId: USER, vaultPass: pass }, meta())).rejects.toMatchObject({
      code: "APPROVAL_INVALID",
    });
    expect(t.db.state.keyed.size).toBe(0);
    expect(t.logs.join("\n")).not.toContain(pass);
  });

  it("a pass for another action or another person opens nothing", async () => {
    const t = harness();
    withCard(t);
    for (const pass of [
      t.auth.vaultPass({ userId: USER, action: "add_card" }),
      t.auth.vaultPass({ userId: OTHER_USER, action: "open" }),
      t.auth.vaultPass({ userId: USER, action: "set_default", cardId: CARD }),
    ]) {
      await expect(t.h.getVault({ userId: USER, vaultPass: pass }, meta())).rejects.toMatchObject({
        code: "APPROVAL_INVALID",
      });
    }
  });

  it("each redemption is keyed by the wallet's own call, never by anything the page sends", async () => {
    const t = harness();
    withCard(t);
    const pageKey = key();
    await t.h.getVault(
      { userId: USER, vaultPass: t.auth.vaultPass({ userId: USER, action: "open" }) },
      meta(),
    );
    await t.h.setDefaultCard(
      {
        userId: USER,
        cardId: CARD,
        vaultPass: t.auth.vaultPass({ userId: USER, action: "set_default", cardId: CARD }),
        idempotencyKey: pageKey,
      },
      meta(),
    );
    expect(t.auth.redeemKeys).toHaveLength(2);
    expect(new Set(t.auth.redeemKeys).size).toBe(2);
    expect(t.auth.redeemKeys).not.toContain(pageKey);
    for (const k of t.auth.redeemKeys) expect(k).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
  });
});

describe("startCardSetup: adding a card (D-156 items 3, 7 and 12)", () => {
  it("redeems an `add_card` pass, then one Customer and a SetupIntent naming the user and when the setup began; the client secret is stored nowhere", async () => {
    const t = harness();
    // The setup begins before the pass is redeemed (auth-security's `since`): the clock moves
    // during the redemption, and the SetupIntent still carries the time taken before it.
    t.auth.onRedeem(() => {
      t.advance(1_000);
    });
    const pass = t.auth.vaultPass({ userId: USER, action: "add_card" });
    const out = (await t.h.startCardSetup({ userId: USER, vaultPass: pass }, meta())) as {
      clientSecret: string;
    };
    expect(out.clientSecret).toMatch(/^seti_.+_secret_.+$/);
    expect(t.stripe.setups).toEqual([
      {
        customerId: t.db.state.customers.get(USER),
        userId: USER,
        setupBeganAt: new Date(NOW).toISOString(),
      },
    ]);
    expect(t.auth.calls).toEqual(["redeemVaultPass"]);
    // Nothing kept for a replay to collect: no keyed answer, no log line with the secret.
    expect(t.db.state.keyed.size).toBe(0);
    expect(t.logs.join("\n")).not.toContain(out.clientSecret);
    // Used once: a repeat is refused and makes no SetupIntent.
    await expect(
      t.h.startCardSetup({ userId: USER, vaultPass: pass }, meta()),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    // Another right PIN: a new SetupIntent on the same Customer.
    await t.h.startCardSetup(
      { userId: USER, vaultPass: t.auth.vaultPass({ userId: USER, action: "add_card" }) },
      meta(),
    );
    expect(t.stripe.setups).toHaveLength(2);
    expect(t.stripe.calls.filter((c) => c === "createCustomer")).toHaveLength(1);
    expect(t.stripe.setups[1]?.customerId).toBe(t.stripe.setups[0]?.customerId);
  });

  it("an 11th card is refused (LIMIT_EXCEEDED) after the pass is redeemed, so a link without the PIN learns nothing", async () => {
    const t = harness();
    for (let i = 0; i < 10; i++)
      withCard(t, USER, `0193a000-0000-7000-8000-0000000004${String(i).padStart(2, "0")}`);
    await expect(
      t.h.startCardSetup({ userId: USER, vaultPass: "C".repeat(43) }, meta()),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    await expect(
      t.h.startCardSetup(
        { userId: USER, vaultPass: t.auth.vaultPass({ userId: USER, action: "add_card" }) },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    expect(t.stripe.setups).toEqual([]);
  });

  it("Stripe failing after the pass is spent: UNAVAILABLE, nothing stored, and the page asks for the PIN again", async () => {
    const t = harness();
    t.stripe.failNext("createSetupIntent", "unavailable");
    const pass = t.auth.vaultPass({ userId: USER, action: "add_card" });
    await expect(
      t.h.startCardSetup({ userId: USER, vaultPass: pass }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.db.state.keyed.size).toBe(0);
    await expect(
      t.h.startCardSetup({ userId: USER, vaultPass: pass }, meta()),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
  });

  it("auth-security unreachable: UNAVAILABLE, and Stripe is never asked", async () => {
    const t = harness();
    t.auth.setDown(true);
    await expect(
      t.h.startCardSetup(
        { userId: USER, vaultPass: t.auth.vaultPass({ userId: USER, action: "add_card" }) },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.stripe.calls).toEqual([]);
  });
});

describe("setDefaultCard and removeCard: keyed by the page (D-156)", () => {
  it("the default moves after a `set_default` pass for that card; a same-key repeat answers the stored Ack without redeeming again", async () => {
    const t = harness();
    withCard(t);
    withSecondCard(t);
    const input = {
      userId: USER,
      cardId: CARD_2,
      vaultPass: t.auth.vaultPass({ userId: USER, action: "set_default", cardId: CARD_2 }),
      idempotencyKey: key(),
    };
    expect(await t.h.setDefaultCard(input, meta())).toEqual({ ok: true });
    expect(t.db.state.cards.map((c) => [c.id, c.isDefault])).toEqual([
      [CARD, false],
      [CARD_2, true],
    ]);
    expect(await t.h.setDefaultCard(input, meta())).toEqual({ ok: true });
    expect(t.auth.calls).toEqual(["redeemVaultPass"]);
    // The stored request holds no pass: a same-key repeat with another pass is the same request.
    expect(JSON.stringify([...t.db.state.keyed.values()])).not.toContain(input.vaultPass);
    // A pass bound to another card, or to another action, changes nothing.
    for (const vaultPass of [
      t.auth.vaultPass({ userId: USER, action: "set_default", cardId: CARD_2 }),
      t.auth.vaultPass({ userId: USER, action: "remove_card", cardId: CARD }),
    ]) {
      await expect(
        t.h.setDefaultCard(
          { userId: USER, cardId: CARD, vaultPass, idempotencyKey: key() },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });
    }
    expect(t.db.state.cards.find((c) => c.isDefault)?.id).toBe(CARD_2);
  });

  it("someone else's card: NOT_FOUND after the redemption, nothing stored, so a same-key repeat redeems anew and is refused", async () => {
    const t = harness();
    withCard(t);
    const theirs = "0193a000-0000-7000-8000-000000000399";
    withCard(t, OTHER_USER, theirs);
    const input = {
      userId: USER,
      cardId: theirs,
      vaultPass: t.auth.vaultPass({ userId: USER, action: "set_default", cardId: theirs }),
      idempotencyKey: key(),
    };
    await expect(t.h.setDefaultCard(input, meta())).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(t.db.state.keyed.size).toBe(0);
    await expect(t.h.setDefaultCard(input, meta())).rejects.toMatchObject({
      code: "APPROVAL_INVALID",
    });
    expect(t.db.state.cards.find((c) => c.id === theirs)?.isDefault).toBe(true);
  });

  it("removing: refused while a hold rests (nothing detached), detached at Stripe first, the next card the default, a same-key repeat the stored Ack", async () => {
    const t = harness();
    withCard(t);
    withSecondCard(t);
    const pass = () => t.auth.vaultPass({ userId: USER, action: "remove_card", cardId: CARD });
    const { holdId } = await placeHold(t);
    await expect(
      t.h.removeCard(
        { userId: USER, cardId: CARD, vaultPass: pass(), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "OPEN_HOLDS" });
    expect(t.stripe.detached).toEqual([]);
    await t.h.release({ holdId, idempotencyKey: key() }, meta());

    t.stripe.failNext("detachPaymentMethod", "unavailable");
    await expect(
      t.h.removeCard(
        { userId: USER, cardId: CARD, vaultPass: pass(), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.db.state.cards).toHaveLength(2);

    const input = { userId: USER, cardId: CARD, vaultPass: pass(), idempotencyKey: key() };
    expect(await t.h.removeCard(input, meta())).toEqual({ ok: true });
    expect(t.stripe.detached).toEqual([`pm_fake${CARD.slice(-8)}`]);
    expect(t.db.state.cards.map((c) => [c.id, c.isDefault])).toEqual([[CARD_2, true]]);
    const redeemed = t.auth.calls.filter((c) => c === "redeemVaultPass").length;
    expect(await t.h.removeCard(input, meta())).toEqual({ ok: true });
    expect(t.auth.calls.filter((c) => c === "redeemVaultPass")).toHaveLength(redeemed);
    expect(t.stripe.detached).toHaveLength(1);
    await expect(
      t.h.removeCard(
        { userId: USER, cardId: CARD, vaultPass: pass(), idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("a change of default and a removal take the customer's cards lock before changing a row (the webhook's save takes it too)", async () => {
    const t = harness();
    withCard(t);
    withSecondCard(t);
    const order: string[] = [];
    const inner = t.deps.store;
    t.deps.store = {
      tx: (actor, work, access) =>
        inner.tx(
          actor,
          (tx) =>
            work({
              ...tx,
              lockKey: (method, k) => {
                order.push(`lock:${method}:${k}`);
                return tx.lockKey(method, k);
              },
              cards: (userId) => {
                order.push("cards");
                return tx.cards(userId);
              },
              setDefaultCard: (userId, cardId) => {
                order.push("set_default");
                return tx.setDefaultCard(userId, cardId);
              },
              deleteCard: (cardId) => {
                order.push("delete");
                return tx.deleteCard(cardId);
              },
            }),
          access,
        ),
    };
    const change = (action: "set_default" | "remove_card") => ({
      userId: USER,
      cardId: CARD_2,
      vaultPass: t.auth.vaultPass({ userId: USER, action, cardId: CARD_2 }),
      idempotencyKey: key(),
    });
    const lock = `lock:vault:cards:${USER}`;
    expect(await t.h.setDefaultCard(change("set_default"), meta())).toEqual({ ok: true });
    // The ownership read and the change both come after the lock.
    expect(order.indexOf(lock)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("cards")).toBeGreaterThan(order.indexOf(lock));
    expect(order.indexOf("set_default")).toBeGreaterThan(order.indexOf(lock));
    order.length = 0;
    expect(await t.h.removeCard(change("remove_card"), meta())).toEqual({ ok: true });
    // The removal's first read is before the lock (prepare); the delete and the read that decides
    // the default come after it.
    const locked = order.indexOf(lock);
    expect(locked).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("delete")).toBeGreaterThan(locked);
    expect(order.lastIndexOf("cards")).toBeGreaterThan(order.indexOf("delete"));
  });

  it("a removal decides the default under the lock from the cards as they are then: a change of default landing after its first read is kept, and a removed default is replaced", async () => {
    const CARD_3 = "0193a000-0000-7000-8000-000000000303";
    const cases = [
      // Not the default when first read, chosen meanwhile, then removed: the oldest takes over.
      {
        remove: CARD_3,
        expected: [
          [CARD, true],
          [CARD_2, false],
        ],
      },
      // The default when first read, but the customer chose another meanwhile: that choice stays.
      {
        remove: CARD,
        expected: [
          [CARD_2, false],
          [CARD_3, true],
        ],
      },
    ];
    for (const c of cases) {
      const t = harness();
      withCard(t);
      withSecondCard(t);
      withCard(t, USER, CARD_3);
      t.db.state.cards.forEach((card, i) => {
        card.createdAt = new Date(NOW - 3000 + i * 1000);
        card.isDefault = card.id === CARD;
      });
      // A change of default to CARD_3 commits while the removal detaches at Stripe.
      const inner = t.deps.stripe;
      t.deps.stripe = {
        ...inner,
        detachPaymentMethod: (id, idempotencyKey) => {
          for (const card of t.db.state.cards) card.isDefault = card.id === CARD_3;
          return inner.detachPaymentMethod(id, idempotencyKey);
        },
      };
      const out = await t.h.removeCard(
        {
          userId: USER,
          cardId: c.remove,
          vaultPass: t.auth.vaultPass({ userId: USER, action: "remove_card", cardId: c.remove }),
          idempotencyKey: key(),
        },
        meta(),
      );
      expect(out).toEqual({ ok: true });
      expect(t.db.state.cards.map((card) => [card.id, card.isDefault])).toEqual(c.expected);
    }
  });

  it("a detach whose 500 Stripe keeps for its key (24 hours) does not hold the card: the next removal tries under a new key", async () => {
    const t = harness();
    withCard(t);
    const pm = `pm_fake${CARD.slice(-8)}`;
    t.stripe.paymentMethods.set(pm, {
      customerId: `cus_fake${USER.slice(-8)}`,
      brand: "visa",
      last4: "4242",
      expMonth: 8,
      expYear: 2028,
    });
    const remove = () =>
      t.h.removeCard(
        {
          userId: USER,
          cardId: CARD,
          vaultPass: t.auth.vaultPass({ userId: USER, action: "remove_card", cardId: CARD }),
          idempotencyKey: key(),
        },
        meta(),
      );
    t.stripe.failNextAndKeep("detachPaymentMethod");
    await expect(remove()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.db.state.cards).toHaveLength(1);
    expect(await remove()).toEqual({ ok: true });
    expect(t.stripe.detached).toEqual([pm]);
    expect(t.db.state.cards).toEqual([]);
  });

  it("removing a card Stripe already detached (an earlier try past Stripe's 24-hour key, or an answer lost): checked by reading it back, the row deleted", async () => {
    const t = harness();
    withCard(t);
    withSecondCard(t);
    const pm = (cardId: string) => `pm_fake${cardId.slice(-8)}`;
    const atStripe = (cardId: string, customerId: string | undefined) =>
      t.stripe.paymentMethods.set(pm(cardId), {
        customerId,
        brand: "visa",
        last4: "4242",
        expMonth: 8,
        expYear: 2028,
      });
    const remove = (cardId: string) =>
      t.h.removeCard(
        {
          userId: USER,
          cardId,
          vaultPass: t.auth.vaultPass({ userId: USER, action: "remove_card", cardId }),
          idempotencyKey: key(),
        },
        meta(),
      );
    // Detached by an earlier try whose key Stripe has forgotten: Stripe refuses a second detach.
    atStripe(CARD, undefined);
    expect(await remove(CARD)).toEqual({ ok: true });
    expect(t.db.state.cards.map((c) => [c.id, c.isDefault])).toEqual([[CARD_2, true]]);

    // Stripe refusing while the payment method is still the customer's: not removed.
    atStripe(CARD_2, `cus_fake${USER.slice(-8)}`);
    t.stripe.failNext("detachPaymentMethod", "invalid");
    await expect(remove(CARD_2)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(t.db.state.cards).toHaveLength(1);

    // Detached at Stripe but the answer lost on the way: the read shows it gone, the row deleted.
    t.stripe.loseNextAnswer("detachPaymentMethod");
    expect(await remove(CARD_2)).toEqual({ ok: true });
    expect(t.db.state.cards).toEqual([]);
    expect(t.stripe.detached).toEqual([pm(CARD_2)]);
  });
});

describe("the reads before the PIN: listCards (approve page) and getDefaultCard (order-booking)", () => {
  it("brand, last 4 and the default only: no expiry and no Stripe id", async () => {
    const t = harness();
    withCard(t);
    withSecondCard(t);
    const out = await t.h.listCards({ userId: USER }, meta());
    expect(out).toEqual({
      cards: [
        { cardId: CARD, brand: "visa", last4: "4242", isDefault: true },
        { cardId: CARD_2, brand: "visa", last4: "4242", isDefault: false },
      ],
    });
    expect(await t.h.getDefaultCard({ userId: USER }, meta())).toEqual({
      card: { cardId: CARD, brand: "visa", last4: "4242" },
    });
    expect(await t.h.listCards({ userId: OTHER_USER }, meta())).toEqual({ cards: [] });
    expect(await t.h.getDefaultCard({ userId: OTHER_USER }, meta())).toEqual({ card: null });
  });

  it("with no card flagged default, the default is the card a hold would use: the oldest", async () => {
    const t = harness();
    withCard(t);
    withSecondCard(t);
    for (const c of t.db.state.cards) c.isDefault = false;
    expect(await t.h.getDefaultCard({ userId: USER }, meta())).toEqual({
      card: { cardId: CARD, brand: "visa", last4: "4242" },
    });
  });
});
