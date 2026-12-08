import {
  deliveryServiceEvents,
  orderBookingEvents,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import { ProductOrderRef } from "@heydovo/contracts";
import type { Locale, TemplateKey } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";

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
  "order.delivered": orderBookingEvents["order.delivered"],
  "order.cancelled": orderBookingEvents["order.cancelled"],
  "booking.confirmed": orderBookingEvents["booking.confirmed"],
  "booking.on_the_way": orderBookingEvents["booking.on_the_way"],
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
}

export interface Update {
  key: TemplateKey;
  vars: Record<string, unknown>;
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

const pickupEta = (event: UpdateEvent, facts: StatusFacts | undefined) =>
  (event.data["etaAt"] as string | undefined) ?? facts?.etaAt;

/** A pick-up whose text would go (it has an arrival time): only then is our track link made. */
export const wantsTrackLink = (event: UpdateEvent, facts: StatusFacts | undefined, now: number) =>
  event.type === "delivery.picked_up" &&
  relativeWhen(pickupEta(event, facts), now, "en") !== undefined;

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
      return {
        key: "booking.on_the_way",
        vars: { ref, vendorName: facts.vendorName.slice(0, 80), eta },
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
      // A cancellation's refund is already in order.cancelled; only the other refunds are told.
      const kind = d["reasonKind"];
      if (
        [
          "customer_cancelled",
          "vendor_declined",
          "auto_cancelled",
          "delivery_failed",
          "over_cap_cancel",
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
