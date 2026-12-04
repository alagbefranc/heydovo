import { userServiceEvents, vendorServiceEvents } from "@heydovo/contracts";
import type { Envelope } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";

import { SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { refuse } from "./refuse";
import type { Tx } from "./store";

/**
 * The events this service consumes, each handled once (the envelope id recorded in the handler's
 * own transaction, as packages/sdk `processOnce`), in any order: the vendor status is forward
 * only by the event's time, so a late event never moves it back.
 * - vendor.* (vendor-service lists this service as a consumer): the status cache behind RLS and
 *   search (D-040). `vendor.paused` / `vendor.resumed` of one location (with `locationId`) are
 *   ignored here, whatever status they carry; listCandidates leaves a paused store out. At the
 *   same instant a status that is not approved wins.
 * - user.closed: erases the user's quote descriptions and photo keys (§22). shortcut: this
 *   service is not yet among `user.closed`'s consumers nor `privacy.erasure_completed`'s producers
 *   in packages/contracts (a contract change, owner's OK first), so the handler is built and
 *   tested but no queue delivers it, and it answers no `privacy.erasure_completed` yet.
 * - vendor.document_expiring / vendor.document_expired: acknowledged, nothing to do here:
 *   listCandidates (vendor-service) already leaves out a vendor whose required documents are not
 *   valid (§1 step 1), and the categories it pauses are vendor-service's to change.
 * Not consumed (shortcut): review.created (ratings come from vendor-service's profile, which keeps
 * the stats) and settings.changed (weights are read from this service's own table each search).
 * No queue consumer is bound yet (as user-service): wrangler.jsonc names none.
 */

const VENDOR_EVENTS = [
  vendorServiceEvents["vendor.applied"],
  vendorServiceEvents["vendor.approved"],
  vendorServiceEvents["vendor.paused"],
  vendorServiceEvents["vendor.resumed"],
  vendorServiceEvents["vendor.status_changed"],
  vendorServiceEvents["vendor.updated"],
] as const;

const DOCUMENT_EVENTS = [
  vendorServiceEvents["vendor.document_expiring"],
  vendorServiceEvents["vendor.document_expired"],
] as const;

export const CONSUMED = [
  ...VENDOR_EVENTS.map((d) => d.type),
  ...DOCUMENT_EVENTS.map((d) => d.type),
  "user.closed",
] as const;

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
  const { userId } = event.data as { userId: string };
  const at = new Date(deps.now());
  const erased = await tx.eraseUserQuotes(userId, at);
  const keys = await tx.deleteUserKeyed(userId);
  deps.logger(event.correlationId).info("erasure_done", { eventId: event.id, erased, keys });
};

// Nothing to change here (see above); recorded once, so it is not retried and dead-lettered.
const acknowledged: Handler = () => Promise.resolve();

const HANDLERS = new Map<
  string,
  {
    def:
      | (typeof VENDOR_EVENTS)[number]
      | (typeof DOCUMENT_EVENTS)[number]
      | (typeof userServiceEvents)["user.closed"];
    run: Handler;
  }
>([
  ...VENDOR_EVENTS.map((def) => [def.type, { def, run: vendorStatus }] as const),
  ...DOCUMENT_EVENTS.map((def) => [def.type, { def, run: acknowledged }] as const),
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
