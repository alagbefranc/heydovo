import {
  EVENTS,
  orderBookingEvents,
  privacyEvents,
  userServiceEvents,
  walletPaymentsEvents,
} from "@heydovo/contracts";
import type { Envelope, EventDef } from "@heydovo/contracts";
import { buildEnvelope, parseEvent, postgresOutbox, postgresProcessed } from "@heydovo/sdk";
import type { z } from "zod";

import {
  asSystem,
  eraseOrder,
  erasePerson,
  lock,
  OVER_CAP_ADD_SQL,
  REFUND_ADD_SQL,
  saveOrder,
  savePerson,
  sqlTx,
  subject,
} from "./db";
import type { Connect, OrderSteps, PersonSteps, Queryable } from "./db";
import type { Pseudonymise } from "./pseudonym";

/**
 * The events this service keeps a fact of, each for a report in src/metrics.ts. Every other event
 * the contracts send it is acknowledged and nothing of it is kept, not even that it came: no
 * report can use it honestly (CLAUDE.md lists each with its reason), and what is never stored
 * cannot leak. test/events.test.ts fails when a contract adds an event, until it is decided.
 */
export const CONSUMED = {
  "user.registered": userServiceEvents["user.registered"],
  "user.updated": userServiceEvents["user.updated"],
  "user.verified": userServiceEvents["user.verified"],
  "user.closed": userServiceEvents["user.closed"],
  "order.draft_created": orderBookingEvents["order.draft_created"],
  "order.confirmed": orderBookingEvents["order.confirmed"],
  "order.accepted": orderBookingEvents["order.accepted"],
  "order.declined": orderBookingEvents["order.declined"],
  "order.cancelled": orderBookingEvents["order.cancelled"],
  "order.completed": orderBookingEvents["order.completed"],
  "delivery.absorbed_over_cap": orderBookingEvents["delivery.absorbed_over_cap"],
  "delivery.over_cap_cancelled": orderBookingEvents["delivery.over_cap_cancelled"],
  "refund.issued": walletPaymentsEvents["refund.issued"],
} as const;

type Type = keyof typeof CONSUMED;
type Data<K extends Type> = z.output<(typeof CONSUMED)[K]["data"]>;

export interface Deps {
  connect: Connect;
  pseudonymise: Pseudonymise;
  now: () => number;
}

/** One event's transaction: where its facts go, and the time the event itself carries. */
interface Ctx {
  db: Queryable;
  deps: Deps;
  at: Date;
  correlationId: string;
}

type Handler<K extends Type> = (ctx: Ctx, data: Data<K>) => Promise<void>;

/** The person's row with this event's step, and their random id; undefined once erased. */
async function person(
  ctx: Ctx,
  userId: string,
  steps: PersonSteps = {},
): Promise<string | undefined> {
  const names = await ctx.deps.pseudonymise("user", userId);
  await lock(ctx.db, [names]);
  const id = await subject(ctx.db, "user", names);
  if (id !== undefined) await savePerson(ctx.db, id, ctx.at, steps);
  return id;
}

/**
 * The order's row with this event's step, and its random id. Undefined, with nothing kept, for the
 * order of an erased person: one emptied with them, or one this event is the first to say is
 * theirs, whose link is then emptied too.
 */
async function order(
  ctx: Ctx,
  ids: { orderId: string; userId?: string; vendorId?: string },
  steps: OrderSteps = {},
): Promise<string | undefined> {
  const { db, deps, at } = ctx;
  const names = await deps.pseudonymise("order", ids.orderId);
  const user = ids.userId === undefined ? undefined : await deps.pseudonymise("user", ids.userId);
  const vendor =
    ids.vendorId === undefined ? undefined : await deps.pseudonymise("vendor", ids.vendorId);
  await lock(
    db,
    [names, user, vendor].filter((n) => n !== undefined),
  );
  const orderId = await subject(db, "order", names);
  if (orderId === undefined) return undefined;
  const personId = user === undefined ? undefined : await subject(db, "user", user);
  if (user !== undefined && personId === undefined) {
    await eraseOrder(db, orderId, new Date(deps.now()));
    return undefined;
  }
  // The person's row first: an order can arrive before the registration it follows.
  if (personId !== undefined) await savePerson(db, personId, at);
  const vendorId = vendor === undefined ? undefined : await subject(db, "vendor", vendor);
  await saveOrder(db, orderId, at, { ...steps, personId, vendorId });
  return orderId;
}

async function overCap(
  ctx: Ctx,
  orderId: string,
  outcome: "absorbed" | "cancelled",
  cause: string,
  riseCents: number,
): Promise<void> {
  const id = await order(ctx, { orderId });
  if (id === undefined) return;
  await ctx.db.query(OVER_CAP_ADD_SQL, [id, outcome, cause, riseCents, ctx.at]);
}

