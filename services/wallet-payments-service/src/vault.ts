import type { VaultAction } from "@heydovo/contracts";

import { keyedWrite, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { refuse } from "./refuse";
import type { CardRow, Tx } from "./store";
import { StripeError } from "./stripe";

/**
 * The Vault (D-089, D-091, D-156): the customer's saved cards, kept by Stripe. This service keeps
 * only Stripe's references, the brand, last 4, expiry and which is the default; never a card number.
 *
 * The Vault page (step 14) reaches it through api-gateway, which resolves the `vault` link and
 * supplies the user; every look or change first redeems the one-time pass auth-security gave that
 * page for a right PIN (D-156 item 3), bound to the user, the action and, for a change of default
 * or a removal, the card. Each redemption is keyed by this service's own call, never by anything
 * the page sends, so only the sdk's same-key retry of that one call answers yes again.
 * - `getVault` and `startCardSetup` use their pass once and store nothing (a repeat is refused, the
 *   page asks for the PIN again): neither the cards shown nor the SetupIntent's client secret is
 *   kept for a replay to collect.
 * - `setDefaultCard` and `removeCard` are keyed by the page: a same-key repeat after the change gets
 *   the stored `Ack` without redeeming again; a change not made stores nothing.
 * A card is saved only by the verified `setup_intent.succeeded` webhook (src/webhook.ts), never by
 * a page, and only while auth-security says the Vault may still change (D-156 item 12).
 */

/** At most 10 saved cards per customer (D-156 item 7); the webhook checks it again. */
export const MAX_CARDS = 10;

/** The card a hold uses when the customer chose none: the default, else the oldest. */
export const pickCard = (cards: CardRow[], chosen: string | undefined): CardRow | undefined =>
  chosen === undefined
    ? (cards.find((c) => c.isDefault) ?? cards[0])
    : cards.find((c) => c.id === chosen);

/** Redeems the page's pass for this action (and card) under a key of this call's own. */
async function redeem(
  deps: Deps,
  bound: { userId: string; action: VaultAction; cardId?: string },
  vaultPass: string,
  correlationId: string,
): Promise<void> {
  await deps.auth.redeemVaultPass(
    { vaultPass, bound, idempotencyKey: `vault:${uuidv7()}` },
    correlationId,
  );
}

const stripeDown = (error: unknown): never => {
  if (error instanceof StripeError) throw refuse("UNAVAILABLE");
  throw error;
};

/**
 * Detaches a payment method at Stripe. A refused or unanswered detach is checked by reading the
 * payment method back: attached to no customer, it is detached (an earlier try whose key Stripe
 * forgot after 24 hours, or an answer lost on the way), and Stripe never attaches a detached
 * payment method again. Otherwise Stripe's error is thrown as it came. Each try may use a new key:
 * safety rests on this read-back, not the key. A first detach still running when the read-back
 * runs reads as attached, so that try answers as failed and the next one finds it detached.
 */
export async function detachCard(
  deps: Deps,
  paymentMethodId: string,
  idempotencyKey: string,
): Promise<void> {
  try {
    await deps.stripe.detachPaymentMethod(paymentMethodId, idempotencyKey);
  } catch (error) {
    if (!(error instanceof StripeError)) throw error;
    const now = await deps.stripe.getPaymentMethod(paymentMethodId).catch(() => undefined);
    if (now === undefined || now.customerId !== undefined) throw error;
  }
}

/**
 * Deletes a saved card, inside a transaction holding the customer's cards lock (`vault:cards`). The
 * default is decided from the cards as they stand then, never from an earlier read: when no card is
 * left the default, the oldest becomes it.
 */
export async function deleteSavedCard(tx: Tx, userId: string, cardId: string): Promise<void> {
  await tx.deleteCard(cardId);
  const rest = await tx.cards(userId);
  const oldest = rest[0];
  if (oldest !== undefined && !rest.some((c) => c.isDefault)) {
    await tx.setDefaultCard(userId, oldest.id);
  }
}

/** The `vault` link the agent texts (D-156 item 2); minted by auth-security, never stored here. */
export function createVaultLink(
  deps: Deps,
  input: { userId: string; idempotencyKey: string },
  correlationId: string,
) {
  return deps.auth
    .createVaultLink(input, correlationId)
    .then((link) => ({ url: link.url, expiresAt: link.expiresAt.toISOString() }));
}

/** The Vault page after the PIN: the cards (brand, last 4, expiry, default) and the points. */
export async function getVault(
  deps: Deps,
  input: { userId: string; vaultPass: string },
  correlationId: string,
) {
  await redeem(deps, { userId: input.userId, action: "open" }, input.vaultPass, correlationId);
  const now = new Date(deps.now());
  const read = await deps.store.tx(SYSTEM, async (tx) => ({
    cards: await tx.cards(input.userId),
    balance: await tx.pointsBalance(input.userId, now),
    arriving: await tx.pointsArriving(input.userId, now),
  }));
  return {
    cards: read.cards.map((c) => ({
      cardId: c.id,
      brand: c.brand,
      last4: c.last4,
      expMonth: c.expMonth,
      expYear: c.expYear,
      isDefault: c.isDefault,
    })),
    points: {
      balance: read.balance.available,
      arriving: read.arriving.map((a) => ({
        points: a.points,
        arrivesAt: a.arrivesAt.toISOString(),
      })),
    },
  };
}

/**
 * A SetupIntent for the page's card form. When the setup began is taken before the pass is
 * redeemed, and travels in the SetupIntent's metadata: Stripe's signed event brings it back to the
 * webhook, which asks auth-security whether the PIN was reset or changed since (D-156 item 12).
 */
export async function startCardSetup(
  deps: Deps,
  input: { userId: string; vaultPass: string },
  correlationId: string,
) {
  const setupBeganAt = new Date(deps.now()).toISOString();
  await redeem(deps, { userId: input.userId, action: "add_card" }, input.vaultPass, correlationId);
  const known = await deps.store.tx(SYSTEM, async (tx) => ({
    customerId: await tx.customer(input.userId),
    cards: (await tx.cards(input.userId)).length,
  }));
  if (known.cards >= MAX_CARDS) throw refuse("LIMIT_EXCEEDED");
  let customerId = known.customerId;
  let setup: { clientSecret: string };
  try {
    if (customerId === undefined) {
      const created = await deps.stripe.createCustomer({
        userId: input.userId,
        idempotencyKey: `wallet:customer:${input.userId}`,
      });
      customerId = created.id;
      const id = customerId;
      await deps.store.tx(SYSTEM, (tx) => tx.insertCustomer(input.userId, id), "write");
    }
    // One SetupIntent per redeemed pass: a key of this call's own, never the page's.
    setup = await deps.stripe.createSetupIntent({
      customerId,
      metadata: { userId: input.userId, setupBeganAt },
      idempotencyKey: `wallet:setup:${uuidv7()}`,
    });
  } catch (error) {
    return stripeDown(error);
  }
  return { clientSecret: setup.clientSecret };
}

/** The approve page's choice, before the PIN: brand, last 4 and the default; no expiry. */
export async function listCards(deps: Deps, input: { userId: string }) {
  const cards = await deps.store.tx(SYSTEM, (tx) => tx.cards(input.userId));
  return {
    cards: cards.map((c) => ({
      cardId: c.id,
      brand: c.brand,
      last4: c.last4,
      isDefault: c.isDefault,
    })),
  };
}

/** order-booking's summary line: the card a hold without a choice would use; no expiry. */
export async function getDefaultCard(deps: Deps, input: { userId: string }) {
  const card = pickCard(await deps.store.tx(SYSTEM, (tx) => tx.cards(input.userId)), undefined);
  return {
    card: card === undefined ? null : { cardId: card.id, brand: card.brand, last4: card.last4 },
  };
}

export function setDefaultCard(
  deps: Deps,
  input: { userId: string; cardId: string; vaultPass: string; idempotencyKey: string },
  correlationId: string,
) {
  const { userId, cardId, idempotencyKey } = input;
  return keyedWrite(deps, {
    method: "setDefaultCard",
    // The pass is not part of the stored request: it is spent once the change is made.
    input: { userId, cardId, idempotencyKey },
    prepare: () =>
      redeem(deps, { userId, action: "set_default", cardId }, input.vaultPass, correlationId),
    work: async (tx) => {
      // One change to a customer's cards at a time (the webhook's save takes the same lock).
      await tx.lockKey("vault:cards", userId);
      if (!(await tx.cards(userId)).some((c) => c.id === cardId)) throw refuse("NOT_FOUND");
      await tx.setDefaultCard(userId, cardId);
      return { ok: true as const };
    },
  });
}

/** Removes a card at Stripe, then here; refused while any hold of the customer's is open. */
export function removeCard(
  deps: Deps,
  input: { userId: string; cardId: string; vaultPass: string; idempotencyKey: string },
  correlationId: string,
) {
  const { userId, cardId, idempotencyKey } = input;
  return keyedWrite(deps, {
    method: "removeCard",
    input: { userId, cardId, idempotencyKey },
    prepare: async () => {
      await redeem(deps, { userId, action: "remove_card", cardId }, input.vaultPass, correlationId);
      const pre = await deps.store.tx(SYSTEM, async (tx) => ({
        card: (await tx.cards(userId)).find((c) => c.id === cardId),
        open: await tx.openHoldCount(userId),
      }));
      if (pre.card === undefined) throw refuse("NOT_FOUND");
      if (pre.open > 0) throw refuse("OPEN_HOLDS");
      // A key per try: Stripe keeps a 500 for a key for 24 hours, and `detachCard` reads a
      // repeated detach back, so a new key is always safe.
      await detachCard(
        deps,
        pre.card.paymentMethodId,
        `wallet:detach:${pre.card.id}:${uuidv7()}`,
      ).catch(stripeDown);
      return pre.card;
    },
    work: async (tx, card) => {
      await tx.lockKey("vault:cards", userId);
      await deleteSavedCard(tx, userId, card.id);
      return { ok: true as const };
    },
  });
}
