import { walletPaymentsEvents } from "@heydovo/contracts";
import type { RefType } from "@heydovo/contracts";

import { DAY_MS, emit, keyedWrite, stableId, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { AUTH_WINDOW_MS } from "./lapse";
import { linkPaidLines } from "./ledger";
import { STRIPE_MIN_CENTS, stripeRefusal } from "./payments";
import { refuse } from "./refuse";
import { StripeError } from "./stripe";
import type { LinkIntent } from "./stripe";
import { PARTS } from "./store";
import type { HoldRow, LinkRow, Part, Tx } from "./store";

/**
 * Pay by link. Two ways, chosen by PAY_LINK_MODE (D-152):
 * - `checkout` (D-076, and every link opened before D-152): a Stripe Checkout Session on the
 *   platform's account, CAD, with the order's ids as metadata and `transfer_group` set to the
 *   order. Paid at once; the wallet holds the money in `user_hold:{holdId}` until the charge at
 *   fulfilment (§6). The session lives 30 minutes and a minute (Stripe's minimum is 30), in step
 *   with the `pay_link` link's 30 minutes (D-087 item 4).
 * - `embedded` (D-152): an unconfirmed PaymentIntent the pay page confirms with Stripe's Payment
 *   Element, and our own `pay_link` secure link (minted by auth-security, bound to the summary
 *   hash) as the URL Dovo texts. An order's link is authorised (manual capture, hold kind
 *   `link_auth`): captured at fulfilment, voided on release, nothing posted until the charge. A
 *   trades booking whose slot ends more than 5 days out, or names none, is charged at once (hold
 *   kind `link`, as Checkout), since an authorisation lasts about 7 days; one within 5 days is
 *   authorised like an order (the 5-day rule, D-152 amendment).
 */
const SESSION_MS = 31 * 60_000;
/** Declines on one link before its PaymentIntent is cancelled (card testing, D-152). */
export const LINK_MAX_FAILURES = 5;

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

/** A PaymentIntent still waiting for a card (3-D Secure included): its secret may be handed out. */
export const AWAITING_CARD = new Set([
  "requires_payment_method",
  "requires_confirmation",
  "requires_action",
]);

const live = (link: LinkRow | undefined, now: number): link is LinkRow =>
  link?.status === "open" && +link.expiresAt > now + 60_000;

/**
 * Closes an open link so it can no longer be paid. A Checkout session is expired at Stripe (which
 * refuses a paid one: its event lands first). A PaymentIntent is closed here first, then cancelled
 * at Stripe: Stripe cancels even an authorised one, so an authorisation that won the race (its
 * link already paid) is never voided under its order, and one that lands after goes back (`fate`;
 * review H1).
 */
async function closeAtStripe(deps: Deps, link: LinkRow) {
  try {
    if (link.sessionId !== undefined) {
      await deps.stripe.expireCheckoutSession(link.sessionId);
      return;
    }
    const closed = await deps.store.tx(SYSTEM, (tx) => tx.closeLink(link.id, "expired"), "write");
    if (!closed && (await linkStatus(deps, link)) === "paid") throw refuse("LIMIT_EXCEEDED");
    await deps.stripe.cancelPaymentIntent(
      link.paymentIntentId ?? "",
      `wallet:link-cancel:${link.holdId}`,
    );
  } catch (error) {
    // Already paid or closed at Stripe: let its event land first.
    stripeRefusal(error, "CONFLICT");
  }
}

const linkStatus = (deps: Deps, link: LinkRow) =>
  deps.store.tx(
    SYSTEM,
    async (tx) => (await tx.linkByPaymentIntent(link.paymentIntentId ?? ""))?.status,
  );

/** More than this before the slot ends, a booking's link is charged at once (D-152, the owner). */
const CHARGE_AT_ONCE_MS = 5 * DAY_MS;

export async function createPaymentLink(
  deps: Deps,
  input: {
    userId: string;
    refType: RefType;
    refId: string;
    amountCents: number;
    part?: Part | undefined;
    summaryHash?: string | undefined;
    /** A booking's slot end (ISO UTC; bookings only, D-152 amendment). */
    slotEndsAt?: string | undefined;
    idempotencyKey: string;
  },
  correlationId: string,
) {
  const part = input.part ?? "order";
  // Stripe charges nothing under 50 cents (CAD): a smaller difference is refused (D-174).
  if (part === "final_extra" && input.amountCents < STRIPE_MIN_CENTS)
    throw refuse("VALIDATION_FAILED");
  const embedded = deps.payLinkMode === "embedded";
  // Our `pay_link` link carries a live token: it is kept nowhere here, neither in the link row nor
  // in the keyed answer (the owner, D-152 amendment; SECURITY.md: tokens hashed at rest). The answer
  // keeps the hold id, and a retry or a reuse mints the link again under the same key: auth-security
  // re-keys it (the earlier token stops working) and keeps its expiry.
  const payLink = (holdId: string) =>
    deps.auth.createPayLink(
      {
        userId: input.userId,
        refType: input.refType,
        refId: input.refId,
        amountCents: input.amountCents,
        summaryHash: input.summaryHash,
        idempotencyKey: `paylink:${holdId}`,
      },
      correlationId,
    );
  let minted: { holdId: string; url: string } | undefined;
  const answer: { url?: string; expiresAt: string; holdId?: string } = await keyedWrite(deps, {
    method: `createPaymentLink:${part}`,
    input: { ...input },
    prepare: async () => {
      const pre = await deps.store.tx(SYSTEM, async (tx) => ({
        paid: (await tx.holdsFor(input.refType, input.refId)).some(
          (h) => h.part === part && h.status !== "released",
        ),
        link: await tx.linkFor(input.refType, input.refId, part),
        others: await linksOf(tx, input.refType, input.refId, part),
      }));
      // Already held or paid for this part: one payment per part (D-022's extra is its own part).
      if (pre.paid) throw refuse("LIMIT_EXCEEDED");
      // The pay page answers for the ref, not the part: one open link per ref (contracts, Fable
      // L3), so another part's live link (a booking's call-out beside its final extra, D-166 item
      // 4, included) must be paid or expire first.
      if (embedded && pre.others.some((l) => live(l, deps.now()))) throw refuse("LIMIT_EXCEEDED");
      // The 5-day rule (D-152 amendment, the owner 2026-12-05), on our clock at link creation: a
      // booking whose slot ends more than 5 days out, or that names no slot, is charged at once (a
      // cancellation is a refund); an order, or a booking within 5 days (a past slot included), is
      // authorised and captured at fulfilment. Checkout is always paid at once.
      const atOnce =
        !embedded ||
        (input.refType === "booking" &&
          (input.slotEndsAt === undefined ||
            Date.parse(input.slotEndsAt) > deps.now() + CHARGE_AT_ONCE_MS));
      const holdKind = atOnce ? ("link" as const) : ("link_auth" as const);
      if (
        live(pre.link, deps.now()) &&
        pre.link.userId === input.userId &&
        pre.link.amountCents === input.amountCents &&
        pre.link.holdKind === holdKind &&
        // The link is bound to the summary the customer said YES to (§8): a new one, a new link.
        pre.link.summaryHash === input.summaryHash
      ) {
        return { reuse: pre.link, made: undefined, holdId: pre.link.holdId, replaced: undefined };
      }
      // A link still open for another amount or customer is closed at Stripe first, so it can
      // no longer be paid (review Medium 4); a payment that lands anyway goes back (`fate`).
      const replaced = pre.link?.status === "open" ? pre.link : undefined;
      if (replaced !== undefined) await closeAtStripe(deps, replaced);
      const holdId = await stableId(`link:${part}:${input.idempotencyKey}`);
      const ids = { holdId, userId: input.userId, refType: input.refType, refId: input.refId };
      if (!embedded) {
        const session = await newSession(deps, { ...ids, part, amountCents: input.amountCents });
        const made = {
          sessionId: session.id,
          paymentIntentId: undefined,
          holdKind: "link" as const,
          url: session.url,
          expiresAt: new Date(session.expiresAt * 1000),
        };
        return { reuse: undefined, made, holdId, replaced: replaced?.id };
      }
      let pi;
      try {
        pi = await deps.stripe.createLinkIntent({
          amountCents: input.amountCents,
          capture: holdKind === "link" ? "automatic" : "manual",
          metadata: { purpose: "order_link", ...ids, part },
          transferGroup: input.refId,
          // The capture mode is in the key: a retry across the 5-day line asks for a new one.
          idempotencyKey: `wallet:link-pi:${holdId}:${holdKind}`,
        });
      } catch (error) {
        stripeRefusal(error, "CONFLICT");
      }
      // A failure here leaves an unconfirmed PaymentIntent nobody can pay (its secret is never
      // handed out without a link row); a retry under the same key finds the same one.
      const link = await payLink(holdId);
      minted = { holdId, url: link.url };
      const made = {
        sessionId: undefined,
        paymentIntentId: pi.id,
        holdKind,
        url: undefined,
        expiresAt: link.expiresAt,
      };
      return { reuse: undefined, made, holdId, replaced: replaced?.id };
    },
    work: async (tx, p) => {
      const expiresAt = (p.reuse ?? p.made).expiresAt.toISOString();
      if (p.reuse !== undefined)
        return p.reuse.url === undefined
          ? { expiresAt, holdId: p.reuse.holdId }
          : { url: p.reuse.url, expiresAt };
      const made = p.made;
      if (p.replaced !== undefined) await tx.closeLink(p.replaced, "expired");
      await tx.insertLink({
        id: await stableId(`linkrow:${made.sessionId ?? made.paymentIntentId}`),
        holdId: p.holdId,
        userId: input.userId,
        refType: input.refType,
        refId: input.refId,
        part,
        amountCents: input.amountCents,
        sessionId: made.sessionId,
        paymentIntentId: made.paymentIntentId,
        holdKind: made.holdKind,
        failedAttempts: 0,
        summaryHash: input.summaryHash,
        url: made.url,
        status: "open",
        expiresAt: made.expiresAt,
        createdAt: new Date(deps.now()),
      });
      return made.url === undefined
        ? { expiresAt, holdId: p.holdId }
        : { url: made.url, expiresAt };
    },
  });
  if (answer.url !== undefined) return { url: answer.url, expiresAt: answer.expiresAt };
  const holdId = answer.holdId;
  if (holdId === undefined) throw new Error("a keyed link answer without its hold id");
  const url = minted?.holdId === holdId ? minted.url : (await payLink(holdId)).url;
  return { url, expiresAt: answer.expiresAt };
}

/** The ref's latest link of each part but `except`, one query at a time on the transaction. */
async function linksOf(tx: Tx, refType: RefType, refId: string, except?: Part) {
  const links: (LinkRow | undefined)[] = [];
  for (const part of PARTS) if (part !== except) links.push(await tx.linkFor(refType, refId, part));
  return links;
}

/** The ref's latest link of any part (the pay page names the ref, not the part). */
async function latestLink(deps: Deps, refType: RefType, refId: string) {
  return deps.store.tx(SYSTEM, async (tx: Tx) => {
    const all = await linksOf(tx, refType, refId);
    return all
      .filter((l): l is LinkRow => l !== undefined)
      .sort((a, b) => +b.createdAt - +a.createdAt)[0];
  });
}

/**
 * The pay page (api-gateway resolved the `pay_link` token and passes its user and ref, D-021):
 * the Checkout URL for this user's payment of that ref; a fresh session when the old one expired.
 * Only a Checkout link: a link on our page (D-152) is NOT_FOUND here (getPaymentSession serves it).
 */
export async function getCheckoutUrl(
  deps: Deps,
  input: { userId: string; refType: RefType; refId: string; idempotencyKey: string },
) {
  return keyedWrite(deps, {
    method: "getCheckoutUrl",
    input: { ...input },
    prepare: async () => {
      const link = await latestLink(deps, input.refType, input.refId);
      if (link?.sessionId === undefined) throw refuse("NOT_FOUND");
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
 * The pay page's card form (D-152; api-gateway resolved the `pay_link` token, D-021): the
 * PaymentIntent's client secret for this user's open link on that ref, read from Stripe on every
 * call and never stored or logged. NOT_FOUND: no link on our page for the ref (the page falls back
 * to getCheckoutUrl); CONFLICT: already paid or authorised; LINK_EXPIRED: past its 30 minutes, or
 * closed (a new amount, declines, a freeze's sweep): ask Dovo for a new link.
 */
export async function getPaymentSession(
  deps: Deps,
  input: { userId: string; refType: RefType; refId: string },
) {
  const link = await latestLink(deps, input.refType, input.refId);
  if (link?.paymentIntentId === undefined) throw refuse("NOT_FOUND");
  if (link.userId !== input.userId) throw refuse("FORBIDDEN");
  if (link.status === "paid") throw refuse("CONFLICT");
  if (link.status === "expired" || +link.expiresAt <= deps.now()) throw refuse("LINK_EXPIRED");
  let pi;
  try {
    pi = await deps.stripe.readLinkIntent(link.paymentIntentId);
  } catch (error) {
    stripeRefusal(error, "CONFLICT");
  }
  if (pi.status === "canceled") throw refuse("LINK_EXPIRED");
  // Paid or authorised, its webhook not handled yet: the page waits for the order's status.
  if (!AWAITING_CARD.has(pi.status)) throw refuse("CONFLICT");
  // Never hand out a secret for anything but this link's own amount.
  if (pi.amountCents !== link.amountCents || pi.currency !== "cad" || pi.holdId !== link.holdId)
    throw refuse("CONFLICT");
  return {
    clientSecret: pi.clientSecret,
    amountCents: link.amountCents,
    expiresAt: link.expiresAt.toISOString(),
  };
}

/**
 * A verified payment on one of our links (src/webhook.ts): a Checkout session paid
 * (`checkout.session.completed`), or a link PaymentIntent authorised or paid on our page and
 * re-read from Stripe (D-152). It becomes the link's hold and order-booking hears
 * `payment.succeeded`. No PIN approval: paying is the customer's YES on our summary page (§8).
 * Money paid at once (`link`) sits in `user_hold` (stripe_clearing → user_hold); an authorisation
 * (`link_auth`) posts nothing until the charge. Any payment that cannot be held goes back
 * (src/webhook.ts, `paymentFate`).
 */
export async function linkPaid(
  tx: Tx,
  deps: Deps,
  event: {
    sessionId?: string | undefined;
    paymentIntentId: string;
    amountCents: number;
    authorisedAt?: number | undefined;
  },
  correlationId: string,
): Promise<"held" | "ignored"> {
  const link =
    event.sessionId === undefined
      ? await tx.linkByPaymentIntent(event.paymentIntentId)
      : await tx.linkBySession(event.sessionId);
  if (link === undefined) return "ignored";
  const decided = await fate(tx, link, event);
  // Decided "hold" outside, "send_back" now (a second payment or a hold landed meanwhile): the
  // transaction must not record the event as handled, so Stripe redelivers it and the webhook
  // sends the money back then (review Medium 5).
  if (decided === "send_back") throw new SendBackLater();
  if (decided !== "hold") return "ignored";
  const now = new Date(deps.now());
  // Closed meanwhile (a new amount, the sweep, declines): its PaymentIntent is being cancelled,
  // so the payment goes back on redelivery (review H1).
  if (!(await tx.closeLink(link.id, "paid"))) throw new SendBackLater();
  const row: HoldRow = {
    id: link.holdId,
    userId: link.userId,
    refType: link.refType,
    refId: link.refId,
    part: link.part,
    kind: link.holdKind,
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
  };
  if (link.holdKind === "link_auth")
    row.captureBefore = new Date((event.authorisedAt ?? +now) + AUTH_WINDOW_MS);
  await tx.insertHold(row);
  if (link.holdKind === "link") {
    await tx.post({
      id: await stableId(`tx:linkpaid:${link.holdId}`),
      kind: "link_paid",
      refType: link.refType,
      refId: link.refId,
      entryKey: `link_paid:${link.refType}:${link.refId}:${link.part}:${link.holdId}`,
      lines: linkPaidLines(link.holdId, link.amountCents),
      createdAt: now,
    });
  }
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

/** The link closes and order-booking hears `payment.failed`. */
async function closeFailed(
  tx: Tx,
  deps: Deps,
  link: LinkRow,
  reasonCode: string,
  correlationId: string,
) {
  await tx.saveLinkStatus(link.id, "expired");
  await emit(tx, deps.now, walletPaymentsEvents["payment.failed"], {
    data: {
      userId: link.userId,
      refType: link.refType,
      refId: link.refId,
      amountCents: link.amountCents,
      method: "link",
      reasonCode,
    },
    correlationId,
    idempotencyKey: `payment.failed:${link.id}`,
  });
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
  await closeFailed(tx, deps, link, "async_payment_failed", correlationId);
  return "failed";
}

/**
 * `payment_intent.payment_failed` on a link (D-152): each decline counts; at LINK_MAX_FAILURES
 * the webhook has already cancelled the PaymentIntent at Stripe (card testing), and the link
 * closes with `payment.failed`.
 */
export async function linkDeclined(
  tx: Tx,
  deps: Deps,
  paymentIntentId: string,
  correlationId: string,
): Promise<"counted" | "cancelled" | "ignored"> {
  const link = await tx.linkByPaymentIntent(paymentIntentId);
  if (link?.status !== "open") return "ignored";
  // Counted under the row's lock, only while open: concurrent declines each see the true count.
  const count = await tx.countLinkFailure(link.id);
  if (count === undefined) return "ignored";
  if (count < LINK_MAX_FAILURES) return "counted";
  await closeFailed(tx, deps, link, "too_many_declines", correlationId);
  return "cancelled";
}

/**
 * What a payment on one of our links becomes: its hold; nothing (`same`: the payment already
 * held, Stripe telling us again); or `send_back`: the link is no longer open (replaced, expired),
 * the part is already paid another way, Stripe's amount is not the link's, or (a PaymentIntent on
 * our page) it was authorised after the link expired.
 */
async function fate(
  tx: Tx,
  link: LinkRow,
  event: { paymentIntentId: string; amountCents: number; authorisedAt?: number | undefined },
): Promise<Fate> {
  const holds = (await tx.holdsFor(link.refType, link.refId)).filter((h) => h.part === link.part);
  if (holds.some((h) => h.stripePaymentIntentId === event.paymentIntentId)) return "same";
  if (link.status !== "open" || event.amountCents !== link.amountCents) return "send_back";
  if (
    link.paymentIntentId !== undefined &&
    (event.authorisedAt === undefined || event.authorisedAt > +link.expiresAt)
  )
    return "send_back";
  return holds.some((h) => h.status !== "released") ? "send_back" : "hold";
}

/**
 * Asked by the webhook before its transaction: a payment that must go back to the card. Such
 * money is never kept; it is refunded (or, an authorisation, voided) at once and logged for
 * finance (the payment and its reversal both stay out of the ledger;
 * docs/overnight/step-12-decisions.md). Unknown sessions and PaymentIntents are not ours.
 */
export async function paymentFate(
  deps: Deps,
  event: {
    sessionId?: string | undefined;
    paymentIntentId: string;
    amountCents: number;
    authorisedAt?: number | undefined;
  },
): Promise<Fate | "unknown"> {
  return deps.store.tx(SYSTEM, async (tx) => {
    const link =
      event.sessionId === undefined
        ? await tx.linkByPaymentIntent(event.paymentIntentId)
        : await tx.linkBySession(event.sessionId);
    return link === undefined ? "unknown" : fate(tx, link, event);
  });
}

/**
 * What a link's PaymentIntent, as Stripe has it now, says was paid (D-152), for the webhook and the
 * sweep alike. Nothing unless Stripe's status is the one the link's hold kind is paid with
 * (`requires_capture` for an authorisation, `succeeded` for a payment charged at once): a stale
 * state (captured or cancelled since) or one still in progress. The payment's amount is the link's
 * only when Stripe's amount, what it holds or received, the currency and the hold id are all the
 * link's own and nothing of it was refunded; otherwise -1, which `fate` sends back (unless it is
 * held already). A refund leaves a PaymentIntent `succeeded` at Stripe, so a payment already sent
 * back (or refunded in the dashboard) reads as paid: without that last check a later run could
 * hold money that went back (review M2, L1).
 */
export function paymentOnIntent(
  link: LinkRow,
  pi: LinkIntent,
): { paymentIntentId: string; amountCents: number; authorisedAt: number | undefined } | undefined {
  const authorisation = link.holdKind === "link_auth";
  if (pi.status !== (authorisation ? "requires_capture" : "succeeded")) return undefined;
  const amount = authorisation ? pi.amountCapturableCents : pi.amountReceivedCents;
  const ok =
    pi.amountCents === link.amountCents &&
    amount === link.amountCents &&
    pi.amountRefundedCents === 0 &&
    pi.currency === "cad" &&
    pi.holdId === link.holdId;
  return {
    paymentIntentId: pi.id,
    amountCents: ok ? link.amountCents : -1,
    authorisedAt: pi.authorisedAt,
  };
}

/**
 * A link's payment that cannot be held goes back to the card: an authorisation is voided, a payment
 * charged at once refunded, what is left of it (`pi` as just read from Stripe). The webhook and the
 * sweep send the same request under the same key, so whichever comes second within Stripe's 24
 * hours is Stripe's answer to the first. Nothing left to refund (the charge shows it refunded) sends
 * nothing; Stripe's `charge_already_refunded` (a refund landed after our read) counts as done: the
 * money is back either way, and a send-back never fails, nor answers 500 for days, over it (M2).
 */
export async function sendBackLinkPayment(deps: Deps, link: LinkRow, pi: LinkIntent) {
  const idempotencyKey = `wallet:send-back:${pi.id}`;
  if (link.holdKind === "link_auth") {
    await deps.stripe.cancelPaymentIntent(pi.id, idempotencyKey);
    return;
  }
  const left = pi.amountReceivedCents - pi.amountRefundedCents;
  if (left <= 0) return;
  try {
    await deps.stripe.createRefund({
      paymentIntentId: pi.id,
      amountCents: left,
      idempotencyKey,
      refundId: link.holdId,
    });
  } catch (error) {
    if (error instanceof StripeError && error.stripeCode === "charge_already_refunded") return;
    throw error;
  }
}

/**
 * The sweep's reconcile step: a link past its expiry whose payment Stripe shows authorised or paid
 * but whose webhook never came (an endpoint missing the event; the D-152 reviews), settled from
 * Stripe's own answer exactly as its webhook would: held when it is the link's payment, made in
 * time and the only one (`linkPaid`: one hold, `payment.succeeded` and `hold.created` once), else
 * sent back (`fate`). The webhook landing later finds the hold (`same`) or sends back under the same
 * key. A link closed or held meanwhile makes the hold's transaction refuse (`SendBackLater`): the
 * fate is read again at once, so an authorisation whose link a freeze or a new amount closed is
 * voided now rather than left to a webhook that may never come.
 */
async function settleLinkPayment(
  deps: Deps,
  link: LinkRow,
  pi: LinkIntent,
  correlationId: string,
): Promise<"held" | "sent_back" | "same" | "waiting"> {
  const paid = paymentOnIntent(link, pi);
  if (paid === undefined) return "waiting";
  for (let tries = 0; tries < 2; tries += 1) {
    const decided = await paymentFate(deps, paid);
    if (decided === "same") return "same";
    if (decided === "unknown") return "waiting";
    if (decided === "send_back") {
      // Sent back right after the fate was read (nothing awaited between), then closed here: a
      // close first would leave a failed refund never retried (the sweep reads open links only).
      // The one reversible reason to send back is another live hold on the part (the customer paid
      // twice); if that hold is released while this Stripe call is in flight and the webhook holds
      // this payment in the same moment, the hold rests on money sent back. No read before the call
      // can rule that out (review L2); closing it needs the hold and the send-back serialised.
      await sendBackLinkPayment(deps, link, pi);
      await deps.store.tx(SYSTEM, (tx) => tx.closeLink(link.id, "expired"), "write");
      return "sent_back";
    }
    try {
      const out = await deps.store.tx(
        SYSTEM,
        (tx) => linkPaid(tx, deps, paid, correlationId),
        "write",
      );
      return out === "held" ? "held" : "same";
    } catch (error) {
      if (!(error instanceof SendBackLater)) throw error;
    }
  }
  return "waiting";
}

const MINUTE = 60_000;
/** Links past their expiry that one run of the sweep asks Stripe about (D-152). */
export const SWEEP_BATCH = 50;
/**
 * Links one run reads from the database, to pick those whose minute it is. Past it, each run still
 * starts at another point of them.
 */
const SWEEP_PAGE = 1000;
/**
 * A link the sweep still fails to settle this many minutes after its expiry is logged at error, not
 * warn (review L5): about 60 runs, so a passing Stripe or database blip stays a warning. From then
 * on it is read every SWEEP_LATE_EVERY minutes, not every minute (D-243): 96 reads a day, not 1,440.
 * An authorisation lapses 7 days after it was made, so one that must go back still has about 670
 * tries, and a payment that lands late is held at its next read: within 15 minutes, and 15 more for
 * each of its runs that is missed or stops before reaching it.
 */
const SWEEP_OVERDUE = 60;
const SWEEP_LATE_EVERY = 15;

/** Whole minutes of the cron's since the link expired. */
const minutesPast = (link: LinkRow, at: number) =>
  Math.floor(at / MINUTE) - Math.floor(+link.expiresAt / MINUTE);
/** Nothing is stored: a late link's minutes follow from its own expiry, the first at once. */
const itsMinute = (link: LinkRow, at: number) => {
  const late = minutesPast(link, at) - SWEEP_OVERDUE;
  return late <= 0 || (late - 1) % SWEEP_LATE_EVERY === 0;
};

/**
 * The every-minute sweep (D-152) at `at`, the cron's scheduled minute: open links on our page past
 * their expiry, each read every minute for its first hour and every 15 minutes after it
 * (`itsMinute`, D-243), at most SWEEP_BATCH a run. Stripe is read first:
 * - awaiting a card (3-D Secure included) or already cancelled: closed here first (an
 *   authorisation that lands after goes back, `fate`), then cancelled at Stripe;
 * - authorised or paid: its webhook should have settled it, and has not (it is late or missing:
 *   an endpoint without the event), so it is settled here from Stripe's own answer as its webhook
 *   would (`settleLinkPayment`), and logged for ops at error level;
 * - anything else (still processing, captured outside the wallet): left as it is and logged.
 * Each run starts at another point of the links (a point in their ids, which are hashes and so
 * spread evenly, moved every minute), then wraps round: links it cannot settle yet never hold back
 * the ones after them, as the 50 oldest did when the sweep always read those (D-152 reviews); one
 * waiting for its minute takes none of the run's places. An authorisation is never cancelled here
 * unless it cannot be held: Stripe would void it under its confirmed order (review H1). Stripe
 * unreachable stops the run. Returns how many links it settled.
 */
export async function sweepLinks(deps: Deps, correlationId: string, at: number): Promise<number> {
  const log = deps.logger(correlationId);
  const from = await stableId(`link-sweep:${String(Math.floor(at / MINUTE))}`);
  const expired = await deps.store.tx(SYSTEM, (tx) =>
    tx.expiredIntentLinks(new Date(at), from, SWEEP_PAGE),
  );
  const due = expired.filter((link) => itsMinute(link, at)).slice(0, SWEEP_BATCH);
  let settled = 0;
  for (const link of due) {
    const pi = link.paymentIntentId ?? "";
    try {
      const intent = await deps.stripe.readLinkIntent(pi);
      if (intent.status === "canceled" || AWAITING_CARD.has(intent.status)) {
        // Closed here first: an authorisation that lands after goes back (`fate`).
        if (!(await deps.store.tx(SYSTEM, (tx) => tx.closeLink(link.id, "expired"), "write")))
          continue;
        if (intent.status !== "canceled")
          await deps.stripe.cancelPaymentIntent(pi, `wallet:link-expire:${link.holdId}`);
        settled += 1;
        continue;
      }
      const outcome = await settleLinkPayment(deps, link, intent, correlationId);
      if (outcome === "waiting") {
        // Still processing, or captured outside the wallet: finance and ops look.
        log.error("link sweep waits", { status: intent.status });
        continue;
      }
      if (outcome === "same") continue;
      if (outcome === "sent_back") log.error("payment sent back", { reason: "not_holdable" });
      // Its webhook never came: the endpoint may be missing the event (D-152 rollout).
      log.error("link settled by the sweep", { outcome, reason: "webhook_missing" });
      settled += 1;
    } catch (error) {
      // A passing failure is a warning; a link still not settled an hour past its expiry is an
      // error for ops (review L5).
      const fields = { failure: error instanceof StripeError ? error.failure : "other" };
      if (minutesPast(link, at) > SWEEP_OVERDUE) log.error("link sweep skipped one", fields);
      else log.warn("link sweep skipped one", fields);
      // Another request holds this link's Stripe key right now (Stripe's 409, `idempotency_key_in_use`:
      // a webhook or an overlapping run on the same link): skip it this run, Stripe is not down
      // (review L3). Stripe down: stop here, the outbox publisher runs after the sweep (security
      // review L1).
      if (
        error instanceof StripeError &&
        error.failure === "unavailable" &&
        error.stripeCode !== "idempotency_key_in_use"
      )
        break;
    }
  }
  return settled;
}

/**
 * A freeze (`security.block_set`, kind `frozen`, on a user; D-152, the owner 2026-12-05): the
 * customer's links on our page that are not paid and still within their 30 minutes are closed here
 * first, then their PaymentIntents cancelled at Stripe if still waiting for a card (one already
 * authorised goes back through its webhook: its link is closed). The event is recorded only after
 * Stripe answered, so a failure is redelivered and a link closed by the first try is cancelled then.
 * Any other block changes nothing here.
 */
export async function freezeLinks(
  deps: Deps,
  event: {
    id: string;
    occurredAt: string;
    data: { subjectType: string; subjectId: string; kind: string };
  },
): Promise<"processed" | "duplicate" | "ignored"> {
  const { subjectType, subjectId, kind } = event.data;
  if (kind !== "frozen" || subjectType !== "user") return "ignored";
  const links = await deps.store.tx(
    SYSTEM,
    async (tx) => {
      // Only links made by the freeze: a redelivery or a replay later never closes a link the
      // customer opened after it (pay by link works while Frozen; security review M1).
      const live = await tx.liveIntentLinks(
        subjectId,
        new Date(deps.now()),
        new Date(event.occurredAt),
      );
      for (const link of live) await tx.closeLink(link.id, "expired");
      return live;
    },
    "write",
  );
  // Every link is tried; one failing at Stripe never holds the others back (review M4).
  let failed: Error | undefined;
  for (const link of links) {
    try {
      const pi = await deps.stripe.readLinkIntent(link.paymentIntentId ?? "");
      if (AWAITING_CARD.has(pi.status))
        await deps.stripe.cancelPaymentIntent(pi.id, `wallet:link-freeze:${link.holdId}`);
    } catch (error) {
      failed ??= error instanceof Error ? error : new Error("freeze cancel failed");
    }
  }
  if (failed !== undefined) throw failed;
  return deps.store.tx(
    SYSTEM,
    async (tx) => ((await tx.recordEvent(event.id)) ? "processed" : "duplicate"),
    "write",
  );
}
