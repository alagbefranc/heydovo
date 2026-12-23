import { EVENTS, privacyEvents, userServiceEvents, vendorServiceEvents } from "@heydovo/contracts";
import type { Envelope } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";

import { closingLock, emit, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { refuse } from "./refuse";
import type { Tx } from "./store";

/**
 * The events this service consumes, each handled once (the envelope id recorded in the handler's
 * own transaction, as packages/sdk `processOnce`), in any order: the vendor status is forward
 * only by the event's time, so a late event never moves it back.
 * - vendor.applied, approved, paused, resumed and status_changed: the status cache behind RLS and
 *   search (D-040); vendor-service sends vendor.status_changed for every change of status.
 *   `vendor.paused` / `vendor.resumed` of one location (with `locationId`) are ignored here,
 *   whatever status they carry; listCandidates leaves a paused store out. At the same instant a
 *   status that is not approved wins.
 * - user.closed: marks the account closed (`closed_users`, so no later request puts anything
 *   back), erases the user's quote descriptions, photo keys, vendors' notes and keyed answers, ends
 *   their open quotes with no event, and answers `privacy.erasure_completed`, all in one
 *   transaction (§22, D-212), also when there was nothing to erase: user-service waits for every
 *   service's answer. The photo files themselves are messaging-gateway's to erase. It is taken on
 *   trust: whoever can write to this ordinary inbox (any of our Workers, scripts/check-bindings.mjs)
 *   could send one, the same limit as every other service that takes it but messaging-gateway,
 *   which asks user-service first.
 * - vendor.updated: acknowledged, nothing to do here. The status it carries is not taken: it is
 *   read without a lock while staff may be pausing the store, so it can be older than its time says.
 * - vendor.document_expiring / vendor.document_expired: acknowledged, nothing to do here:
 *   listCandidates (vendor-service) already leaves out a vendor whose required documents are not
 *   valid (§1 step 1), and the categories it pauses are vendor-service's to change.
 * Sent here and passed over (`notActedOn`): review.created and review.hidden (ratings come from
 * vendor-service's profile, which keeps the stats), settings.changed (weights are read from this
 * service's own table each search) and flag.changed.
 */

const VENDOR_EVENTS = [
  vendorServiceEvents["vendor.applied"],
  vendorServiceEvents["vendor.approved"],
  vendorServiceEvents["vendor.paused"],
  vendorServiceEvents["vendor.resumed"],
  vendorServiceEvents["vendor.status_changed"],
] as const;

const NOTED_EVENTS = [
  vendorServiceEvents["vendor.updated"],
  vendorServiceEvents["vendor.document_expiring"],
  vendorServiceEvents["vendor.document_expired"],
] as const;

export const CONSUMED = [
  ...VENDOR_EVENTS.map((d) => d.type),
  ...NOTED_EVENTS.map((d) => d.type),
  "user.closed",
] as const;

/** A message's type when the contract has it; never a body's own text. */
export function contractType(body: unknown): keyof typeof EVENTS | undefined {
  const type = (body as { type?: unknown } | null)?.type;
  return typeof type === "string" && Object.hasOwn(EVENTS, type)
    ? (type as keyof typeof EVENTS)
    : undefined;
}

/**
 * Whether the contract sends this event to this service. The inbox takes nothing else, handled
 * here or not: an unknown type, or one meant for another service, is retried into the dead-letter
 * queue, where a wrong message shows.
 */
export function sentHere(body: unknown): boolean {
  const type = contractType(body);
  if (type === undefined) return false;
  return (EVENTS[type].consumers as readonly string[]).includes("catalogue-quotes-service");
}

/** An event sent here that this service does not act on: its type, so the inbox acknowledges it. */
export function notActedOn(body: unknown): string | undefined {
  const type = contractType(body);
  if (type === undefined || !sentHere(body)) return undefined;
  return (CONSUMED as readonly string[]).includes(type) ? undefined : type;
}

type Handler = (tx: Tx, deps: Deps, event: Envelope) => Promise<void>;

const vendorStatus: Handler = async (tx, _deps, event) => {
  const data = event.data as {
    vendorId: string;
    kind: "product" | "service";
    status: never;
    locationId?: string;
  };
  // A pause or resume of one location is not the vendor's status: whatever `status` it carries,
  // it changes nothing here (listCandidates leaves a paused store out).
  if (data.locationId !== undefined) return;
  await tx.setVendorStatus(data.vendorId, data.kind, data.status, new Date(event.occurredAt));
};

const userClosed: Handler = async (tx, deps, event) => {
  const { userId, closedAt } = event.data as { userId: string; closedAt: string };
  const at = new Date(deps.now());
  await tx.lockKey(...closingLock(userId));
  await tx.closeUser(userId, new Date(closedAt));
  const erased = await tx.eraseUserQuotes(userId, at);
  const keys = await tx.deleteUserKeyed(userId);
  await emit(tx, deps.now, privacyEvents["privacy.erasure_completed"], {
    data: { userId, service: "catalogue-quotes-service" },
    actor: { kind: "system" },
    correlationId: event.correlationId,
    idempotencyKey: `erasure:catalogue-quotes-service:${userId}`,
  });
  deps.logger(event.correlationId).info("erasure_done", { eventId: event.id, erased, keys });
};

// Nothing to change here (see above); recorded once, so it is not retried and dead-lettered.
const acknowledged: Handler = () => Promise.resolve();

const HANDLERS = new Map<
  string,
  {
    def:
      | (typeof VENDOR_EVENTS)[number]
      | (typeof NOTED_EVENTS)[number]
      | (typeof userServiceEvents)["user.closed"];
    run: Handler;
  }
>([
  ...VENDOR_EVENTS.map((def) => [def.type, { def, run: vendorStatus }] as const),
  ...NOTED_EVENTS.map((def) => [def.type, { def, run: acknowledged }] as const),
  ["user.closed", { def: userServiceEvents["user.closed"], run: userClosed }],
]);

/**
 * One queue message: "processed" or "duplicate"; VALIDATION_FAILED for a message that breaks its
 * contract or is not an event this service consumes (dead-letter it).
 */
export async function handleEvent(deps: Deps, body: unknown): Promise<"processed" | "duplicate"> {
  const type =
    body !== null && typeof body === "object"
      ? (body as Record<string, unknown>)["type"]
      : undefined;
  const entry = typeof type === "string" ? HANDLERS.get(type) : undefined;
  if (entry === undefined) throw refuse("VALIDATION_FAILED");
  const parsed = parseEvent(entry.def as never, body);
  if (!parsed.ok) throw refuse("VALIDATION_FAILED");
  const event = parsed.event as unknown as Envelope;
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      if (!(await tx.recordEvent(event.id))) return "duplicate";
      await entry.run(tx, deps, event);
      return "processed";
    },
    "write",
  );
}
