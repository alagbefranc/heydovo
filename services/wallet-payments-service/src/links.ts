import { walletPaymentsEvents } from "@heydovo/contracts";
import type { RefType } from "@heydovo/contracts";

import { emit, keyedWrite, stableId, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { linkPaidLines } from "./ledger";
import { stripeRefusal } from "./payments";
import { refuse } from "./refuse";
import type { LinkRow, Part, Tx } from "./store";

/**
 * Pay by link (D-076): a Stripe Checkout Session on the platform's account, CAD, with the order's
 * ids as metadata and `transfer_group` set to the order. Paid at once; the wallet holds the money
 * in `user_hold:{holdId}` until the charge at fulfilment (§6). The session lives 30 minutes and a
 * minute (Stripe's minimum is 30), in step with the `pay_link` link's 30 minutes (D-087 item 4).
 */
const SESSION_MS = 31 * 60_000;

async function newSession(
  deps: Deps,
  link: {
    holdId: string;
    userId: string;
    refType: RefType;
    refId: string;
    part: Part;
    amountCents: number;
  },
) {
  const expiresAt = Math.floor((deps.now() + SESSION_MS) / 1000);
  try {
    return await deps.stripe.createCheckoutSession({
      amountCents: link.amountCents,
      metadata: {
        purpose: "order_link",
        holdId: link.holdId,
        userId: link.userId,
        refType: link.refType,
        refId: link.refId,
        part: link.part,
      },
      expiresAt,
      successUrl: `${deps.urls.securePages}/l/paid`,
      cancelUrl: `${deps.urls.securePages}/l/pay-cancelled`,
      transferGroup: link.refId,
      // The expiry is part of the key: Stripe refuses a key sent again with other parameters, so a
      // retry after our write was lost asks for a fresh session. The first one was never handed
      // out (its URL is only in the answer that was lost) and closes on its own in 31 minutes.
      idempotencyKey: `wallet:link:${link.holdId}:${expiresAt}`,
    });
  } catch (error) {
    stripeRefusal(error, "CONFLICT");
  }
}

const live = (link: LinkRow | undefined, now: number): link is LinkRow =>
  link?.status === "open" && +link.expiresAt > now + 60_000;

export async function createPaymentLink(
  deps: Deps,
  input: {
    userId: string;
    refType: RefType;
    refId: string;
    amountCents: number;
    part?: Part | undefined;
    idempotencyKey: string;
  },
) {
  const part = input.part ?? "order";
  return keyedWrite(deps, {
    method: `createPaymentLink:${part}`,
    input: { ...input },
    prepare: async () => {
      const pre = await deps.store.tx(SYSTEM, async (tx) => ({
        paid: (await tx.holdsFor(input.refType, input.refId)).some(
          (h) => h.part === part && h.status !== "released",
        ),
        link: await tx.linkFor(input.refType, input.refId, part),
      }));
      // Already held or paid for this part: one payment per part (D-022's extra is its own part).
      if (pre.paid) throw refuse("LIMIT_EXCEEDED");
      if (
        live(pre.link, deps.now()) &&
        pre.link.userId === input.userId &&
        pre.link.amountCents === input.amountCents
      ) {
        return {
          reuse: pre.link,
          session: undefined,
          holdId: pre.link.holdId,
          replaced: undefined,
        };
      }
      // A link still open for another amount or customer is closed at Stripe first, so it can
      // no longer be paid (review Medium 4); a payment that lands anyway goes back (`fate`).
      const replaced = pre.link?.status === "open" ? pre.link : undefined;
      if (replaced !== undefined) {
        try {
          await deps.stripe.expireCheckoutSession(replaced.sessionId);
        } catch (error) {
          // Already paid or closed at Stripe: let its event land first.
          stripeRefusal(error, "CONFLICT");
        }
      }
      const holdId = await stableId(`link:${part}:${input.idempotencyKey}`);
      const session = await newSession(deps, {
        holdId,
        userId: input.userId,
        refType: input.refType,
        refId: input.refId,
        part,
        amountCents: input.amountCents,
      });
      return { reuse: undefined, session, holdId, replaced: replaced?.id };
    },
    work: async (tx, p) => {
      if (p.reuse !== undefined)
        return { url: p.reuse.url, expiresAt: p.reuse.expiresAt.toISOString() };
      const session = p.session;
      if (p.replaced !== undefined) await tx.saveLinkStatus(p.replaced, "expired");
      const expiresAt = new Date(session.expiresAt * 1000);
      await tx.insertLink({
        id: await stableId(`linkrow:${session.id}`),
        holdId: p.holdId,
        userId: input.userId,
        refType: input.refType,
        refId: input.refId,
        part,
        amountCents: input.amountCents,
        sessionId: session.id,
        url: session.url,
        status: "open",
        expiresAt,
        createdAt: new Date(deps.now()),
      });
      return { url: session.url, expiresAt: expiresAt.toISOString() };
    },
  });
}

/**
 * The pay page (api-gateway resolved the `pay_link` token and passes its user and ref, D-021):
 * the Checkout URL for this user's payment of that ref; a fresh session when the old one expired.
 */
export async function getCheckoutUrl(
  deps: Deps,
  input: { userId: string; refType: RefType; refId: string; idempotencyKey: string },
) {
  return keyedWrite(deps, {
    method: "getCheckoutUrl",
    input: { ...input },
    prepare: async () => {
      const link = await deps.store.tx(SYSTEM, async (tx: Tx) => {
        const both = [
          await tx.linkFor(input.refType, input.refId, "order"),
          await tx.linkFor(input.refType, input.refId, "delivery_extra"),
        ];
        return both
          .filter((l): l is LinkRow => l !== undefined)
          .sort((a, b) => +b.createdAt - +a.createdAt)[0];
      });
      if (link === undefined) throw refuse("NOT_FOUND");
      if (link.userId !== input.userId) throw refuse("FORBIDDEN");
      if (link.status === "paid") throw refuse("CONFLICT");
      // `live` narrows its argument, so it gets a copy: `link` stays a LinkRow below.
      const current: LinkRow | undefined = link;
      if (live(current, deps.now())) return { link, session: undefined };
      const holdId = await stableId(`link:${link.part}:${input.idempotencyKey}`);
      const session = await newSession(deps, { ...link, holdId });
      return { link: { ...link, holdId }, session };
    },
    work: async (tx, p) => {
      if (p.session === undefined)
        return { url: p.link.url, expiresAt: p.link.expiresAt.toISOString() };
      await tx.saveLinkStatus(p.link.id, "expired");
      const expiresAt = new Date(p.session.expiresAt * 1000);
      await tx.insertLink({
        ...p.link,
        id: await stableId(`linkrow:${p.session.id}`),
        sessionId: p.session.id,
        url: p.session.url,
        status: "open",
        expiresAt,
        createdAt: new Date(deps.now()),
      });
      return { url: p.session.url, expiresAt: expiresAt.toISOString() };
    },
  });
}

/**
 * A verified `checkout.session.completed` (src/webhook.ts): the money becomes a hold in the ledger
 * (stripe_clearing → user_hold) and order-booking hears `payment.succeeded`. No PIN approval: the
 * payment itself is the customer's YES on Stripe's page (§8). The amount is Stripe's, checked
 * against ours (src/webhook.ts sends back any payment that cannot be held, `paymentFate`).
 */
export async function linkPaid(
  tx: Tx,
  deps: Deps,
  event: { sessionId: string; paymentIntentId: string; amountCents: number },
  correlationId: string,
): Promise<"held" | "ignored"> {
  const link = await tx.linkBySession(event.sessionId);
  if (link === undefined) return "ignored";
  const decided = await fate(tx, link, event);
  // Decided "hold" outside, "send_back" now (a second payment or a hold landed meanwhile): the
  // transaction must not record the event as handled, so Stripe redelivers it and the webhook
  // sends the money back then (review Medium 5).
  if (decided === "send_back") throw new SendBackLater();
  if (decided !== "hold") return "ignored";
  const now = new Date(deps.now());
  await tx.saveLinkStatus(link.id, "paid");
  await tx.insertHold({
    id: link.holdId,
    userId: link.userId,
    refType: link.refType,
    refId: link.refId,
    part: link.part,
    kind: "link",
    heldCents: link.amountCents,
    amountCents: link.amountCents,
    pointsUsed: 0,
    stripePaymentIntentId: event.paymentIntentId,
    status: "held",
    capturedCents: 0,
    refundedCents: 0,
    pointsReturned: 0,
    pointsEarned: 0,
    pointsClawedBack: 0,
    itemsSubtotalCents: 0,
    vendorTaxCents: 0,
    commissionCents: 0,
    createdAt: now,
  });
  await tx.post({
    id: await stableId(`tx:linkpaid:${link.holdId}`),
    kind: "link_paid",
    refType: link.refType,
    refId: link.refId,
    entryKey: `link_paid:${link.refType}:${link.refId}:${link.part}:${link.holdId}`,
    lines: linkPaidLines(link.holdId, link.amountCents),
    createdAt: now,
  });
  const ids = {
    userId: link.userId,
    refType: link.refType,
    refId: link.refId,
    amountCents: link.amountCents,
  };
  await emit(tx, deps.now, walletPaymentsEvents["payment.succeeded"], {
    data: { ...ids, method: "link" },
    correlationId,
    idempotencyKey: `payment.succeeded:${link.holdId}`,
  });
  await emit(tx, deps.now, walletPaymentsEvents["hold.created"], {
    data: { holdId: link.holdId, ...ids },
    correlationId,
    idempotencyKey: `hold.created:${link.holdId}`,
  });
  return "held";
}

type Fate = "hold" | "same" | "send_back";

/** Thrown inside the webhook's transaction: roll back and answer Stripe 500 to be redelivered. */
export class SendBackLater extends Error {
  constructor() {
    super("payment to send back: redeliver");
    this.name = "SendBackLater";
  }
}

/**
 * A delayed link payment failed at the bank (`checkout.session.async_payment_failed`): the link
 * closes and order-booking hears `payment.failed` (review Medium 6).
 */
export async function linkFailed(
  tx: Tx,
  deps: Deps,
  sessionId: string,
  correlationId: string,
): Promise<"failed" | "ignored"> {
  const link = await tx.linkBySession(sessionId);
  if (link?.status !== "open") return "ignored";
  await tx.saveLinkStatus(link.id, "expired");
  await emit(tx, deps.now, walletPaymentsEvents["payment.failed"], {
    data: {
      userId: link.userId,
      refType: link.refType,
      refId: link.refId,
      amountCents: link.amountCents,
      method: "link",
      reasonCode: "async_payment_failed",
    },
    correlationId,
    idempotencyKey: `payment.failed:${link.id}`,
  });
  return "failed";
}

/**
 * What a paid session on one of our links becomes: its hold; nothing (`same`: the payment already
 * held, Stripe telling us again); or `send_back`: the link is no longer open (replaced by a newer
 * session), the part is already paid another way, or Stripe's amount is not the link's.
 */
async function fate(
  tx: Tx,
  link: LinkRow,
  event: { paymentIntentId: string; amountCents: number },
): Promise<Fate> {
  const holds = (await tx.holdsFor(link.refType, link.refId)).filter((h) => h.part === link.part);
  if (holds.some((h) => h.stripePaymentIntentId === event.paymentIntentId)) return "same";
  if (link.status !== "open" || event.amountCents !== link.amountCents) return "send_back";
  return holds.some((h) => h.status !== "released") ? "send_back" : "hold";
}

/**
 * Asked by the webhook before its transaction: a payment that must go back to the card. Such
 * money is never kept; it is refunded at once and logged for finance (the payment and its refund
 * both stay out of the ledger; docs/overnight/step-12-decisions.md). Unknown sessions are not ours.
 */
export async function paymentFate(
  deps: Deps,
  event: { sessionId: string; paymentIntentId: string; amountCents: number },
): Promise<Fate | "unknown"> {
  return deps.store.tx(SYSTEM, async (tx) => {
    const link = await tx.linkBySession(event.sessionId);
    return link === undefined ? "unknown" : fate(tx, link, event);
  });
}
