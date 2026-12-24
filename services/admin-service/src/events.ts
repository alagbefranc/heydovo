import { EVENTS } from "@heydovo/contracts";
import type { Envelope, EventDef, KnownEventType } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";
import type { z } from "zod";

import { SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { lowerIds, uuidOf } from "./lib/ids";
import { refuse } from "./refuse";
import { audited, itemAudit, openItem } from "./reviews";
import { chargebackDueAt, itemDueAt } from "./sla";
import type { TimedKind } from "./sla";
import type { Tx } from "./store";

/**
 * The events this service consumes, each handled once (its id recorded in the handler's own
 * transaction). Queues do not keep order: what ends a handoff, a chargeback case or a block is
 * remembered (`admin.endings`), so it counts whichever of the two arrives first.
 */

type Data<Type extends KnownEventType> = z.output<(typeof EVENTS)[Type]["data"]>;
type Handler = (tx: Tx, deps: Deps, event: Envelope) => Promise<void>;

/** When it happened, per its producer: a deadline counts from here, however late the queue is. */
const occurred = (event: Envelope): Date => new Date(event.occurredAt);
const dollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
/** A phone number's last 4 digits: the audit log is kept, so it never holds a whole one. */
const maskPhone = (phone: string): string => `***${phone.slice(-4)}`;

/**
 * One audit line for an event that changes nothing else here. Only a lane proves its sender
 * (D-058): any service can write to our inbox, so an actor named there is kept as a claim and the
 * line is the system's. The line's `at` is when it was recorded; `occurredAt` is when it happened,
 * which can be days earlier for an event that waited in its queue.
 */
async function record(
  tx: Tx,
  deps: Deps,
  event: Envelope,
  target: { type: string; id: string },
  after: Record<string, unknown>,
  actor: Envelope["actor"] = event.actor,
): Promise<void> {
  const proven = laneOf(event.type as Type) !== undefined;
  await tx.audit({
    actor: proven ? actor : { kind: "system" },
    action: event.type,
    targetType: target.type,
    targetId: target.id,
    after: {
      ...after,
      occurredAt: event.occurredAt,
      ...(proven ? {} : { claimedActor: event.actor }),
    },
    correlationId: event.correlationId,
    at: new Date(deps.now()),
  });
}

/** Which review a block opens (§18); none for those only the owner's PIN reset, or time, ends. */
const REVIEW_OF: Partial<Record<Data<"security.block_set">["kind"], TimedKind>> = {
  sim_change: "sim_change",
  frozen: "not_me",
  staff_phone_frozen: "not_me",
  step_up: "vendor_command_lock",
  inactive_reset: "inactive_reset",
};

/** What each freeze is and whose it is to lift (§18). One kind covers them all: `not_me`. */
const FREEZES = {
  not_me:
    'The owner said "That wasn\'t me": the account is frozen. They can lift it themselves (link, code and PIN) ' +
    "unless another block is active; staff lift it after the identity check, two staff members.",
  factor_cancel:
    "Frozen from the cancel page of a passkey or email added later. Staff only can lift it, after " +
    "the identity check: the owner's own unfreeze is refused.",
  factor_undo:
    'The owner tapped "Not you?" on a security change: the account is frozen and that change is suspended. ' +
    "Staff only can lift it, after the identity check; this review decides whether the change stays.",
  unknown:
    "Account frozen; its cause was not sent (a freeze by staff, after a chargeback, or from an alert " +
    "after setup or a reset). Who may lift it depends on the cause: look it up before lifting it.",
};

function reasonOf(block: Data<"security.block_set">): string {
  const until = block.until === undefined ? "" : ` on ${block.until}`;
  switch (block.kind) {
    case "frozen":
      return FREEZES[block.cause ?? "unknown"];
    case "sim_change":
      // auth-security sends nothing when a block runs out, so the item says when it does.
      return (
        `The number lookup reported a SIM change or port. The block ends by itself${until} if no other ` +
        "risk signal is open; lifting it sooner takes the identity check and a second staff member."
      );
    case "step_up":
      return `Unusual activity: a step-up hour started. It ends by itself${until}.`;
    case "staff_phone_frozen":
      return 'Vendor staff phone frozen: "this wasn\'t me".';
    case "inactive_reset":
      return "PIN reset after 90 or more days without activity: the identity check is needed.";
    case "locked":
    case "reset_required":
    case "post_reset_cap":
      return "";
  }
}

/** How a lifted block ended, by who the lane says lifted it; the item's note (§18). */
const LIFTS: Readonly<Record<string, string>> = {
  owner: "The owner lifted the freeze themselves",
  staff: "Staff lifted the block",
  itself: "The block ended by itself",
};
const liftNote = (by: string, at: Date): string =>
  `${LIFTS[by] ?? "The block was lifted"} on ${at.toISOString()}.`;

const blockSet: Handler = async (tx, deps, event) => {
  const block = event.data as Data<"security.block_set">;
  const kind = REVIEW_OF[block.kind];
  if (kind === undefined) return;
  const { subjectType, subjectId } = block;
  const alarm = block.kind === "frozen" ? `frozen:${block.cause ?? "unknown"}` : block.kind;
  await tx.lock("review_item", `${kind}:${subjectId}`);
  const at = occurred(event);
  const lifted = await tx.endingAfter(block.kind, subjectId, at);
  const reason = reasonOf(block);
  const opened = await openItem(tx, event, {
    kind,
    subjectType,
    subjectId,
    alarm,
    reason: lifted === undefined ? reason : `${liftNote(lifted.outcome, lifted.endedAt)} ${reason}`,
    slaDueAt: itemDueAt(kind, at),
    createdAt: new Date(deps.now()),
  });
  // Its item may say an earlier block was lifted: this one is new.
  if (!opened) {
    await tx.noteItems({ kind, subjectType, subjectId, alarm }, `Again on ${at.toISOString()}.`);
  }
};

/**
 * Every lift is in the admin audit log (§18). It closes no item: §18 has staff lift a block from its
 * item, then resolve it, and does not say what the owner's own unfreeze or a block that ran out
 * does to an item [CONFIRM], while an open `not_me` item is a risk signal that keeps a SIM-change
 * block on. So the item stays open and says the block is gone.
 */
const blockLifted: Handler = async (tx, deps, event) => {
  const { subjectType, subjectId, kind, liftedBy } = event.data as Data<"security.block_lifted">;
  const review = REVIEW_OF[kind];
  let items: string[] = [];
  if (review !== undefined) {
    const at = occurred(event);
    const by = liftedBy !== undefined ? "staff" : event.actor.kind === "user" ? "owner" : "itself";
    await tx.lock("review_item", `${review}:${subjectId}`);
    await tx.rememberEnding({ topic: kind, subjectId, endedAt: at, outcome: by });
    items = await tx.noteItems({ kind: review, subjectType, subjectId }, liftNote(by, at));
  }
  await record(
    tx,
    deps,
    event,
    { type: subjectType, id: subjectType === "staff_phone" ? maskPhone(subjectId) : subjectId },
    { kind, ...(items.length === 0 ? {} : { items }) },
    liftedBy === undefined ? event.actor : { kind: "staff", id: liftedBy },
  );
};

/**
 * Each refund is its own item to decide on. The wallet announces one on every try, as a new event
 * that names no refund id: the same ref, item and amount is the same refund (§20).
 */
const refundReview: Handler = async (tx, deps, event) => {
  const r = event.data as Data<"refund.review_required">;
  await openItem(tx, event, {
    kind: "photo_refund_review",
    subjectType: r.refType,
    subjectId: r.refId,
    alarm: `refund:${r.itemId ?? "whole"}:${String(r.amountCents)}`,
    reason:
      `Photo refund of ${dollars(r.amountCents)} over the automatic limit: ${String(r.countInWindow)} refunds, ` +
      `${dollars(r.centsInWindow)} in the window, this one included. Customer ${r.userId}` +
      `${r.itemId === undefined ? "" : `, item ${r.itemId}`}.`,
    slaDueAt: itemDueAt("photo_refund_review", occurred(event)),
    createdAt: new Date(deps.now()),
  });
};

/**
 * One item a case: opened again with another date, it is the same item with a new deadline, or a
 * new one if staff had resolved it; a case that is closed leaves none open.
 */
const chargebackOpened: Handler = async (tx, deps, event) => {
  const c = event.data as Data<"chargeback.opened">;
  const createdAt = new Date(deps.now());
  const evidenceDueAt = new Date(c.evidenceDueAt);
  const slaDueAt = chargebackDueAt(createdAt, evidenceDueAt);
  const reason =
    `Chargeback of ${dollars(c.amountCents)} on ${c.refType} ${c.refId}, customer ${c.userId}. ` +
    `Stripe's evidence deadline: ${c.evidenceDueAt}.`;
  await tx.lock("review_item", `chargeback:${c.caseId}`);
  const closing = await tx.endingAfter("chargeback", c.caseId, new Date(0));
  const prior = await tx.chargebackItem(c.caseId);
  if (prior !== undefined) {
    if (closing !== undefined || +prior.evidenceDueAt === +evidenceDueAt) return;
    if (prior.status !== "resolved") {
      await tx.moveDeadline(prior.id, { slaDueAt, evidenceDueAt, reason });
      await itemAudit(tx, event, prior.id, createdAt, "review_item.deadline_changed", {
        before: { slaDueAt: prior.slaDueAt.toISOString() },
        after: { slaDueAt: slaDueAt.toISOString(), eventId: event.id },
      });
      return;
    }
  }
  await openItem(tx, event, {
    kind: "chargeback",
    subjectType: "chargeback_case",
    subjectId: c.caseId,
    alarm: "chargeback",
    reason,
    slaDueAt,
    evidenceDueAt,
    createdAt,
  });
  if (closing !== undefined) await closeCase(tx, deps, event, c.caseId, closing.outcome);
};

/** There is nothing left to send Stripe: the case's item closes with it. */
async function closeCase(
  tx: Tx,
  deps: Deps,
  event: Envelope,
  caseId: string,
  outcome: string,
): Promise<void> {
  const item = await tx.chargebackItem(caseId);
  if (item === undefined || item.status === "resolved") return;
  const at = new Date(deps.now());
  const closed = await tx.closeChargeback(item.id, {
    resolution: `Closed by itself: Stripe closed the case (${outcome}).`,
    at,
  });
  await itemAudit(tx, event, item.id, at, "review_item.closed", {
    before: audited(item),
    after: { ...audited(closed), eventId: event.id },
  });
}

const chargebackClosed: Handler = async (tx, deps, event) => {
  const { caseId, outcome, amountCents } = event.data as Data<"chargeback.closed">;
  await tx.lock("review_item", `chargeback:${caseId}`);
  await tx.rememberEnding({
    topic: "chargeback",
    subjectId: caseId,
    endedAt: occurred(event),
    outcome,
  });
  await closeCase(tx, deps, event, caseId, outcome);
  await record(tx, deps, event, { type: "chargeback_case", id: caseId }, { outcome, amountCents });
};

const payoutAccountChanged: Handler = async (tx, deps, event) => {
  const { vendorId, changedAt } = event.data as Data<"payout_account.changed">;
  await record(tx, deps, event, { type: "vendor", id: vendorId }, { changedAt });
};

const payoutFailed: Handler = async (tx, deps, event) => {
  const { vendorId, ...payout } = event.data as Data<"payout.failed">;
  await record(tx, deps, event, { type: "vendor", id: vendorId }, payout);
  deps.logger(event.correlationId).warn(event.type, { vendorId, payoutId: payout.payoutId });
};

/** D-022, D-037: no item and no decision; a warn line each time, all the ops alert there is yet. */
const overCap: Handler = async (tx, deps, event) => {
  const { orderId, ...rest } = event.data as
    Data<"delivery.absorbed_over_cap"> | Data<"delivery.over_cap_cancelled">;
  await record(tx, deps, event, { type: "order", id: orderId }, rest);
  deps.logger(event.correlationId).warn(event.type, { orderId, ...rest });
};

/**
 * A conversation waits for a person from here until its ending, which may have arrived already.
 * A turn that ran again asks a second time, in an event with another id but the same key
 * (agent-orchestrator makes it from the customer's message): one request, so one session, whose id
 * comes from the key.
 */
const handoffRequested: Handler = async (tx, _deps, event) => {
  const { conversationId, userId, reason } = event.data as Data<"handoff.requested">;
  const requestedAt = occurred(event);
  await tx.lock("handoff", conversationId);
  const id = await uuidOf(conversationId, `handoff ${event.idempotencyKey}`);
  await tx.insertSession({ id, conversationId, userId, reason, requestedAt });
  const ending = await tx.endingAfter("handoff", conversationId, requestedAt);
  if (ending !== undefined) {
    await tx.endSessions(conversationId, ending.endedAt, ending.outcome);
  }
};

/** Ends what was asked for before it; with nothing to end (a second ending) it is only kept. */
const handoffEnded: Handler = async (tx, _deps, event) => {
  const { conversationId, reason } = event.data as Data<"handoff.ended">;
  const endedAt = occurred(event);
  await tx.lock("handoff", conversationId);
  await tx.rememberEnding({
    topic: "handoff",
    subjectId: conversationId,
    endedAt,
    outcome: reason,
  });
  await tx.endSessions(conversationId, endedAt, reason);
};

/**
 * Listed for this service in packages/contracts, but nothing here changes on them yet: vendors and
 * disputes are read from their own services, a locked PIN is the owner's to reset, and our own
 * settings.changed and flag.changed tell the other services. Acknowledged once.
 */
const ignored: Handler = () => Promise.resolve();

export const CONSUMED = {
  "security.block_set": blockSet,
  "security.block_lifted": blockLifted,
  "refund.review_required": refundReview,
  "chargeback.opened": chargebackOpened,
  "chargeback.closed": chargebackClosed,
  "payout_account.changed": payoutAccountChanged,
  "payout.failed": payoutFailed,
  "payout.sent": ignored,
  "delivery.absorbed_over_cap": overCap,
  "delivery.over_cap_cancelled": overCap,
  "handoff.requested": handoffRequested,
  "handoff.ended": handoffEnded,
  "dispute.opened": ignored,
  "dispute.updated": ignored,
  "dispute.resolved": ignored,
  "vendor.applied": ignored,
  "vendor.approved": ignored,
  "vendor.paused": ignored,
  "vendor.resumed": ignored,
  "vendor.status_changed": ignored,
  "vendor.updated": ignored,
  "pin.failed": ignored,
  "pin.locked": ignored,
  "settings.changed": ignored,
  "flag.changed": ignored,
} as const satisfies Partial<Record<KnownEventType, Handler>>;
type Type = keyof typeof CONSUMED;

const typeOf = (body: unknown): Type | undefined => {
  const type = (body as { type?: unknown } | null)?.type;
  return typeof type === "string" && Object.hasOwn(CONSUMED, type) ? (type as Type) : undefined;
};

/** The private lane of each sender whose events travel only there (D-058, private-lanes.json). */
const LANES: Readonly<Record<string, string>> = {
  "auth-security-service": "-from-auth-security",
  "wallet-payments-service": "-from-wallet",
};

const laneOf = (type: Type): string | undefined => {
  const producers: readonly string[] = EVENTS[type].producers;
  return producers.length === 1 ? LANES[producers[0] ?? ""] : undefined;
};

/**
 * D-058: an event only auth-security or the wallet may publish is taken only from its sender's
 * lane, and a lane carries nothing else, so a service that can write to the inbox cannot forge one.
 */
export function onItsQueue(queue: string, body: unknown): boolean {
  const type = typeOf(body);
  const lane = type === undefined ? undefined : laneOf(type);
  return lane === Object.values(LANES).find((suffix) => queue.endsWith(suffix));
}

/** One queue message. VALIDATION_FAILED for one that breaks its contract (dead-letter it). */
export async function handleEvent(deps: Deps, body: unknown): Promise<"processed" | "duplicate"> {
  const type = typeOf(body);
  if (type === undefined) throw refuse("VALIDATION_FAILED");
  const parsed = parseEvent(EVENTS[type] as unknown as EventDef, body);
  if (!parsed.ok) throw refuse("VALIDATION_FAILED");
  const event = lowerIds(parsed.event as Envelope);
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      if (!(await tx.recordEvent(event.id))) return "duplicate";
      await CONSUMED[type](tx, deps, event);
      return "processed";
    },
    "write",
  );
}
