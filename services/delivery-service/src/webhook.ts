import { deliveryServiceEvents } from "@heydovo/contracts";
import { z } from "zod";

import { emit } from "./deps";
import type { Deps } from "./deps";
import { readTextCapped } from "./lib/bytes";
import { courierTrackingUrl, firstName } from "./provider";
import type { Status } from "./provider";
import type { DeliveryRow, RowStatus, Tx } from "./store";
import { uberStatus } from "./uber-direct";

/**
 * Uber Direct's delivery status webhook (POST /webhooks/uber-direct; docs/THREAT_MODEL.md, the
 * provider boundary). Verified first on the raw body (`deps.verifyWebhook`: src/signature.ts with
 * UBER_DIRECT_WEBHOOK_SIGNING_KEY; without the key every request is refused), 64 KiB at most, parsed with zod, then
 * in one transaction: deduped by Uber's event id, mapped to our status and applied only forward
 * (a late or repeated event never moves a delivery back; an ended one never changes), with its
 * event. Kept from the payload: the status, the ETA, a tracking link on a listed courier host
 * (D-153) and the courier's
 * first name; never the courier's phone, the addresses or the rest.
 * A delivery we have no row of (`unknownDelivery` below): 503 only while its booking may still be
 * landing, else 200 and dropped, always after the signature check. A 5xx or a timeout is all Uber
 * sends again, 3 sends in under a minute (its webhook guide, read 2026-12-24), so nothing repeats
 * without end; a 4xx is never sent again, so an odd optional detail never refuses a status. Other
 * kinds (courier location updates) are acknowledged.
 * The status itself goes through `applyStatus`, the path staging's poll uses too (D-151).
 */

const MAX_BODY_BYTES = 64 * 1024;
/** An unknown delivery's event is answered 503 (Uber retries) until it is this old. */
const UNKNOWN_DELIVERY_RETRY_MS = 24 * 3_600_000;
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/**
 * Only the kind, the ids and the status can refuse an event (400, which Uber never sends again): a
 * detail we cannot read is left out, and the status still counts.
 */