const HANDLERS: { [K in Type]: Handler<K> } = {
  "user.registered": async (ctx, { userId }) => {
    await person(ctx, userId, { registeredAt: ctx.at });
  },
  "user.updated": async (ctx, { userId, changedFields }) => {
    const steps: PersonSteps = {
      ...(changedFields.includes("firstName") ? { namedAt: ctx.at } : {}),
      ...(changedFields.includes("addresses") ? { addressAt: ctx.at } : {}),
    };
    if (Object.keys(steps).length > 0) await person(ctx, userId, steps);
  },
  "user.verified": async (ctx, { userId, verifiedAt }) => {
    await person(ctx, userId, { verifiedAt: new Date(verifiedAt) });
  },
  // §22: forgotten and answered in one transaction. The answer must name the person, so their id
  // is in the outbox until it is sent, and nowhere else (src/publisher.ts).
  "user.closed": async (ctx, { userId }) => {
    const { db, deps, correlationId } = ctx;
    await erasePerson(db, await deps.pseudonymise("user", userId), new Date(deps.now()));
    await postgresOutbox("analytics").insert(
      sqlTx(db),
      buildEnvelope(
        privacyEvents["privacy.erasure_completed"],
        {
          data: { userId, service: "analytics-service" },
          actor: { kind: "system" },
          correlationId,
          idempotencyKey: `erasure_completed:${userId}`,
        },
        deps.now,
      ),
    );
  },
  "order.draft_created": async (ctx, { orderId, userId, vendorId }) => {
    await order(ctx, { orderId, userId, vendorId }, { draftedAt: ctx.at });
  },
  "order.confirmed": async (ctx, { orderId, userId, vendorId, totals }) => {
    await order(
      ctx,
      { orderId, userId, vendorId },
      {
        confirmedAt: ctx.at,
        itemsCents: totals.itemsSubtotalCents,
        serviceFeeCents: totals.serviceFeeCents,
      },
    );
  },
  "order.accepted": async (ctx, { orderId, vendorId }) => {
    await order(ctx, { orderId, vendorId }, { acceptedAt: ctx.at });
  },
  "order.declined": async (ctx, { orderId, vendorId }) => {
    await order(ctx, { orderId, vendorId }, { declinedAt: ctx.at });
  },
  "order.cancelled": async (ctx, { orderId, by }) => {
    await order(ctx, { orderId }, { cancelledAt: ctx.at, cancelledBy: by });
  },
  "order.completed": async (ctx, { orderId }) => {
    await order(ctx, { orderId }, { completedAt: ctx.at });
  },
  "delivery.absorbed_over_cap": (ctx, { orderId, cause, absorbedCents }) =>
    overCap(ctx, orderId, "absorbed", cause, absorbedCents),
  "delivery.over_cap_cancelled": (ctx, { orderId, cause, riseCents }) =>
    overCap(ctx, orderId, "cancelled", cause, riseCents),
  // The same refund can come again in a new envelope, long after the first was forgotten (a replay
  // by hand): its own link says it was counted. It needs no lock of its own: a repeat names the
  // same order or person, whose lock is held.
  "refund.issued": async (ctx, { refundId, userId, refType, refId, reasonKind, amountCents }) => {
    const { db, deps, at } = ctx;
    const orderId = refType === "order" ? await order(ctx, { orderId: refId, userId }) : null;
    const personId = refType === "order" ? null : await person(ctx, userId);
    // An erased person's refund.
    if (orderId === undefined || personId === undefined) return;
    const id = await subject(db, "refund", await deps.pseudonymise("refund", refundId));
    if (id === undefined) return;
    await db.query(REFUND_ADD_SQL, [id, refType, orderId, personId, reasonKind, amountCents, at]);
  },
};

/**
 * `refund.issued` is taken only from the wallet's private lane, which only the wallet can send to,
 * and the lane carries nothing else this service acts on (D-058; the same rule as
 * agent-orchestrator's src/lanes.ts).
 */
function onItsQueue(queue: string, def: EventDef): boolean {
  const lane = def.producers.length === 1 && def.producers[0] === "wallet-payments-service";
  return queue.endsWith("-from-wallet") === lane;
}

/**
 * - `processed`, `duplicate`, `ignored`: done with, acknowledge it.
 * - `invalid`, `wrong_queue`: never acted on, let the queue dead-letter it.
 * An error means nothing was kept, not even that the event came: try it again.
 */
export type Outcome = "processed" | "duplicate" | "ignored" | "invalid" | "wrong_queue";

/** The body's type when the contracts know it, for a log line; never text from the body. */
export function typeOf(body: unknown): keyof typeof EVENTS | undefined {
  const type = (body as { type?: unknown } | null)?.type;
  return typeof type === "string" && Object.hasOwn(EVENTS, type)
    ? (type as keyof typeof EVENTS)
    : undefined;
}

export async function handleEvent(deps: Deps, queue: string, body: unknown): Promise<Outcome> {
  const type = typeOf(body);
  if (type === undefined) return "invalid";
  if (!Object.hasOwn(CONSUMED, type)) {
    const consumers = EVENTS[type].consumers as readonly string[];
    return consumers.includes("analytics-service") ? "ignored" : "invalid";
  }
  const def = CONSUMED[type as Type] as EventDef;
  if (!onItsQueue(queue, def)) return "wrong_queue";
  const parsed = parseEvent(def, body);
  if (!parsed.ok) return "invalid";
  const event = parsed.event as Envelope;
  return asSystem(
    deps.connect,
    async (db) => {
      if (!(await postgresProcessed("analytics").recordOnce(sqlTx(db), event.id))) {
        return "duplicate";
      }
      const ctx: Ctx = {
        db,
        deps,
        at: new Date(event.occurredAt),
        correlationId: event.correlationId,
      };
      await (HANDLERS[type as Type] as Handler<Type>)(ctx, event.data as never);
      return "processed";
    },
    "write",
  );
}
