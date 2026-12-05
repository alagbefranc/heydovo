import { z } from "zod";

import { walletPaymentsEvents } from "@heydovo/contracts";

import { disputeClosed, DisputeNotOpenYet, disputeOpened } from "./chargebacks";
import { emit, stableId, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import {
  AWAITING_CARD,
  linkDeclined,
  linkFailed,
  linkPaid,
  paymentFate,
  SendBackLater,
} from "./links";
import { StripeId } from "./stripe";
import type { LinkIntent } from "./stripe";
import { verifyStripeSignature } from "./stripe-signature";

/**
 * The Stripe webhook (POST /webhooks/stripe), this service's one public door (docs/THREAT_MODEL.md).
 * Trusted only after the `Stripe-Signature` check with either endpoint's secret (platform or
 * Connect) and a timestamp within 5 minutes; deduplicated by Stripe's event id in the same
 * transaction as its effects, so a redelivery does nothing twice. Test-mode events only outside
 * production, live ones only in production. Unknown types are acknowledged and ignored. An event
 * never moves money on its own beyond what it reports (a payment made, a dispute opened).
 */

const MAX_BODY_BYTES = 256 * 1024;

const Event = z.object({
  id: StripeId("evt"),
  type: z.string().max(100),
  livemode: z.boolean(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});

const SessionCompleted = z.object({
  id: StripeId("cs"),
  payment_status: z.string(),
  payment_intent: StripeId("pi"),
  amount_total: z.int().min(1),
  currency: z.literal("cad"),
});
const SessionExpired = z.object({ id: StripeId("cs") });
/** A link PaymentIntent's event (D-152): only ours (`purpose: order_link`) is read further. */
const LinkIntentEvent = z.object({
  id: StripeId("pi"),
  metadata: z.object({ purpose: z.literal("order_link") }),
});
/** The PaymentIntent event a link's payment arrives with, by what the link's hold will be. */
const PAID_EVENT = {
  "payment_intent.amount_capturable_updated": { kind: "link_auth", status: "requires_capture" },
  "payment_intent.succeeded": { kind: "link", status: "succeeded" },
} as const;
const isPaidEvent = (type: string): type is keyof typeof PAID_EVENT =>
  Object.hasOwn(PAID_EVENT, type);
const SetupSucceeded = z.object({ customer: StripeId("cus"), payment_method: StripeId("pm") });
/** Stripe names disputes `du_` (its test mode, 2026-12-04) and `dp_` (older ones): both. */
const DisputeId = StripeId("du", "dp");
const DisputeOpened = z.object({
  id: DisputeId,
  payment_intent: StripeId("pi"),
  amount: z.int().min(1),
  currency: z.literal("cad"),
  evidence_details: z.object({ due_by: z.int() }),
});
const DisputeClosed = z.object({
  id: DisputeId,
  status: z.string().max(40),
  payment_intent: StripeId("pi").nullable().optional(),
});
/** A bank account or card a connected account is paid to (Connect's external account events). */
const ExternalAccount = z.object({ account: StripeId("acct") });
const EXTERNAL_ACCOUNT_EVENTS = new Set([
  "account.external_account.created",
  "account.external_account.updated",
  "account.external_account.deleted",
]);

async function readCapped(request: Request): Promise<Uint8Array | undefined> {
  if (request.body === null) return new Uint8Array();
  const reader = (request.body as ReadableStream<Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    parts.push(value);
  }
  const raw = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    raw.set(part, at);
    at += part.byteLength;
  }
  return raw;
}

export interface WebhookSecrets {
  platform: string;
  connect: string;
}

/** Answers Stripe: 200 when handled or ignored, 400 for a bad signature, 500 to be retried. */
export async function handleStripeWebhook(
  deps: Deps,
  secrets: WebhookSecrets,
  request: Request,
  correlationId: string,
): Promise<{ status: number; outcome: string }> {
  const log = deps.logger(correlationId);
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY_BYTES)
    return { status: 413, outcome: "too_large" };
  const raw = await readCapped(request);
  if (raw === undefined) return { status: 413, outcome: "too_large" };
  const signed = await verifyStripeSignature({
    header: request.headers.get("stripe-signature"),
    raw,
    secrets: [secrets.platform, secrets.connect],
    now: deps.now(),
  });
  if (!signed) {
    log.warn("stripe webhook refused", { reason: "signature" });
    return { status: 400, outcome: "bad_signature" };
  }
  let parsed;
  try {
    parsed = Event.safeParse(JSON.parse(new TextDecoder().decode(raw)));
  } catch {
    return { status: 400, outcome: "malformed" };
  }
  if (!parsed.success) return { status: 400, outcome: "malformed" };
  const event = parsed.data;
  if (event.livemode !== deps.livemode) {
    log.warn("stripe webhook ignored", { reason: "livemode", type: event.type });
    return { status: 200, outcome: "wrong_mode" };
  }

  // The one Stripe read some events need, before the transaction (never inside one).
  let card: Awaited<ReturnType<Deps["stripe"]["getPaymentMethod"]>> | undefined;
  if (event.type === "setup_intent.succeeded") {
    const s = SetupSucceeded.safeParse(event.data.object);
    if (!s.success) return { status: 200, outcome: "ignored" };
    try {
      card = await deps.stripe.getPaymentMethod(s.data.payment_method);
    } catch {
      return { status: 500, outcome: "retry" };
    }
    if (card.customerId !== s.data.customer) return { status: 200, outcome: "ignored" };
  }
  // A payment on our link that cannot be held goes straight back to the card, never kept.
  let sentBack = false;
  // A link PaymentIntent (D-152): re-read from Stripe, checked against the link, before anything.
  let intent: { pi: LinkIntent; ok: boolean } | undefined;
  const linkIntent = event.type.startsWith("payment_intent.")
    ? LinkIntentEvent.safeParse(event.data.object)
    : undefined;
  if (linkIntent?.success === true && isPaidEvent(event.type)) {
    const expected = PAID_EVENT[event.type];
    const link = await deps.store.tx(SYSTEM, (tx) => tx.linkByPaymentIntent(linkIntent.data.id));
    if (link?.holdKind === expected.kind) {
      let pi: LinkIntent;
      try {
        pi = await deps.stripe.readLinkIntent(link.paymentIntentId ?? "");
      } catch {
        return { status: 500, outcome: "retry" };
      }
      // Stale (an authorisation since captured or cancelled): nothing to do.
      if (pi.status === expected.status) {
        const amount =
          expected.kind === "link_auth" ? pi.amountCapturableCents : pi.amountReceivedCents;
        const ok =
          pi.amountCents === link.amountCents &&
          amount === link.amountCents &&
          pi.currency === "cad" &&
          pi.holdId === link.holdId;
        intent = { pi, ok };
        const paid = {
          paymentIntentId: pi.id,
          amountCents: ok ? link.amountCents : -1,
          authorisedAt: pi.authorisedAt,
        };
        if ((await paymentFate(deps, paid)) === "send_back") {
          try {
            if (expected.kind === "link_auth") {
              await deps.stripe.cancelPaymentIntent(pi.id, `wallet:send-back:${pi.id}`);
            } else {
              await deps.stripe.createRefund({
                paymentIntentId: pi.id,
                amountCents: pi.amountReceivedCents,
                idempotencyKey: `wallet:send-back:${pi.id}`,
                refundId: event.id,
              });
            }
          } catch {
            return { status: 500, outcome: "retry" };
          }
          log.error("payment sent back", { reason: "not_holdable", type: event.type });
          sentBack = true;
        }
      }
    }
  }
  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    const s = SessionCompleted.safeParse(event.data.object);
    if (s.success && s.data.payment_status === "paid") {
      const paid = {
        sessionId: s.data.id,
        paymentIntentId: s.data.payment_intent,
        amountCents: s.data.amount_total,
      };
      if ((await paymentFate(deps, paid)) === "send_back") {
        try {
          await deps.stripe.createRefund({
            paymentIntentId: paid.paymentIntentId,
            amountCents: paid.amountCents,
            idempotencyKey: `wallet:send-back:${paid.paymentIntentId}`,
            refundId: event.id,
          });
        } catch {
          return { status: 500, outcome: "retry" };
        }
        log.error("payment sent back", { reason: "not_holdable", type: event.type });
        sentBack = true;
      }
    }
  }

  let outcome: string;
  try {
    outcome = await deps.store.tx(
      SYSTEM,
      async (tx) => {
        if (!(await tx.recordStripeEvent(event.id, event.type))) return "duplicate";
        if (sentBack) {
          // Its link is spent: closed, so the sweep does not wait on it (security review M2).
          if (intent !== undefined) {
            const link = await tx.linkByPaymentIntent(intent.pi.id);
            if (link !== undefined) await tx.closeLink(link.id, "expired");
          }
          return "sent_back";
        }
        const o = event.data.object;
        switch (event.type) {
          case "checkout.session.completed":
          case "checkout.session.async_payment_succeeded": {
            const s = SessionCompleted.safeParse(o);
            if (!s.success || s.data.payment_status !== "paid") return "ignored";
            return linkPaid(
              tx,
              deps,
              {
                sessionId: s.data.id,
                paymentIntentId: s.data.payment_intent,
                amountCents: s.data.amount_total,
              },
              correlationId,
            );
          }
          case "payment_intent.amount_capturable_updated":
          case "payment_intent.succeeded": {
            if (intent === undefined) return "ignored";
            return linkPaid(
              tx,
              deps,
              {
                paymentIntentId: intent.pi.id,
                amountCents: intent.ok ? intent.pi.amountCents : -1,
                authorisedAt: intent.pi.authorisedAt,
              },
              correlationId,
            );
          }
          case "payment_intent.payment_failed": {
            if (linkIntent?.success !== true) return "ignored";
            return linkDeclined(tx, deps, linkIntent.data.id, correlationId);
          }
          case "payment_intent.canceled": {
            // Cancelled at Stripe (the sweep, a replaced amount, declines, the dashboard).
            if (linkIntent?.success !== true) return "ignored";
            const link = await tx.linkByPaymentIntent(linkIntent.data.id);
            if (link === undefined || !(await tx.closeLink(link.id, "expired"))) return "ignored";
            return "expired";
          }
          case "checkout.session.expired": {
            const s = SessionExpired.safeParse(o);
            if (!s.success) return "ignored";
            const link = await tx.linkBySession(s.data.id);
            if (link?.status !== "open") return "ignored";
            await tx.saveLinkStatus(link.id, "expired");
            return "expired";
          }
          case "setup_intent.succeeded": {
            if (card?.customerId === undefined) return "ignored";
            const userId = await tx.userByCustomer(card.customerId);
            if (userId === undefined) return "ignored";
            const cards = await tx.cards(userId);
            await tx.insertCard({
              id: await stableId(`card:${card.id}`),
              userId,
              paymentMethodId: card.id,
              brand: card.brand,
              last4: card.last4,
              expMonth: card.expMonth,
              expYear: card.expYear,
              isDefault: cards.length === 0,
              createdAt: new Date(deps.now()),
            });
            return "card_saved";
          }
          case "checkout.session.async_payment_failed": {
            const s = SessionExpired.safeParse(o);
            if (!s.success) return "ignored";
            return linkFailed(tx, deps, s.data.id, correlationId);
          }
          case "charge.dispute.created": {
            const d = DisputeOpened.safeParse(o);
            if (!d.success) {
              // Not one we can book (another currency, a missing field): finance looks at it.
              log.error("stripe dispute unreadable", { type: event.type });
              return "unreadable";
            }
            return disputeOpened(
              tx,
              deps,
              {
                disputeId: d.data.id,
                paymentIntentId: d.data.payment_intent,
                amountCents: d.data.amount,
                dueBy: d.data.evidence_details.due_by,
              },
              correlationId,
            );
          }
          case "charge.dispute.closed": {
            const d = DisputeClosed.safeParse(o);
            if (!d.success) {
              log.error("stripe dispute unreadable", { type: event.type });
              return "unreadable";
            }
            return disputeClosed(
              tx,
              deps,
              {
                disputeId: d.data.id,
                status: d.data.status,
                paymentIntentId: d.data.payment_intent ?? undefined,
              },
              correlationId,
            );
          }
          default: {
            if (!EXTERNAL_ACCOUNT_EVENTS.has(event.type)) return "ignored";
            // The vendor's bank account changed in Stripe's dashboard: the owner is emailed (D-036).
            const a = ExternalAccount.safeParse(o);
            if (!a.success) return "ignored";
            const vendorId = await tx.vendorByConnectAccount(a.data.account);
            if (vendorId === undefined) return "ignored";
            await emit(tx, deps.now, walletPaymentsEvents["payout_account.changed"], {
              data: { vendorId, changedAt: new Date(deps.now()).toISOString() },
              correlationId,
              idempotencyKey: `payout_account.changed:${event.id}`,
            });
            return "payout_account_changed";
          }
        }
      },
      "write",
    );
  } catch (error) {
    // Rolled back, the event unrecorded: Stripe redelivers it (review Medium 5 and 11).
    if (error instanceof SendBackLater || error instanceof DisputeNotOpenYet) {
      log.warn("stripe webhook retried", { type: event.type, reason: error.name });
      return { status: 500, outcome: "retry" };
    }
    throw error;
  }
  // Card testing (D-152): a decline on a closed link (its 5th decline above, under the row's lock,
  // or a close whose cancel at Stripe failed) cancels its PaymentIntent now, and again on a
  // redelivery until Stripe confirms (reviews M1).
  if (linkIntent?.success === true && event.type === "payment_intent.payment_failed") {
    try {
      const link = await deps.store.tx(SYSTEM, (tx) => tx.linkByPaymentIntent(linkIntent.data.id));
      if (link?.status === "expired") {
        const pi = await deps.stripe.readLinkIntent(linkIntent.data.id);
        if (AWAITING_CARD.has(pi.status))
          await deps.stripe.cancelPaymentIntent(pi.id, `wallet:link-cancel:${link.holdId}`);
      }
    } catch {
      return { status: 500, outcome: "retry" };
    }
  }
  log.info("stripe webhook", { type: event.type, outcome });
  return { status: 200, outcome };
}
