import { orderBookingEvents } from "@heydovo/contracts";
import type { VendorActor, catalogueQuotesMethods, orderBookingMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { bookCourier } from "./courier";
import { conflict, emit, keyed, recordKey, SYSTEM, transition } from "./deps";
import type { Deps, EnvelopeActor, Key, Mover } from "./deps";
import { cancelOrder, complete, withOrder } from "./orders";
import { attemptMac, hashPickupCode, newPickupCode } from "./pickup";
import { refuse } from "./refuse";
import { giveBack, settle } from "./settle";
import type { Actor, OrderRow, Tx } from "./store";
import { cardShare } from "./money";

/**
 * Vendor actions (docs/ALGORITHMS.md §14, §17): one state, several doors. The dashboard, a text
 * and a button all end here with the verified `actor`; the row lock makes the first action win, and
 * a second or late one gets INVALID_TRANSITION with the state now and who got there, how and when.
 */

type M = typeof orderBookingMethods;
type In<K extends keyof M> = z.output<M[K]["input"]>;
type VActor = z.output<typeof VendorActor>;

const TEXT_DOORS = ["sms", "rcs", "whatsapp"];
/** Wrong well-formed pickup codes before text hand-over is off for that order (§17). */
const PICKUP_TRIES = 5;
/** Where a wrong pickup code is kept, under `{key}:{HMAC}` (verifyPickupCode). */
const MISSED = "verifyPickupCodeMissed";

export const rlsActor = (actor: VActor): Actor => ({
  kind: "vendor",
  vendorId: actor.vendorId,
  vendorStatus: actor.vendorStatus,
  vendorRole: actor.role,
});
export const mover = (actor: VActor): Mover => ({
  kind: "vendor",
  staffId: actor.id,
  via: actor.via,
});
export const envelopeActor = (actor: VActor): EnvelopeActor => ({
  kind: "vendor",
  id: actor.id,
  via: actor.via,
});

/** Every vendor write needs an approved vendor (D-040, D-047). */
export function mayWrite(actor: VActor): void {
  if (actor.vendorStatus !== "approved") throw refuse("FORBIDDEN");
}

/**
 * The locations an actor acts on (D-199): an owner every location of its own store (undefined: the
 * store's vendorId alone scopes it, and RLS again), whatever its `locationIds` say (vendor-service's
 * `apply` makes the owner with none); a manager and staff only their `locationIds`.
 */
export const actorLocations = (actor: VActor): readonly string[] | undefined =>
  actor.role === "owner" ? undefined : actor.locationIds;

const atLocation = (actor: VActor, locationId: string): boolean =>
  actorLocations(actor)?.includes(locationId) ?? true;

/** The order the actor names, within its vendor and locations; NOT_FOUND otherwise. */
async function findOrder(deps: Deps, actor: VActor, ref: string | undefined): Promise<OrderRow> {
  return deps.store.tx(rlsActor(actor), async (tx) => {
    if (ref !== undefined) {
      const order = await tx.orderByRef(ref);
      if (order?.vendorId !== actor.vendorId || !atLocation(actor, order.locationId)) {
        throw refuse("NOT_FOUND");
      }
      return order;
    }
    // Without a ref: the staff member's single pending order; several is CONFLICT (§14).
    const pending = await tx.vendorOrders({
      vendorId: actor.vendorId,
      locationIds: actorLocations(actor),
      statuses: ["CONFIRMED"],
      limit: 2,
    });
    if (pending.length === 0) throw refuse("NOT_FOUND");
    if (pending.length > 1) throw refuse("CONFLICT");
    const [only] = pending;
    if (only === undefined) throw refuse("NOT_FOUND");
    return only;
  });
}

/**
 * Runs a vendor action on the locked order. `work` returns a refusal to throw after commit when the
 * order changed anyway (a late accept that auto-cancels it first, a wrong pickup code counted).
 */
async function act<T>(
  deps: Deps,
  actor: VActor,
  order: OrderRow,
  k: Key,
  work: (tx: Tx, order: OrderRow) => Promise<{ ok: T } | { error: Error }>,
): Promise<T> {
  // The answer commits with the change (a refusal is not kept: it can be retried).
  const result = await withOrder(
    deps,
    rlsActor(actor),
    order.id,
    async (tx, locked) => {
      const r = await work(tx, locked);
      return "ok" in r ? { ok: await recordKey(tx, k, r.ok) } : r;
    },
    { key: k },
  );
  // The wallet steps the change recorded (a late reply's auto-cancel included) are taken now.
  await settle(deps, order.id, order.correlationId);
  if ("error" in result) throw result.error;
  return result.ok;
}

async function refusal(tx: Tx, order: OrderRow): Promise<{ error: Error }> {
  try {
    return await conflict(tx, order);
  } catch (error) {
    return { error: error as Error };
  }
}

const result = (order: OrderRow) => ({ ref: order.ref, status: order.status });

/** CONFIRMED past its accept deadline: auto-cancelled now, whoever noticed first (§5). */
export async function autoCancel(
  tx: Tx,
  deps: Deps,
  order: OrderRow,
  correlationId: string,
): Promise<void> {
  await cancelOrder(tx, deps, order, {
    to: "AUTO_CANCELLED",
    by: { kind: "system" },
    reasonKind: "auto_cancelled",
    reason: "not accepted in time",
    actor: { kind: "system" },
    cancelledBy: "system",
    correlationId,
  });
}

const pastDeadline = (deps: Deps, order: OrderRow) =>
  order.status === "CONFIRMED" &&
  order.acceptDeadline !== undefined &&
  deps.now() > order.acceptDeadline.getTime();

/**
 * Past the deadline, the system's auto-cancel goes first, in its own transaction: it is the
 * system's change, not the vendor's, and RLS lets a vendor record only its own (0029).
 */
async function lateReply(deps: Deps, found: OrderRow, correlationId: string): Promise<void> {
  if (!pastDeadline(deps, found)) return;
  await withOrder(deps, SYSTEM, found.id, async (tx, order) => {
    if (pastDeadline(deps, order)) await autoCancel(tx, deps, order, correlationId);
  });
}

export async function accept(deps: Deps, input: In<"accept">, correlationId: string) {
  mayWrite(input.actor);
  return keyed(deps, rlsActor(input.actor), "accept", input, async (k) => {
    const found = await findOrder(deps, input.actor, input.ref);
    // A reply after the timeout is answered with what happened (§17 `vendor.late_reply`).
    await lateReply(deps, found, correlationId);
    const out = await act(deps, input.actor, found, k, async (tx, order) => {
      if (order.status !== "CONFIRMED") return refusal(tx, order);
      await transition(tx, deps.now, order, "ACCEPTED", mover(input.actor));
      await transition(tx, deps.now, order, "PREPARING", mover(input.actor));
      await emit(tx, deps.now, orderBookingEvents["order.accepted"], {
        data: { orderId: order.id, ref: order.ref, vendorId: order.vendorId },
        actor: envelopeActor(input.actor),
        correlationId,
        key: `${order.id}:accepted`,
      });
      return { ok: result(order) };
    });
    return out;
  });
}

export async function decline(deps: Deps, input: In<"decline">, correlationId: string) {
  mayWrite(input.actor);
  return keyed(deps, rlsActor(input.actor), "decline", input, async (k) => {
    const found = await findOrder(deps, input.actor, input.ref);
    await lateReply(deps, found, correlationId);
    const out = await act(deps, input.actor, found, k, async (tx, order) => {
      if (order.status !== "CONFIRMED") return refusal(tx, order);
      await cancelOrder(tx, deps, order, {
        to: "DECLINED",
        by: mover(input.actor),
        reasonKind: "vendor_declined",
        reason: input.reason,
        actor: envelopeActor(input.actor),
        cancelledBy: "vendor",
        correlationId,
      });
      return { ok: result(order) };
    });
    return out;
  });
}

/**
 * Ready (§5, §17): a pickup order gets its pickup code, which leaves this service only in this
 * `order.ready`; a delivery order books its courier (§19 step 3, D-060). Ready on a delivery order
 * books a courier, so by plain SMS it is refused: it comes through the one-tap link (`via: link`)
 * or a WhatsApp or RCS button tap with its live token (D-074).
 */
export async function markReady(deps: Deps, input: In<"markReady">, correlationId: string) {
  mayWrite(input.actor);
  return keyed(deps, rlsActor(input.actor), "markReady", input, async (k) => {
    const found = await findOrder(deps, input.actor, input.ref);
    if (found.fulfilment === "delivery" && input.actor.via === "sms") throw refuse("FORBIDDEN");
    const out = await act(deps, input.actor, found, k, async (tx, order) => {
      if (order.status !== "PREPARING") return refusal(tx, order);
      order.readyAt = new Date(deps.now());
      let pickupCode: string | undefined;
      if (order.fulfilment === "pickup") {
        pickupCode = newPickupCode();
        order.pickupCodeHash = await hashPickupCode(order.id, pickupCode);
        await transition(tx, deps.now, order, "READY_FOR_PICKUP", mover(input.actor));
      } else {
        order.courierPending = true;
        await transition(tx, deps.now, order, "READY", mover(input.actor));
      }
      await emit(tx, deps.now, orderBookingEvents["order.ready"], {
        data: {
          orderId: order.id,
          ref: order.ref,
          readyAt: order.readyAt.toISOString(),
          fulfilment: order.fulfilment,
          ...(pickupCode === undefined ? {} : { pickupCode }),
        },
        actor: envelopeActor(input.actor),
        correlationId,
        key: `${order.id}:ready`,
      });
      return { ok: result(order) };
    });
    if (found.fulfilment === "delivery") {
      // A failure here leaves `courierPending` for the sweep to retry.
      await bookCourier(deps, found.id, correlationId).catch(() => undefined);
    }
    return out;
  });
}

/** The hand-over (§16, §17): the code is single use; 5 wrong codes turn text hand-over off. */
export async function verifyPickupCode(
  deps: Deps,
  input: In<"verifyPickupCode">,
  correlationId: string,
) {
  mayWrite(input.actor);
  // Keyed without the typed code (a 6-character code's plain hash is reversible offline): a wrong
  // attempt is kept apart, under the key and an HMAC of the key, the order and the code (D-127 item 5).
  const { pickupCode, ...request } = input;
  return keyed(deps, rlsActor(input.actor), "verifyPickupCode", request, async (k) => {
    const secret = deps.pickupAttemptKey;
    if (secret === undefined) throw new Error("PICKUP_ATTEMPT_KEY is not set");
    const found = await findOrder(deps, input.actor, input.ref);
    const out = await act(deps, input.actor, found, k, async (tx, order) => {
      if (order.status !== "READY_FOR_PICKUP" || order.pickupCodeHash === undefined) {
        return refusal(tx, order);
      }
      const byText = TEXT_DOORS.includes(input.actor.via);
      if (byText && order.pickupCodeTries >= PICKUP_TRIES) {
        return { error: refuse("PICKUP_CODE_LOCKED") };
      }
      if ((await hashPickupCode(order.id, pickupCode)) !== order.pickupCodeHash) {
        // The same request again (same key, same order, same code): the same refusal, not another
        // try. The same key and code with another request (another door) reuses the key.
        const attempt = `${k.key}:${await attemptMac(secret, k.key, order.id, pickupCode)}`;
        const before = await tx.keyed(MISSED, attempt);
        if (before !== undefined && before.requestHash !== k.hash) {
          return { error: refuse("IDEMPOTENCY_KEY_REUSED") };
        }
        const kept = (before?.response as { refusedWith?: string } | undefined)?.refusedWith;
        if (kept !== undefined) return { error: refuse(kept as "PICKUP_CODE_INCORRECT") };
        // Counted to 100 at most (0029's check); the portal is never locked out (§17).
        order.pickupCodeTries = Math.min(order.pickupCodeTries + 1, 100);
        const locked = byText && order.pickupCodeTries >= PICKUP_TRIES;
        const refusedWith = locked ? "PICKUP_CODE_LOCKED" : "PICKUP_CODE_INCORRECT";
        await tx.putKeyed(MISSED, attempt, {
          requestHash: k.hash,
          response: { matched: false, refusedWith, attempt: order.pickupCodeTries },
          createdAt: new Date(deps.now()),
        });
        return { error: refuse(refusedWith) };
      }
      order.pickupCodeHash = undefined;
      await transition(tx, deps.now, order, "COLLECTED", mover(input.actor));
      await emit(tx, deps.now, orderBookingEvents["order.collected"], {
        data: { orderId: order.id, ref: order.ref },
        actor: envelopeActor(input.actor),
        correlationId,
        key: `${order.id}:collected`,
      });
      await complete(tx, deps, order, correlationId, mover(input.actor));
      return { ok: result(order) };
    });
    return out;
  });
}

/**
 * A missing item (§17, D-059): no substitute removes and refunds it at once; a substitute is
 * offered to the customer (`order.substitution_proposed`), the item unchanged until they answer.
 */
export async function proposeSubstitution(
  deps: Deps,
  input: In<"proposeSubstitution">,
  correlationId: string,
) {
  mayWrite(input.actor);
  return keyed(deps, rlsActor(input.actor), "proposeSubstitution", input, async (k) => {
    const found = await findOrder(deps, input.actor, input.ref);
    let substitute:
      z.output<typeof catalogueQuotesMethods.getProducts.output>["items"][number] | undefined;
    if (input.substituteProductId !== null) {
      const { items } = await deps.clients.catalogue.getProducts(
        { ids: [input.substituteProductId] },
        { correlationId },
      );
      substitute = items.find(
        (p) =>
          p.productId === input.substituteProductId &&
          p.vendorId === found.vendorId &&
          p.locationId === found.locationId &&
          p.active &&
          p.inStock,
      );
      if (substitute === undefined) throw refuse("OUT_OF_STOCK");
    }
    const out = await act(deps, input.actor, found, k, async (tx, order) => {
      if (order.status !== "ACCEPTED" && order.status !== "PREPARING") return refusal(tx, order);
      const line = order.lines.find((l) => l.productId === input.productId && l.status === "ok");
      if (line === undefined) return { error: refuse("NOT_FOUND") };
      if (substitute === undefined) {
        const amount = line.unitPriceCents * line.qty;
        const refundCents = amount + line.taxCents;
        line.status = "refunded";
        const t = order.totals;
        t.itemsSubtotalCents -= amount;
        t.itemsTaxCents -= line.taxCents;
        t.taxCents -= line.taxCents;
        t.totalCents -= refundCents;
        order.settlements.push(
          ...giveBack(
            order,
            refundCents,
            "substitution_refused",
            "item unavailable",
            `item:${line.id}`,
            { itemId: line.id },
          ),
        );
        await emit(tx, deps.now, orderBookingEvents["order.item_refunded"], {
          data: {
            orderId: order.id,
            ref: order.ref,
            // What the customer is told: the card's amount (D-159).
            items: [
              {
                productId: line.productId,
                name: line.name,
                refundCents: cardShare(order, refundCents),
              },
            ],
          },
          actor: envelopeActor(input.actor),
          correlationId,
          key: `${order.id}:item_refunded:${line.id}`,
        });
      } else {
        line.proposedSubstituteId = substitute.productId;
        await emit(tx, deps.now, orderBookingEvents["order.substitution_proposed"], {
          data: {
            orderId: order.id,
            ref: order.ref,
            items: [
              {
                productId: line.productId,
                name: line.name,
                substitute: {
                  productId: substitute.productId,
                  name: substitute.name,
                  qty: line.qty,
                  unitPriceCents: substitute.priceCents,
                },
              },
            ],
          },
          actor: envelopeActor(input.actor),
          correlationId,
          key: `${order.id}:substitution:${line.id}:${substitute.productId}`,
        });
      }
      return { ok: result(order) };
    });
    return out;
  });
}

/**
 * The vendor's order list (D-028): its own orders only, a manager and staff only their locations
 * (an owner every location of its store, D-199), a paused or closed vendor read only (D-047),
 * newest first, the customer never named beyond a first name.
 */
export async function listVendorOrders(deps: Deps, input: In<"listVendorOrders">) {
  const { actor } = input;
  if (!["approved", "paused", "closed"].includes(actor.vendorStatus)) throw refuse("FORBIDDEN");
  if (input.locationId !== undefined && !atLocation(actor, input.locationId)) {
    throw refuse("FORBIDDEN");
  }
  const limit = input.page.limit;
  const rows = await deps.store.tx(rlsActor(actor), async (tx) => {
    const orders = await tx.vendorOrders({
      vendorId: actor.vendorId,
      locationIds: input.locationId === undefined ? actorLocations(actor) : [input.locationId],
      statuses: input.status ?? undefined,
      from: input.period === undefined ? undefined : new Date(input.period.from),
      to: input.period === undefined ? undefined : new Date(input.period.to),
      after: input.page.cursor,
      limit: limit + 1,
    });
    return Promise.all(
      orders.map(async (order) => ({ order, events: await tx.statusEvents("order", order.id) })),
    );
  });
  const page = rows.slice(0, limit);
  return {
    items: page.map(({ order, events }) => {
      const last = events.at(-1);
      return {
        orderId: order.id,
        ref: order.ref,
        status: order.status,
        fulfilment: order.fulfilment,
        locationId: order.locationId,
        itemsSummary: order.lines
          .filter((l) => l.status !== "refunded")
          .map((l) => `${l.qty} × ${l.name}`)
          .join(", ")
          .slice(0, 300),
        itemsSubtotalCents: order.totals.itemsSubtotalCents,
        createdAt: order.createdAt.toISOString(),
        ...(order.acceptDeadline === undefined
          ? {}
          : { acceptDeadline: order.acceptDeadline.toISOString() }),
        ...(order.readyAt === undefined ? {} : { readyAt: order.readyAt.toISOString() }),
        ...(last === undefined
          ? {}
          : {
              lastAction: {
                status: last.to as OrderRow["status"],
                via: (last.via ?? "system") as "system",
                at: last.at.toISOString(),
              },
            }),
      };
    }),
    ...(rows.length > limit ? { nextCursor: page.at(-1)?.order.id } : {}),
  };
}
