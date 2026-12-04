import { deliveryServiceEvents, HttpsUrl } from "@heydovo/contracts";
import { z } from "zod";

import { emit } from "./deps";
import type { Deps } from "./deps";
import { readTextCapped } from "./lib/bytes";
import type { Status } from "./provider";
import type { RowStatus } from "./store";
import { uberStatus } from "./uber-direct";

/**
 * Uber Direct's delivery status webhook (POST /webhooks/uber-direct; docs/THREAT_MODEL.md, the
 * provider boundary). Verified first on the raw body (`deps.verifyWebhook`: src/signature.ts with
 * UBER_DIRECT_WEBHOOK_SIGNING_KEY; without the key every request is refused), 64 KiB at most, parsed with zod, then
 * in one transaction: deduped by Uber's event id, mapped to our status and applied only forward
 * (a late or repeated event never moves a delivery back; an ended one never changes), with its
 * event. Kept from the payload: the status, the ETA, an https tracking link and the courier's
 * first name; never the courier's phone, the addresses or the rest.
 * A delivery we do not know yet (its booking not recorded yet) answers 503, after the signature
 * check and without recording the event id (a recorded id would dedupe Uber's retry away): Uber
 * sends a webhook again only after a 5xx or a timeout (3 sends at most). An event older than 24
 * hours ([CONFIRM], D-127) is answered 200 and logged; what is still missing is for the reconcile
 * pass (not built yet, docs/PENDING.md). Other kinds (courier location updates) are acknowledged.
 */

const MAX_BODY_BYTES = 64 * 1024;
/** An unknown delivery's event is answered 503 (Uber retries) until it is this old. */
const UNKNOWN_DELIVERY_RETRY_MS = 24 * 3_600_000;
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

const Event = z.looseObject({
  kind: z.string().max(100),
  id: Id.optional(),
  delivery_id: Id.optional(),
  status: z.string().max(60).optional(),
  created: z.iso.datetime({ offset: true }).optional().catch(undefined),
  data: z
    .looseObject({
      dropoff_eta: z.iso.datetime({ offset: true }).optional().catch(undefined),
      tracking_url: z.string().optional(),
      courier: z
        .looseObject({ name: z.string().max(200).optional() })
        .nullable()
        .optional(),
    })
    .optional(),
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

const firstName = (name: string | undefined) => {
  const first = name?.trim().split(/\s+/)[0];
  return first === undefined || first === "" ? undefined : first.slice(0, 40);
};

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
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return 400;
  }
  const parsed = Event.safeParse(json);
  if (!parsed.success) return 400;
  const event = parsed.data;
  if (event.kind !== "event.delivery_status") return 200;
  if (event.id === undefined || event.delivery_id === undefined || event.status === undefined) {
    return 400;
  }
  const { id: eventId, delivery_id: providerDeliveryId, status, data } = event;
  return deps.store.tx(async (tx) => {
    const row = await tx.deliveryByProviderId("uber_direct", providerDeliveryId);
    if (row === undefined) {
      // [CONFIRM] the bound (D-127): after 24 hours Uber's retries are not worth asking for.
      const created = event.created === undefined ? undefined : Date.parse(event.created);
      if (created !== undefined && deps.now() - created > UNKNOWN_DELIVERY_RETRY_MS) {
        log.warn("webhook_unknown_delivery_dropped", { provider: "uber_direct" });
        return 200;
      }
      log.warn("webhook_unknown_delivery", { provider: "uber_direct" });
      return 503;
    }
    const fresh = await tx.recordProviderEvent({
      provider: "uber_direct",
      providerEventId: eventId,
      deliveryId: row.id,
      type: event.kind,
      status,
      at: new Date(deps.now()),
    });
    const next: Status | undefined = uberStatus(status);
    const courier = firstName(data?.courier?.name ?? undefined);
    // Another courier on an assigned delivery (reassigned): the new name, published again.
    const reassigned =
      next === "assigned" &&
      row.status === "assigned" &&
      courier !== undefined &&
      courier !== row.courierFirstName;
    if (!fresh || next === undefined || RANK[row.status] >= 3) return 200;
    if (RANK[next] <= RANK[row.status] && !reassigned) return 200;
    const tracking = HttpsUrl.safeParse(data?.tracking_url);
    row.status = next;
    row.updatedAt = new Date(deps.now());
    if (data?.dropoff_eta !== undefined) row.etaAt = new Date(data.dropoff_eta);
    if (tracking.success) row.trackingUrl = tracking.data;
    if (next === "assigned") row.courierFirstName = courier;
    await tx.saveDelivery(row);
    if (next === "created") return 200;
    const common = {
      deliveryId: row.id,
      orderId: row.orderId,
      provider: row.provider,
      ...(row.etaAt === undefined ? {} : { etaAt: row.etaAt.toISOString() }),
      ...(row.trackingUrl === undefined ? {} : { trackingUrl: row.trackingUrl }),
    };
    const meta = { correlationId, idempotencyKey: `uber_direct:${eventId}` };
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
          reasonCode:
            row.cancelRequestedAt === undefined ? "provider_cancelled" : "order_cancelled",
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
    return 200;
  }, "write");
}
