import type {
  adminServiceMethods,
  Envelope,
  ReviewItem as ReviewItemSchema,
  ReviewItemKind,
  StaffRole,
} from "@heydovo/contracts";
import type { z } from "zod";

import { auditActor, keyedWrite, staffRole, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { base64Url } from "./lib/bytes";
import { isUuid, uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type { ItemRow, NewItem, Tx } from "./store";

/**
 * The review queue (docs/ALGORITHMS.md §18): items our own events open, with a deadline, that a
 * staff member takes and resolves. Resolving records the outcome only: lifting a block or
 * approving a refund is the staff member's own call to auth-security, never made here.
 */

type Methods = typeof adminServiceMethods;
type Input<M extends keyof Methods> = z.output<Methods[M]["input"]>;
type ReviewItem = z.input<typeof ReviewItemSchema>;

/**
 * Which kinds each role sees and works on [CONFIRM] (the contract leaves it to this service):
 * support the customer's and the vendor phone's blocks, finance the money, ops the vendor phone's.
 * The database holds the same list (0048, review_items policies); the real tests compare the two.
 */
export const KINDS_BY_ROLE: Readonly<Record<StaffRole, readonly ReviewItemKind[]>> = {
  owner: [
    "sim_change",
    "not_me",
    "vendor_command_lock",
    "exposure_limit",
    "chargeback",
    "inactive_reset",
    "photo_refund_review",
    "wallet_close_remainder",
    "erasure_overdue",
  ],
  support: [
    "sim_change",
    "not_me",
    "vendor_command_lock",
    "exposure_limit",
    "inactive_reset",
    "photo_refund_review",
    "erasure_overdue",
  ],
  finance: ["chargeback", "photo_refund_review", "wallet_close_remainder"],
  ops: ["vendor_command_lock"],
};

const view = (item: ItemRow): ReviewItem => ({
  id: item.id,
  kind: item.kind,
  subjectType: item.subjectType,
  subjectId: item.subjectId,
  openedBy: item.openedBy,
  reason: item.reason,
  status: item.status,
  ...(item.assigneeId === undefined ? {} : { assigneeId: item.assigneeId }),
  slaDueAt: item.slaDueAt.toISOString(),
  ...(item.resolution === undefined ? {} : { resolution: item.resolution }),
  createdAt: item.createdAt.toISOString(),
  ...(item.resolvedAt === undefined ? {} : { resolvedAt: item.resolvedAt.toISOString() }),
});

/** The last item of a page: its deadline and id, the queue's order. */
const cursorOf = (item: ItemRow): string =>
  base64Url(new TextEncoder().encode(`${item.slaDueAt.toISOString()}|${item.id}`));
function afterOf(cursor: string): { slaDueAt: Date; id: string } {
  let text: string;
  try {
    text = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
  } catch {
    throw refuse("VALIDATION_FAILED");
  }
  const [due = "", id = "", ...more] = text.split("|");
  const slaDueAt = new Date(due);
  if (Number.isNaN(slaDueAt.getTime()) || !isUuid(id) || more.length > 0) {
    throw refuse("VALIDATION_FAILED");
  }
  return { slaDueAt, id };
}

export async function listReviewItems(
  deps: Deps,
  input: Input<"listReviewItems">,
): Promise<{ items: ReviewItem[]; nextCursor?: string }> {
  const { actor, status, kind, assignee, page } = input;
  const own = KINDS_BY_ROLE[actor.role];
  if (kind !== undefined && !own.includes(kind)) throw refuse("FORBIDDEN");
  const found = await deps.store.tx(staffRole(actor), (tx) =>
    tx.items({
      kinds: kind === undefined ? own : [kind],
      status,
      assignee,
      staffId: actor.id,
      after: page.cursor === undefined ? undefined : afterOf(page.cursor),
      limit: page.limit + 1,
    }),
  );
  const items = found.slice(0, page.limit);
  const last = items.at(-1);
  return {
    items: items.map(view),
    ...(found.length > page.limit && last !== undefined ? { nextCursor: cursorOf(last) } : {}),
  };
}

/** What the audit log keeps of an item: never its reason, its resolution or a phone number. */
export const audited = (item: ItemRow) => ({
  status: item.status,
  ...(item.assigneeId === undefined ? {} : { assigneeId: item.assigneeId }),
});

/** A keyed change to one unresolved item of the caller's kinds, with its audit line. */
async function change(
  deps: Deps,
  method: "assignReviewItem" | "resolveReviewItem",
  input: Input<"assignReviewItem"> | Input<"resolveReviewItem">,
  correlationId: string,
  action: string,
  save: (tx: Tx, at: Date) => Promise<ItemRow>,
): Promise<ReviewItem> {
  return keyedWrite(deps, {
    method,
    input,
    work: async (tx) => {
      const item = await tx.itemForUpdate(input.reviewItemId);
      // The database shows a role its own kinds only, so another's reads as not there; were it
      // ever to show one, the code refuses it by itself.
      if (item === undefined) throw refuse("NOT_FOUND");
      if (!KINDS_BY_ROLE[input.actor.role].includes(item.kind)) throw refuse("FORBIDDEN");
      if (item.status === "resolved") throw refuse("INVALID_TRANSITION");
      const at = new Date(deps.now());
      const saved = await save(tx, at);
      await tx.audit({
        actor: auditActor(input.actor),
        action,
        targetType: "review_item",
        targetId: item.id,
        before: audited(item),
        after: audited(saved),
        correlationId,
        at,
      });
      return view(saved);
    },
  });
}

/**
 * The item is taken by the caller, or handed to a colleague (from someone else too).
 * [CONFIRM] nothing tells this service who is on staff, so the colleague's id is not checked.
 */
export const assignReviewItem = (
  deps: Deps,
  input: Input<"assignReviewItem">,
  correlationId: string,
): Promise<ReviewItem> =>
  change(deps, "assignReviewItem", input, correlationId, "review_item.assigned", (tx) =>
    tx.assignItem(input.reviewItemId, input.assigneeId),
  );

/** An item nobody had becomes the one's who resolves it. */
export const resolveReviewItem = (
  deps: Deps,
  input: Input<"resolveReviewItem">,
  correlationId: string,
): Promise<ReviewItem> =>
  change(deps, "resolveReviewItem", input, correlationId, "review_item.resolved", (tx, at) =>
    tx.resolveItem(input.reviewItemId, {
      resolution: input.resolution,
      resolvedBy: input.actor.id,
      resolvedAt: at,
    }),
  );

/** An audit line about an item, from the event that caused it. */
export const itemAudit = (
  tx: Tx,
  event: Envelope,
  itemId: string,
  at: Date,
  action: string,
  change: { before?: unknown; after: unknown },
): Promise<void> =>
  tx.audit({
    actor: { kind: "system" },
    action,
    targetType: "review_item",
    targetId: itemId,
    ...change,
    correlationId: event.correlationId,
    at,
  });

/**
 * Opens an item from an event, with its audit line; false when the same alarm (its kind, subject
 * and `alarm`) already has an unresolved one. Only an event on its sender's own lane opens items
 * (D-058), so its actor is who the item says opened it.
 */
export async function openItem(
  tx: Tx,
  event: Envelope,
  item: Omit<NewItem, "id" | "openedBy">,
): Promise<boolean> {
  await tx.lock("review_item", `${item.kind}:${item.subjectId}`);
  if ((await tx.unresolvedItem(item)) !== undefined) return false;
  const id = uuidv7();
  await tx.insertItem({ ...item, id, openedBy: event.actor });
  await tx.audit({
    actor: event.actor,
    action: "review_item.opened",
    targetType: "review_item",
    targetId: id,
    after: { kind: item.kind, status: "open", eventId: event.id },
    correlationId: event.correlationId,
    at: item.createdAt,
  });
  return true;
}

const OVERDUE_BATCH = 100;

/**
 * Reports each unresolved item past its deadline, by id and kind: once a day until it is resolved,
 * and a chargeback at error from the day of Stripe's own deadline on, that day at the latest from
 * its first sweep. Nothing but a log line exists yet: it reaches nobody by itself.
 * The lines are written before the transaction that marks the items commits, so a crash can repeat
 * a report but never lose one.
 */
export async function reportOverdue(deps: Deps, log: Logger): Promise<void> {
  await deps.store.tx(
    SYSTEM,
    async (tx) => {
      const late = await tx.takeOverdue(new Date(deps.now()), OVERDUE_BATCH);
      for (const { id, kind, evidenceDue } of late) {
        if (evidenceDue) log.error("chargeback_evidence_due", { itemId: id, kind });
        else log.warn("review_item_overdue", { itemId: id, kind });
      }
    },
    "write",
  );
}
