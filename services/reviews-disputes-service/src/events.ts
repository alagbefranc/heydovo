import { orderBookingEvents, userServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import type { Envelope, EventDef, RefType } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";

import { erasureLock, EVIDENCE_LOCK, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { refuse } from "./refuse";
import type { Tx } from "./store";

/**
 * The events this service consumes, each handled once (the envelope id recorded in the handler's
 * own transaction, packages/sdk `processOnce`). Queues do not keep order: an event that needs one
 * not seen yet (a fulfilment before its order's confirmation, a chargeback's closing before its
 * opening) is refused UNAVAILABLE without being recorded, so the queue delivers it again (and
 * dead-letters it after its retries, for ops to replay). Each lists this service as a
 * consumer in packages/contracts (order.confirmed since step 15, additively). The wallet's
 * `chargeback.*` arrive on the `reviews-disputes-service-from-wallet` lane (D-058).
 * shortcut: the handlers are built, no queue consumer is bound yet (as user-service's).
 */
export const CONSUMED = {
  "order.confirmed": orderBookingEvents["order.confirmed"],
  "order.delivered": orderBookingEvents["order.delivered"],
  "order.collected": orderBookingEvents["order.collected"],
  "order.completed": orderBookingEvents["order.completed"],
  "booking.confirmed": orderBookingEvents["booking.confirmed"],
  "booking.completed": orderBookingEvents["booking.completed"],
  "booking.no_show": orderBookingEvents["booking.no_show"],
  "booking.on_the_way": orderBookingEvents["booking.on_the_way"],
  "booking.started": orderBookingEvents["booking.started"],
  "booking.final_quote_sent": orderBookingEvents["booking.final_quote_sent"],
  "booking.cancelled": orderBookingEvents["booking.cancelled"],
  "chargeback.opened": walletPaymentsEvents["chargeback.opened"],
  "chargeback.closed": walletPaymentsEvents["chargeback.closed"],
  "user.closed": userServiceEvents["user.closed"],
} as const;

type Name = keyof typeof CONSUMED;
type Handler = (tx: Tx, deps: Deps, event: Envelope) => Promise<void>;

/** When the event happened, per its producer (the envelope's `occurredAt`). */
const occurred = (event: Envelope): Date => new Date(event.occurredAt);

function confirmed(refType: RefType): Handler {
  return async (tx, _deps, event) => {
    const data = event.data as { ref: string; userId: string; vendorId: string } & Record<
      string,
      string
    >;
    const refId = refType === "order" ? data["orderId"] : data["bookingId"];
    if (refId === undefined) return;
    // Waits for an erasure of this customer under way (src/jobs.ts), so the check below is sure.
    await tx.lockKey(...erasureLock(data.userId));
    await tx.upsertRef({
      refType,
      refId,
      ref: data.ref,
      // A confirmation that arrives after the customer's erasure keeps no link to them (§22).
      userId: (await tx.userErased(data.userId)) ? undefined : data.userId,
      vendorId: data.vendorId,
      createdAt: occurred(event),
    });
  };
}

/** A fulfilment (the dispute window starts) and, for COMPLETED, review eligibility. */
function fulfilled(refType: RefType, completed: boolean): Handler {
  return async (tx, deps, event) => {
    const data = event.data as Record<string, string>;
    const refId = refType === "order" ? data["orderId"] : data["bookingId"];
    if (refId === undefined) return;
    if ((await tx.ref(refType, refId)) === undefined) {
      // Its confirmation has not arrived yet: try again later, or the order could never be
      // reviewed or disputed.
      deps.logger(event.correlationId).warn("fulfilment_before_confirmation", {
        eventId: event.id,
      });
      throw refuse("UNAVAILABLE");
    }
    const at = occurred(event);
    await tx.markRef(
      refType,
      refId,
      completed ? { fulfilledAt: at, completedAt: at } : { fulfilledAt: at },
    );
  };
}

const ignored: Handler = () => Promise.resolve();

const HANDLERS: Record<Name, Handler> = {
  "order.confirmed": confirmed("order"),
  "booking.confirmed": confirmed("booking"),
  "order.delivered": fulfilled("order", false),
  "order.collected": fulfilled("order", false),
  "order.completed": fulfilled("order", true),
  "booking.completed": fulfilled("booking", true),
  // A no-show (either side) starts the booking's dispute window, so a call-out fee can be disputed.
  "booking.no_show": fulfilled("booking", false),
  // Listed for every booking event (packages/contracts), these change nothing here: acknowledged
  // once, so they are not dead-lettered.
  "booking.on_the_way": ignored,
  "booking.started": ignored,
  "booking.final_quote_sent": ignored,
  "booking.cancelled": ignored,
  "chargeback.opened": async (tx, _deps, event) => {
    // Waits (30 seconds at most, then the queue's retry) for an erasure or an evidence deletion
    // under way, so the hold is never half late.
    await tx.lockKey(...EVIDENCE_LOCK);
    const data = event.data as {
      caseId: string;
      userId: string;
      refType: "order" | "booking" | "topup";
      refId: string;
      amountCents: number;
      evidenceDueAt: string;
    };
    if ((await tx.chargeback(data.caseId)) !== undefined) return;
    await tx.insertChargeback({
      caseId: data.caseId,
      userId: (await tx.userErased(data.userId)) ? undefined : data.userId,
      refType: data.refType,
      refId: data.refId,
      amountCents: data.amountCents,
      evidenceDueAt: new Date(data.evidenceDueAt),
      openedAt: occurred(event),
    });
  },
  "chargeback.closed": async (tx, deps, event) => {
    const data = event.data as { caseId: string; outcome: "won" | "lost" };
    const known = await tx.chargeback(data.caseId);
    if (known === undefined) {
      // Its opening has not arrived yet: try again later, or the hold would never end.
      deps.logger(event.correlationId).warn("chargeback_closed_before_opened", {
        eventId: event.id,
      });
      throw refuse("UNAVAILABLE");
    }
    await tx.closeChargeback(data.caseId, data.outcome, occurred(event));
  },
  "user.closed": async (tx, deps, event) => {
    const data = event.data as { userId: string };
    await tx.requestErasure(data.userId, new Date(deps.now()));
  },
};

/**
 * One queue message. VALIDATION_FAILED for one that breaks its contract (dead-letter it). A
 * `user.closed` is recorded here and erased right after, outside this transaction (src/privacy.ts),
 * since erasing deletes R2 objects; the daily job retries what is still pending.
 */
export async function handleEvent(
  deps: Deps,
  body: unknown,
): Promise<{ outcome: "processed" | "duplicate"; erase?: string }> {
  const type =
    body !== null && typeof body === "object"
      ? (body as Record<string, unknown>)["type"]
      : undefined;
  if (typeof type !== "string" || !Object.hasOwn(CONSUMED, type)) throw refuse("VALIDATION_FAILED");
  const name = type as Name;
  const parsed = parseEvent(CONSUMED[name] as EventDef, body);
  if (!parsed.ok) throw refuse("VALIDATION_FAILED");
  const event = parsed.event as Envelope;
  const outcome = await deps.store.tx(
    SYSTEM,
    async (tx) => {
      if (!(await tx.recordEvent(event.id))) return "duplicate" as const;
      await HANDLERS[name](tx, deps, event);
      return "processed" as const;
    },
    "write",
  );
  if (outcome === "processed" && name === "user.closed") {
    return { outcome, erase: (event.data as { userId: string }).userId };
  }
  return { outcome };
}
