import { z } from "zod";

import {
  Ack,
  Address,
  Cents,
  E164,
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

/**
 * Who the courier meets and what they carry (D-128 item 1), filled by order-booking at
 * `order.ready`. Only what the courier needs: the store's display name and public contact phone
 * (never a staff member's number, D-074), the customer's first name and phone (Uber requires a
 * drop-off phone), and the items as name and quantity (no prices, no notes). Shared with the
 * courier provider, never logged.
 */
export const CourierDetails = z
  .strictObject({
    storeName: text(80),
    storePhone: E164,
    customerFirstName: text(60),
    customerPhone: E164,
    items: z
      .array(z.strictObject({ name: text(120), quantity: z.int().min(1).max(99) }))
      .min(1)
      .max(50),
  })
  .meta({ id: "CourierDetails" });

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

/**
 * delivery-service's entrypoint for Meta Muse (docs/ALGORITHMS.md §24): a courier's price and
 * nothing else. Not built yet. `book`, `cancel` and `get` stay on the default entrypoint, which any
 * Worker may bind today: delivery-service is not a guarded service in infra/bindings/allow-list.json.
 * To be bound by mcp-connector-service alone, which must never bind the default one.
 */
export const DELIVERY_MCP_ENTRYPOINT = {
  name: "McpApi",
  boundBy: ["mcp-connector-service"],
  methods: ["quote"],
} as const;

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
    note: "[CONFIRM] how long an Uber Direct quote is valid (about 15 min). Marked `read` although it stores the quote: a repeat is a fresh quote, never a double booking. mcp-connector-service is a caller because its get_delivery_quote tool uses the same RPC clients (services/mcp-connector-service/CLAUDE.md). The courier's delivery notes travel in `Address.notes`; the recipient's first name and phone travel with `book`'s `courier` (D-128 item 1).",
  },

  book: {
    kind: "write",
    callers: ["order-booking-service"],
    input: z.strictObject({
      orderId: Uuid,
      quoteId: Uuid,
      idempotencyKey: IdempotencyKey,
      /** Optional (D-128 item 1, added after v1 shipped): without it `book` answers UNAVAILABLE. */
      courier: CourierDetails.optional(),
    }),
    output: z.object({
      deliveryId: Uuid,
      provider: DeliveryProvider,
      /** The booked fee, so order-booking can post any difference as a delivery subsidy (§3, §19). */
      feeCents: Cents,
      status: DeliveryStatus,
      etaAt: IsoUtc.optional(),
      trackingUrl: HttpsUrl.optional(),
    }),
    errors: [
      "QUOTE_EXPIRED",
      "NO_COVERAGE",
      "COURIER_REFUSED",
      "NOT_FOUND",
      "CONFLICT",
      "UNAVAILABLE",
    ],
    sensitive: ["courier"],
    shape: "mixed",
    note: "`CONFLICT` when the order already has a delivery (order_id is unique). An expired quote is refused with QUOTE_EXPIRED; order-booking re-quotes (§19). Without `courier` (the store's name and public phone, the customer's first name and phone, the items) nothing is booked: UNAVAILABLE. A retry with the same key is matched on the order and the quote only, so `courier` read again (other order, an edited name) still gets the kept answer. COURIER_REFUSED (D-241): the courier service refused the request itself and booked nothing, so order-booking counts it as a refusal, as NO_COVERAGE; an outage or a lost answer stays UNAVAILABLE. Not answered until delivery-service's own change, which follows order-booking's. `trackingUrl` goes to the agent's code for templates, never to the model (D-128 item 3).",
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