const Event = z.looseObject({
  kind: z.string().max(100),
  id: Id.optional(),
  delivery_id: Id.optional(),
  status: z.string().max(60).optional(),
  created: z.iso.datetime({ offset: true }).optional().catch(undefined),
  data: z
    .looseObject({
      dropoff_eta: z.iso.datetime({ offset: true }).optional().catch(undefined),
      tracking_url: z.string().optional().catch(undefined),
      courier: z
        .looseObject({ name: z.string().max(200).optional() })
        .optional()
        .catch(undefined),
      /** What we sent at Create Delivery: our order id (src/uber-direct.ts). */
      external_id: z.string().optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

const RANK: Record<RowStatus, number> = {
  refused: -2,
  requested: -1,
  created: 0,
  assigned: 1,
  picked_up: 2,
  delivered: 3,
  cancelled: 3,
  failed: 3,
};

const EVENT = {
  assigned: "delivery.assigned",
  picked_up: "delivery.picked_up",
  delivered: "delivery.delivered",
  cancelled: "delivery.cancelled",
  failed: "delivery.failed",
} as const;

export interface StatusUpdate {
  /** The provider's event id (the webhook's), or the poll's own (src/poll.ts): deduped. */
  eventId: string;
  /** What `provider_events` records: the kind and the provider's status as reported. */
  type: string;
  providerStatus: string;
  /** Ours, mapped; `undefined` for a provider status we do not act on. */
  status: Status | undefined;
  etaAt?: Date | undefined;
  trackingUrl?: string | undefined;
  courierFirstName?: string | undefined;
  /**
   * Whether a new courier on an assigned delivery is published again. Only the webhook's: the
   * poll reads Uber before its transaction, so its name may be older than a reassignment.
   */
  mayReassign: boolean;
}

/**
 * The one path a provider's status takes into a delivery, from the webhook or staging's poll
 * (D-151): in the caller's transaction, on the row read with its lock, recorded once under its
 * event id, then applied only forward (never after an end; an assigned delivery's new courier is
 * published again), with its event in the same transaction. Two reports of one move (the webhook
 * and the poll) publish it once: whichever comes second finds the row already there.
 * True when the row changed.
 */
export async function applyStatus(
  deps: Deps,
  tx: Tx,
  row: DeliveryRow,
  update: StatusUpdate,
  correlationId: string,
): Promise<boolean> {
  const fresh = await tx.recordProviderEvent({
    provider: row.provider,
    providerEventId: update.eventId,
    deliveryId: row.id,
    type: update.type,
    status: update.providerStatus,
    at: new Date(deps.now()),
  });
  const next = update.status;
  const courier = update.courierFirstName;
  // Another courier on an assigned delivery (reassigned): the new name, published again.
  const reassigned =
    update.mayReassign &&
    next === "assigned" &&
    row.status === "assigned" &&
    courier !== undefined &&
    courier !== row.courierFirstName;
  if (!fresh || next === undefined || RANK[row.status] >= 3) return false;
  if (RANK[next] <= RANK[row.status] && !reassigned) return false;
  const tracking = courierTrackingUrl(update.trackingUrl, deps.logger(correlationId));
  row.status = next;
  row.updatedAt = new Date(deps.now());
  if (update.etaAt !== undefined) row.etaAt = update.etaAt;
  if (tracking !== undefined) row.trackingUrl = tracking;
  if (next === "assigned") row.courierFirstName = courier;
  await tx.saveDelivery(row);
  if (next === "created") return true;
  const common = {
    deliveryId: row.id,
    orderId: row.orderId,
    provider: row.provider,
    ...(row.etaAt === undefined ? {} : { etaAt: row.etaAt.toISOString() }),
    ...(row.trackingUrl === undefined ? {} : { trackingUrl: row.trackingUrl }),
  };
  const meta = { correlationId, idempotencyKey: `${row.provider}:${update.eventId}` };
  const type = EVENT[next];
  if (type === "delivery.assigned") {
    await emit(tx, deps.now, deliveryServiceEvents[type], {
      ...meta,
      data: {
        ...common,
        ...(row.courierFirstName === undefined ? {} : { courierFirstName: row.courierFirstName }),
      },
    });
  } else if (type === "delivery.cancelled") {
    await emit(tx, deps.now, deliveryServiceEvents[type], {
      ...meta,
      // Our own cancel may land here first (its webhook before its answer): still ours.
      data: {
        ...common,
        reasonCode: row.cancelRequestedAt === undefined ? "provider_cancelled" : "order_cancelled",
      },
    });
  } else if (type === "delivery.failed") {
    await emit(tx, deps.now, deliveryServiceEvents[type], {
      ...meta,
      data: { ...common, reasonCode: "returned" },
    });
  } else {
    await emit(tx, deps.now, deliveryServiceEvents[type], { ...meta, data: common });
  }
  return true;
}

interface Unknown {
  answer: 200 | 503;
  reason: "not_ours" | "other_delivery" | "refused_booking" | "too_old" | "booking" | "no_order_id";
}

/**
 * A verified event for a delivery we have no row of. `book` commits the order's row before it asks
 * Uber for a courier, and every Create carries the order's id. Uber gives it back as `external_id`
 * (its documented webhook sample has the field; seen on Get Delivery, not yet on a webhook of
 * ours), so the order says whether the row may still be coming:
 * - no booking of that order here, or an id we never send: not ours (Uber's test app is shared by
 *   CI and staging). 200, dropped;
 * - its booking still waits for Uber's answer, or was recorded since we looked: 503, sent again;
 * - its booking is another delivery (a return trip, a courier booked twice): 200, logged as an
 *   error unless the event says it is cancelled;
 * - its only booking was refused or freed, so nobody here knows this courier: 200, logged the same;
 * - no order id in the event: we cannot tell, so 503 as if it were ours.
 * [CONFIRM] past 24 hours (D-127) nothing is worth asking for again: 200.
 */
async function unknownDelivery(
  deps: Deps,
  tx: Tx,
  event: z.output<typeof Event>,
  providerDeliveryId: string,
): Promise<Unknown> {
  const created = event.created === undefined ? undefined : Date.parse(event.created);
  if (created !== undefined && deps.now() - created > UNKNOWN_DELIVERY_RETRY_MS) {
    return { answer: 200, reason: "too_old" };
  }
  const externalId = event.data?.external_id;
  if (externalId === undefined || externalId === "") {
    return { answer: 503, reason: "no_order_id" };
  }
  const orderId = z.uuid().safeParse(externalId);
  const booking = orderId.success ? await tx.deliveryForOrder(orderId.data) : undefined;
  if (booking === undefined) {
    const refused = orderId.success ? await tx.refusedForOrder(orderId.data) : undefined;
    return { answer: 200, reason: refused === undefined ? "not_ours" : "refused_booking" };
  }
  return booking.status === "requested" || booking.providerDeliveryId === providerDeliveryId
    ? { answer: 503, reason: "booking" }
    : { answer: 200, reason: "other_delivery" };
}

export async function handleWebhook(
  deps: Deps,
  request: Request,
  correlationId: string,
): Promise<number> {
  const log = deps.logger(correlationId);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return 413;
  const body = await readTextCapped(request.body, MAX_BODY_BYTES);
  if (body === undefined) return 413;
  if (!(await deps.verifyWebhook(body, request.headers))) {
    log.warn("webhook_unverified", { provider: "uber_direct" });
    return 401;
  }
  // Signed, yet not what Uber documents: a status is lost here, so it is logged as an error.
  const unreadable = () => {
    log.error("webhook_unreadable", { provider: "uber_direct" });
    return 400;
  };
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return unreadable();
  }
  const parsed = Event.safeParse(json);
  if (!parsed.success) return unreadable();
  const event = parsed.data;
  if (event.kind !== "event.delivery_status") return 200;
  if (event.id === undefined || event.delivery_id === undefined || event.status === undefined) {
    return unreadable();
  }
  const { id: eventId, delivery_id: providerDeliveryId, status, data } = event;
  return deps.store.tx(async (tx) => {
    const row = await tx.deliveryByProviderId("uber_direct", providerDeliveryId);
    if (row === undefined) {
      const { answer, reason } = await unknownDelivery(deps, tx, event, providerDeliveryId);
      // A courier of ours beside the one we know, unless it is cancelled: staff find it at Uber
      // by Uber's own id.
      const alarming =
        (reason === "other_delivery" || reason === "refused_booking") &&
        uberStatus(status) !== "cancelled";
      log[alarming ? "error" : "warn"](
        answer === 200 ? "webhook_unknown_delivery_dropped" : "webhook_unknown_delivery",
        { provider: "uber_direct", reason, ...(alarming ? { providerDeliveryId } : {}) },
      );
      return answer;
    }
    await applyStatus(
      deps,
      tx,
      row,
      {
        eventId,
        type: event.kind,
        providerStatus: status,
        status: uberStatus(status),
        etaAt: data?.dropoff_eta === undefined ? undefined : new Date(data.dropoff_eta),
        trackingUrl: data?.tracking_url,
        courierFirstName: firstName(data?.courier?.name ?? undefined),
        mayReassign: true,
      },
      correlationId,
    );
    return 200;
  }, "write");
}
