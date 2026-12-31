import {
  deliveryServiceEvents,
  orderBookingEvents,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import { ProductOrderRef, SETTINGS_DEFAULTS } from "@heydovo/contracts";
import type { ButtonKind, Locale, TemplateKey } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";

import { clock, dayWord, expiresMinutes, linkUsable } from "./notices";
import { offerIds, offerVars } from "./offers";
import { slotLabel } from "./tools";

/**
 * Proactive status updates (this folder's CLAUDE.md, "Proactive updates"): an order, booking,
 * delivery or refund event becomes one template, with no model call. The order or booking is found
 * by its route (src/db.ts: recorded when our code texted its secure link or the customer asked
 * about it), so an event never names the number. Pure: the facts an event lacks (the store's name,
 * an arrival time) come from order-booking's `getStatus`, read by the caller; a pick-up's link is
 * our `track` link from order-booking's `getTrackLink` (D-153), made by the caller.
 * Times are relative ("in about 20 min"), except a booking's slot: shown in the customer's time
 * zone, which this conversation kept with the booking when it texted the link (state `refs`).
 */

export const UPDATE_EVENTS = {
  "order.confirmed": orderBookingEvents["order.confirmed"],
  "order.accepted": orderBookingEvents["order.accepted"],
  "order.ready": orderBookingEvents["order.ready"],
  "order.delivered": orderBookingEvents["order.delivered"],
  "order.cancelled": orderBookingEvents["order.cancelled"],
  "booking.confirmed": orderBookingEvents["booking.confirmed"],
  "booking.on_the_way": orderBookingEvents["booking.on_the_way"],
  "booking.final_quote_sent": orderBookingEvents["booking.final_quote_sent"],
  "booking.final_quote_answered": orderBookingEvents["booking.final_quote_answered"],
  "delivery.no_courier": orderBookingEvents["delivery.no_courier"],
  "delivery.picked_up": deliveryServiceEvents["delivery.picked_up"],
  "refund.issued": walletPaymentsEvents["refund.issued"],
  "payment.failed": walletPaymentsEvents["payment.failed"],
} as const;

export type UpdateType = keyof typeof UPDATE_EVENTS;

export const isUpdateType = (type: unknown): type is UpdateType =>
  typeof type === "string" && Object.hasOwn(UPDATE_EVENTS, type);

/** What an update needs from the event: which order or booking, and the event's own facts. */
export interface UpdateEvent {
  id: string;
  type: UpdateType;
  correlationId: string;
  /** When the producer wrote it: a PIN or payment event over 30 minutes old is not sent (D-158 item 4). */
  occurredAt: string;
  refId: string;
  data: Record<string, unknown>;
}

/** The event checked against its contract, with the id of the order or booking it is about. */
export function parseUpdate(body: unknown): UpdateEvent | { invalid: string[] } | undefined {
  const type = (body as { type?: unknown } | null)?.type;
  if (!isUpdateType(type)) return undefined;
  const parsed = parseEvent(UPDATE_EVENTS[type] as never, body);
  if (!parsed.ok) return { invalid: parsed.fields };
  const event = parsed.event as unknown as {
    id: string;
    correlationId: string;
    occurredAt: string;
    data: Record<string, unknown>;
  };
  const d = event.data;
  const refId = (d["orderId"] ?? d["bookingId"] ?? d["refId"]) as string;
  return {
    id: event.id,
    type,
    correlationId: event.correlationId,
    occurredAt: event.occurredAt,
    refId,
    data: d,
  };
}

/** order-booking's `getStatus(refId)`, the parts an update reads. */
export interface StatusFacts {
  vendorName: string;
  /** The order's status now: `payment.failed` is told only once order-booking failed it. */
  status?: string;
  fulfilment?: "delivery" | "pickup";
  etaAt?: string;
  /** Our short `track` link (order-booking's getTrackLink, D-153), never the courier's URL. */
  trackUrl?: string;
  /** A booking's service and the customer's time zone, kept by this conversation when it sent the link. */
  service?: string;
  zone?: string;
  /** getStatus's `booking.finalQuote` (D-187 item 1): the price the pro sent, and where it stands. */
  finalQuote?: {
    totals: {
      itemsSubtotalCents: number;
      taxCents: number;
      deliveryFeeCents: number;
      serviceFeeCents: number;
      totalCents: number;
    };
    approvedCents: number;
    state: string;
    revision: number;
  };
  /** Where a pickup is collected and that place's time zone (vendor-service's getPickupLocation). */
  pickup?: { address: string; zone: string };
  /** order-booking's `getFinalQuoteLink` (D-184): the final-price page or the difference's pay link. */
  finalLink?: { url: string; expiresAt: string };
}

export interface Update {
  key: TemplateKey;
  vars: Record<string, unknown>;
  /** The ids of its buttons, where our code reads their taps. */
  buttons?: Partial<Record<ButtonKind, string>>;
}

const minutesUntil = (at: string | undefined, now: number): number | undefined => {
  if (at === undefined) return undefined;
  const minutes = Math.round((Date.parse(at) - now) / 60_000);
  return Number.isFinite(minutes) ? Math.max(1, minutes) : undefined;
};

/** "in about 20 min" / "dans environ 20 min"; past two hours, nothing (no time zone to say "by 9 pm"). */
export function relativeWhen(at: string | undefined, now: number, locale: Locale) {
  const minutes = minutesUntil(at, now);
  if (minutes === undefined || minutes > 120) return undefined;
  return locale === "fr"
    ? `dans environ ${String(minutes)} min`
    : `in about ${String(minutes)} min`;
}

/**
 * How long the store keeps a pickup: order-booking ends the order (UNCLAIMED) this long after the
 * event's `readyAt` (its src/jobs.ts reads the same contract default).
 */
const PICKUP_HOLD_MS = SETTINGS_DEFAULTS.pickupHoldMinutes * 60_000;

/**
 * When an `order.ready` text's hold ends, or undefined when that text must not go (D-250): a
 * delivery order (its driver's pick-up is told instead, `delivery.picked_up`), an event with no
 * code, an order no longer waiting at the counter (collected, cancelled, ended), or a hold already
 * over. So an event that arrives late says nothing.
 */
export function readyHoldEnd(
  event: UpdateEvent,
  facts: StatusFacts | undefined,
  now: number,
): string | undefined {
  const d = event.data;
  if (event.type !== "order.ready" || d["fulfilment"] !== "pickup") return undefined;
  if (d["pickupCode"] === undefined || facts?.status !== "READY_FOR_PICKUP") return undefined;
  const end = Date.parse(d["readyAt"] as string) + PICKUP_HOLD_MS;
  return end > now ? new Date(end).toISOString() : undefined;
}

/**
 * The end of a pickup's hold in the store's own time, as `order.ready_pickup` reads it after "by" /
 * "avant": "8:30 pm", "20 h 30"; after midnight with its day ("1:30 am tomorrow", "demain, 1 h 30").
 */
export function holdLabel(iso: string, zone: string, locale: Locale, now: number): string {
  const time = clock(iso, zone, locale).replace(/ ([ap])\.m\./u, " $1m");
  const day = dayWord(iso, zone, locale, now);
  if (day === undefined) return time;
  return locale === "fr" ? `${day}, ${time}` : `${time} ${day}`;
}

const pickupEta = (event: UpdateEvent, facts: StatusFacts | undefined) =>
  (event.data["etaAt"] as string | undefined) ?? facts?.etaAt;

/**
 * The secure link an update needs, asked for only when its text would go (D-153, D-188): our
 * `track` link for a pick-up or a pro on the way with an arrival time; the `final_price` page
 * while the pro's price waits; the difference's `pay_link` after a higher price is approved.
 */
export function linkWanted(
  event: UpdateEvent,
  facts: StatusFacts | undefined,
  now: number,
): "track" | "final_price" | "pay_link" | undefined {
  switch (event.type) {
    case "delivery.picked_up":
      return relativeWhen(pickupEta(event, facts), now, "en") === undefined ? undefined : "track";
    case "booking.on_the_way":
      // The arrival time the text reads: the event's own (updateFor below).
      return relativeWhen(event.data["etaAt"] as string | undefined, now, "en") === undefined
        ? undefined
        : "track";
    case "booking.final_quote_sent":
      return facts?.finalQuote?.state === "pending" ? "final_price" : undefined;
    case "booking.final_quote_answered":
      return event.data["answer"] === "approve" && Number(event.data["extraCents"]) > 0
        ? "pay_link"
        : undefined;
    default:
      return undefined;
  }
}

/**
 * The idempotency key of that link's mint: one per event, so a same-key call happens only before
 * its text went out (a same-key call re-mints and kills the URL the customer holds, D-187). A final
 * price's key also names the booking's revision; its one reminder is another event, another key.
 */
export function linkKeyFor(event: UpdateEvent, facts: StatusFacts | undefined): string {
  if (event.type === "booking.final_quote_sent" || event.type === "booking.final_quote_answered") {
    const revision = Number(event.data["revision"] ?? facts?.finalQuote?.revision);
    return `${event.refId}:final:${String(revision)}:${event.id}`;
  }
  return `${event.refId}:track:${event.id}`;
}

/**
 * A failed payment order-booking acts on: an order's own payment link (D-158 item 3). The wallet
 * sends the same event for a booking's link and an over-cap extra's link, which fail no order.
 */
const failsAnOrder = (event: UpdateEvent) =>
  event.type === "payment.failed" &&
  event.data["refType"] === "order" &&
  event.data["method"] === "link";

/**
 * order-booking takes the same `payment.failed` from its own lane and may not have failed the order
 * yet: still AWAITING_PAYMENT means wait (the queue retries, src/index.ts), never "nothing to say".
 */
export const waitsForOrderBooking = (event: UpdateEvent, status: string | undefined) =>
  failsAnOrder(event) && status === "AWAITING_PAYMENT";

/**
 * order-booking's own cancellation reasons (src/vendor.ts, src/jobs.ts, src/events.ts, and the hold
 * deadline's src/deadline.ts, D-165: "not ready in time" for an order accepted and never made ready).
 */
const SYSTEM_REASONS: Record<string, string> = {
  "not accepted in time": "not_accepted",
  "not picked up in time": "unclaimed",
  "delivery failed": "delivery_failed",
  "not ready in time": "not_ready",
};
const DECLINE_REASONS = new Set(["out_of_stock", "too_busy", "closing_soon", "other"]);

function cancelReason(by: unknown, reason: unknown): string | undefined {
  if (by === "user") return "customer";
  if (by === "staff") return "support";
  if (by === "vendor")
    return DECLINE_REASONS.has(String(reason)) ? "vendor_declined" : "vendor_cancelled";
  // Only the list's own reasons: "toString" or "__proto__" is not a reason we can name.
  return Object.hasOwn(SYSTEM_REASONS, String(reason)) ? SYSTEM_REASONS[String(reason)] : undefined;
}

/**
 * The template for one event, or undefined when there is nothing to send: a fact the template needs
 * is missing (no arrival time, no tracking link), the reason is not one we can name, or the event
 * repeats what the customer was already told (a refund that is part of a cancellation).
 */
export function updateFor(
  event: UpdateEvent,
  facts: StatusFacts | undefined,
  ref: string,
  now: number,
  locale: Locale,
): Update | undefined {
  const d = event.data;
  switch (event.type) {
    case "order.confirmed":
      if (facts === undefined) return undefined;
      return {
        key: "order.confirmed",
        vars: { ref, vendorName: facts.vendorName.slice(0, 80), fulfilment: d["fulfilment"] },
      };
    case "order.accepted": {
      const ready = relativeWhen(facts?.etaAt, now, locale);
      if (facts?.fulfilment === undefined || ready === undefined) return undefined;
      return {
        key: "order.accepted",
        vars: {
          ref,
          vendorName: facts.vendorName.slice(0, 80),
          fulfilment: facts.fulfilment,
          ready,
        },
      };
    }
    case "order.ready": {
      const end = readyHoldEnd(event, facts, now);
      const pickup = facts?.pickup;
      if (facts === undefined || end === undefined || pickup === undefined) return undefined;
      return {
        key: "order.ready_pickup",
        vars: {
          ref,
          vendorName: facts.vendorName.slice(0, 80),
          address: pickup.address,
          holdUntil: holdLabel(end, pickup.zone, locale, now),
          pickupCode: d["pickupCode"],
        },
      };
    }
    case "order.delivered":
      return { key: "order.delivered", vars: { ref } };
    case "order.cancelled": {
      const reason = cancelReason(d["by"], d["reason"]);
      if (reason === undefined) return undefined;
      return {
        key: "order.cancelled",
        vars: { ref, reason, refundCents: d["refundCents"], refundTo: "card" },
      };
    }
    case "booking.confirmed":
      if (facts?.service === undefined || facts.zone === undefined) return undefined;
      return {
        key: "booking.confirmed",
        vars: {
          ref,
          vendorName: facts.vendorName.slice(0, 80),
          service: facts.service.slice(0, 120),
          slot: slotLabel(d["slotStart"] as string, d["slotEnd"] as string, facts.zone, locale),
        },
      };
    case "booking.on_the_way": {
      const eta = relativeWhen(d["etaAt"] as string | undefined, now, locale);
      if (facts === undefined || eta === undefined) return undefined;
      // Our track link when order-booking gave one (D-188); without it the text is as before.
      return {
        key: "booking.on_the_way",
        vars: {
          ref,
          vendorName: facts.vendorName.slice(0, 80),
          eta,
          ...(facts.trackUrl === undefined ? {} : { trackUrl: facts.trackUrl }),
        },
      };
    }
    case "booking.final_quote_sent": {
      // The price still waits and its page's link has time left; else nothing (D-184).
      const q = facts?.finalQuote;
      const link = facts?.finalLink;
      if (facts === undefined || q?.state !== "pending" || link === undefined) return undefined;
      if (!linkUsable(link.expiresAt, now) || q.totals.deliveryFeeCents !== 0) return undefined;
      return {
        key: "booking.final_quote",
        vars: {
          ref,
          vendorName: facts.vendorName.slice(0, 80),
          priceCents: q.totals.itemsSubtotalCents,
          taxCents: q.totals.taxCents,
          serviceFeeCents: q.totals.serviceFeeCents,
          totalCents: q.totals.totalCents,
          approvedCents: q.approvedCents,
          // Bookings are link-only (D-184 item 2).
          payment: { kind: "link" },
          revised: q.revision === 2,
          url: link.url,
        },
      };
    }
    case "booking.final_quote_answered": {
      // Only a higher price approved: its difference is paid by this link (D-184 item 1).
      const link = facts?.finalLink;
      const extraCents = Number(d["extraCents"]);
      if (d["answer"] !== "approve" || !(extraCents > 0) || link === undefined) return undefined;
      if (!linkUsable(link.expiresAt, now)) return undefined;
      return {
        key: "confirm.pay_link",
        vars: {
          url: link.url,
          amountCents: extraCents,
          expiresMinutes: expiresMinutes(link.expiresAt, now),
        },
      };
    }
    case "delivery.no_courier": {
      // Only while the order still waits for a driver, and never once its `replyBy` has passed.
      const replyBy = Date.parse(d["replyBy"] as string);
      if (facts?.status !== "READY" || replyBy <= now) return undefined;
      return {
        key: "delivery.no_courier",
        vars: offerVars(
          {
            ref,
            vendorName: facts.vendorName,
            pickupRefundCents: d["pickupRefundCents"] as number,
            cancelRefundCents: d["cancelRefundCents"] as number,
            replyBy,
          },
          now,
        ),
        buttons: offerIds(ref),
      };
    }
    case "delivery.picked_up": {
      // D-153: only our `track` link; the courier's own URL (event or getStatus) is never texted.
      const eta = relativeWhen(pickupEta(event, facts), now, locale);
      const trackUrl = facts?.trackUrl;
      if (eta === undefined || trackUrl === undefined) return undefined;
      return { key: "delivery.picked_up", vars: { ref, eta, trackUrl } };
    }
    case "payment.failed":
      // Only once order-booking failed the order for this payment (FAILED): an over-cap extra's
      // link failing leaves its order as it was, and a booking is never failed on this event.
      if (!failsAnOrder(event) || facts?.status !== "FAILED") return undefined;
      if (!ProductOrderRef.safeParse(ref).success) return undefined;
      return { key: "payment.failed", vars: { ref } };
    case "refund.issued": {
      // A cancellation's refund is already in order.cancelled; only the other refunds are told
      // (`no_courier_pickup`, the delivery given back on a pickup, as `over_cap_pickup`).
      const kind = d["reasonKind"];
      if (
        [
          "customer_cancelled",
          "vendor_declined",
          "auto_cancelled",
          "delivery_failed",
          "over_cap_cancel",
          "no_courier",
        ].includes(String(kind))
      )
        return undefined;
      return {
        key: "refund.issued",
        vars: { ref, amountCents: d["amountCents"], refundTo: "card" },
      };
    }
  }
}
