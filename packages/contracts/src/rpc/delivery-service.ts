import { z } from "zod";

import {
  Ack,
  Address,
  Cents,
  HttpsUrl,
  IdempotencyKey,
  IsoUtc,
  text,
  Uuid,
} from "../common/primitives";
import { defineMethods } from "./define";

/**
 * delivery-service: courier delivery behind one provider-neutral interface (docs/ALGORITHMS.md §11,
 * §19). Uber Direct is the only provider at launch. The absorb cap and the over-cap decision belong
 * to order-booking; this service reports quotes and the booked fee honestly.
 */

/** The courier provider. Uber Direct only at launch; a second courier or in-house drivers join here. */
export const DeliveryProvider = z.enum(["uber_direct"]).meta({ id: "DeliveryProvider" });

/** Our status of a booked delivery, mapped from the provider's webhooks. */
export const DeliveryStatus = z
  .enum(["created", "assigned", "picked_up", "delivered", "cancelled", "failed"])
  .meta({ id: "DeliveryStatus" });

/** A courier quote. A fresh one every time, never a cached one. */
export const DeliveryQuote = z
  .object({
    quoteId: Uuid,
    provider: DeliveryProvider,
    /** The courier's fee, before `deliveryFeeAdjustmentBps` (order-booking applies that). */
    feeCents: Cents,
    /** When the courier is expected at the drop-off. */
    etaAt: IsoUtc,
    expiresAt: IsoUtc,
  })
  .meta({ id: "DeliveryQuote" });

const Delivery = z.object({
  deliveryId: Uuid,
  orderId: Uuid,
  provider: DeliveryProvider,
  status: DeliveryStatus,
  /** The booked fee: what the courier charges us. */
  feeCents: Cents,
  etaAt: IsoUtc.optional(),
  trackingUrl: HttpsUrl.optional(),
  courierFirstName: text(40).optional(),
  updatedAt: IsoUtc,
});

export const deliveryServiceMethods = defineMethods("delivery-service", {
  quote: {
    // It stores the quote and publishes `delivery.quoted`, but asking again only gives a new
    // quote: there is nothing to repeat by mistake, so it carries no idempotency key.
    kind: "read",
    callers: [
      "order-booking-service",
      "agent-orchestrator",
      "catalogue-quotes-service",
      "mcp-connector-service",
    ],
    input: z.strictObject({
      pickup: Address,
      dropoff: Address,
      orderValueCents: Cents,
      readyAt: IsoUtc,
    }),
    /** `best` follows the selection rule of §11; `alternatives` are the other providers' quotes. */
    output: z.object({ best: DeliveryQuote, alternatives: z.array(DeliveryQuote).max(10) }),
    errors: ["NO_COVERAGE", "UNAVAILABLE", "VALIDATION_FAILED"],
    shape: "mixed",
    note: "[CONFIRM] how long an Uber Direct quote is valid (about 15 min). Marked `read` although it stores the quote: a repeat is a fresh quote, never a double booking. mcp-connector-service is a caller because its get_delivery_quote tool uses the same RPC clients (services/mcp-connector-service/CLAUDE.md). Open question: the courier needs the recipient's first name and delivery notes; `Address.notes` carries the notes, and nothing yet carries the first name.",
  },

  book: {
    kind: "write",
    callers: ["order-booking-service"],
    input: z.strictObject({ orderId: Uuid, quoteId: Uuid, idempotencyKey: IdempotencyKey }),
    output: z.object({
      deliveryId: Uuid,
      provider: DeliveryProvider,
      /** The booked fee, so order-booking can post any difference as a delivery subsidy (§3, §19). */
      feeCents: Cents,
      status: DeliveryStatus,
      etaAt: IsoUtc.optional(),
      trackingUrl: HttpsUrl.optional(),
    }),
    errors: ["QUOTE_EXPIRED", "NO_COVERAGE", "NOT_FOUND", "CONFLICT", "UNAVAILABLE"],
    shape: "mixed",
    note: "`CONFLICT` when the order already has a delivery (order_id is unique). An expired quote is refused with QUOTE_EXPIRED; order-booking re-quotes (§19).",
  },

  cancel: {
    kind: "write",
    callers: ["order-booking-service"],
    input: z.strictObject({ deliveryId: Uuid, idempotencyKey: IdempotencyKey }),
    output: Ack,
    errors: ["NOT_FOUND", "INVALID_TRANSITION", "UNAVAILABLE"],
    shape: "mixed",
    note: "`INVALID_TRANSITION` once the courier has picked up. Open question: a courier cancellation fee after assignment is not modelled.",
  },

  get: {
    kind: "read",
    callers: ["order-booking-service"],
    input: z.strictObject({ deliveryId: Uuid }),
    output: Delivery,
    errors: ["NOT_FOUND"],
    shape: "designed",
  },
});
