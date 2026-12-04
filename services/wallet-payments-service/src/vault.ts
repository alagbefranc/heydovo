import { keyedWrite, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { refuse } from "./refuse";
import { StripeError } from "./stripe";

/**
 * The Vault (D-089, D-091): the customer's saved cards, kept by Stripe. This service keeps only
 * Stripe's references, the brand, last 4, expiry and which is the default; never a card number.
 * Built, on no entrypoint: the Vault page (step 14) reaches it once auth-security has a Vault link
 * purpose (D-102) and packages/contracts the methods (docs/overnight/step-12-decisions.md). A card
 * is saved by the verified `setup_intent.succeeded` webhook (src/webhook.ts), never by a page.
 */

/** A SetupIntent for the Vault page: the client secret goes to Stripe's card element only. */
export async function startCardSetup(
  deps: Deps,
  input: { userId: string; idempotencyKey: string },
) {
  return keyedWrite(deps, {
    method: "startCardSetup",
    input: { ...input },
    prepare: async () => {
      const known = await deps.store.tx(SYSTEM, (tx) => tx.customer(input.userId));
      try {
        const customerId =
          known ??
          (
            await deps.stripe.createCustomer({
              userId: input.userId,
              idempotencyKey: `wallet:customer:${input.userId}`,
            })
          ).id;
        const setup = await deps.stripe.createSetupIntent({
          customerId,
          idempotencyKey: `wallet:setup:${input.idempotencyKey}`,
        });
        return { customerId, clientSecret: setup.clientSecret };
      } catch (error) {
        if (error instanceof StripeError) throw refuse("UNAVAILABLE");
        throw error;
      }
    },
    work: async (tx, p) => {
      await tx.insertCustomer(input.userId, p.customerId);
      return { clientSecret: p.clientSecret };
    },
  });
}

/** What support, finance and the customer see of a card: brand, last 4, expiry (D-091 item 7). */
export async function listCards(deps: Deps, input: { userId: string }) {
  const cards = await deps.store.tx(SYSTEM, (tx) => tx.cards(input.userId));
  return cards.map((c) => ({
    cardId: c.id,
    brand: c.brand,
    last4: c.last4,
    expMonth: c.expMonth,
    expYear: c.expYear,
    isDefault: c.isDefault,
  }));
}

export async function setDefaultCard(deps: Deps, input: { userId: string; cardId: string }) {
  await deps.store.tx(
    SYSTEM,
    async (tx) => {
      if (!(await tx.cards(input.userId)).some((c) => c.id === input.cardId))
        throw refuse("NOT_FOUND");
      await tx.setDefaultCard(input.userId, input.cardId);
    },
    "write",
  );
}

/** Removes a card at Stripe, then here; refused while a hold rests on it. */
export async function removeCard(deps: Deps, input: { userId: string; cardId: string }) {
  const pre = await deps.store.tx(SYSTEM, async (tx) => ({
    card: (await tx.cards(input.userId)).find((c) => c.id === input.cardId),
    open: await tx.openHoldCount(input.userId),
  }));
  if (pre.card === undefined) throw refuse("NOT_FOUND");
  if (pre.open > 0) throw refuse("OPEN_HOLDS");
  try {
    await deps.stripe.detachPaymentMethod(pre.card.paymentMethodId, `wallet:detach:${pre.card.id}`);
  } catch (error) {
    if (error instanceof StripeError) throw refuse("UNAVAILABLE");
    throw error;
  }
  const card = pre.card;
  await deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.deleteCard(card.id);
      const rest = await tx.cards(input.userId);
      const first = rest[0];
      if (card.isDefault && first !== undefined) await tx.setDefaultCard(input.userId, first.id);
    },
    "write",
  );
}
