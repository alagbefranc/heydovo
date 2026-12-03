import { authSecurityEvents, privacyEvents, userServiceEvents } from "@heydovo/contracts";
import type { Envelope, EventDef } from "@heydovo/contracts";
import { parseEvent, stepKey } from "@heydovo/sdk";

import { verifyIfComplete } from "./accounts";
import { emit, isFrozen, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { recordErasureAnswer, tombstone } from "./privacy";
import { refuse } from "./refuse";
import type { Tx, UserRow } from "./store";

/**
 * The events this service consumes, each handled once (the envelope id recorded in the handler's
 * own transaction, packages/sdk `processOnce`), in any order (no handler relies on another's).
 * Every one lists user-service as a consumer in packages/contracts (the block events since D-104
 * item 2); auth-security's arrive on the `user-service-from-auth-security` lane (D-058).
 * shortcut: the handlers are built, no queue consumer is bound yet (as auth-security's).
 */
export const CONSUMED = {
  "auth.phone_verified": authSecurityEvents["auth.phone_verified"],
  "pin.set": authSecurityEvents["pin.set"],
  "security.block_set": authSecurityEvents["security.block_set"],
  "security.block_lifted": authSecurityEvents["security.block_lifted"],
  "privacy.erasure_completed": privacyEvents["privacy.erasure_completed"],
} as const;

type Handler = (tx: Tx, deps: Deps, event: Envelope, correlationId: string) => Promise<void>;

const HANDLERS: Record<keyof typeof CONSUMED, Handler> = {
  "auth.phone_verified": async (tx, deps, event, correlationId) => {
    const data = event.data as { userId: string; phoneE164: string };
    const user = await tx.user(data.userId, true);
    if (user === undefined || user.status === "closed") return;
    if (user.phoneE164 === undefined) {
      const holder = await tx.userByPhone(data.phoneE164);
      if (holder !== undefined) {
        await linkToHolder(tx, deps, user, holder.id, event, correlationId);
        return;
      }
      user.phoneE164 = data.phoneE164;
    } else if (user.phoneE164 !== data.phoneE164) {
      // The code went to another number than this account's: never marks its own verified.
      deps.logger(correlationId).error("phone_mismatch", { eventId: event.id });
      return;
    }
    if (user.pendingBsuid !== undefined) {
      await tx.linkBsuid(user.pendingBsuid, user.id);
      user.pendingBsuid = undefined;
    }
    user.phoneVerifiedAt ??= new Date(deps.now());
    await tx.saveUser(user);
    await verifyIfComplete(tx, deps, user, correlationId, stepKey(event.id, "verified"));
  },
  "pin.set": async (tx, deps, event, correlationId) => {
    const user = await tx.user((event.data as { userId: string }).userId, true);
    if (user === undefined || user.status === "closed") return;
    user.pinSetAt ??= new Date(deps.now());
    await tx.saveUser(user);
    await verifyIfComplete(tx, deps, user, correlationId, stepKey(event.id, "verified"));
  },
  "security.block_set": (tx, _deps, event) => countFreeze(tx, event, 1),
  "security.block_lifted": (tx, _deps, event) => countFreeze(tx, event, -1),
  "privacy.erasure_completed": async (tx, deps, event) => {
    const data = event.data as { userId: string; service: string };
    await recordErasureAnswer(tx, data.userId, data.service, new Date(deps.now()));
  },
};

/**
 * A BSUID-only account verified a number another account holds (D-104 item 5): the code proves the
 * phone, so the BSUID is linked to that account and the BSUID-only account is discarded (closed,
 * its own part erased, `user.closed` for the rest). Never merged: nothing it collected moves over.
 */
async function linkToHolder(
  tx: Tx,
  deps: Deps,
  user: UserRow,
  holderId: string,
  event: Envelope,
  correlationId: string,
): Promise<void> {
  const target = await tx.user(holderId, true);
  if (target === undefined || user.pendingBsuid === undefined) return;
  // D-106: the code alone proves the phone, not the account: its PIN too (auth-security checks it
  // and names the account whose PIN it was), only if that account still holds the number, and
  // never into a Frozen or suspended account. A refusal leaves the BSUID-only account as it is
  // and logs no number.
  const data = event.data as { holderUserId?: string };
  if (data.holderUserId !== target.id || isFrozen(target) || target.status === "suspended") {
    deps.logger(correlationId).error("phone_taken", { eventId: event.id });
    return;
  }
  const bsuid = user.pendingBsuid;
  await tombstone(tx, deps, user, {
    mode: "delete",
    actor: { kind: "system" },
    correlationId,
    idempotencyKey: stepKey(event.id, "discarded"),
  });
  await tx.eraseOwnPart(user.id);
  await recordErasureAnswer(tx, user.id, "user-service", new Date(deps.now()));
  await tx.linkBsuid(bsuid, target.id, true);
  target.phoneVerifiedAt ??= new Date(deps.now());
  await tx.saveUser(target);
  // The alert to the account's own number, with its "That wasn't me" link (notification-service).
  await emit(tx, deps.now, userServiceEvents["user.whatsapp_linked"], {
    data: { userId: target.id, linkedAt: new Date(deps.now()).toISOString() },
    actor: { kind: "system" },
    correlationId,
    idempotencyKey: stepKey(event.id, "whatsapp_linked"),
  });
  await verifyIfComplete(tx, deps, target, correlationId, stepKey(event.id, "verified"));
}

/**
 * A Frozen block on a user (§18): counted, since the events carry no block id. Never below 0, so a
 * lift with no freeze before it cannot cancel a later freeze (fails closed).
 */
async function countFreeze(tx: Tx, event: Envelope, step: 1 | -1): Promise<void> {
  const data = event.data as {
    subjectType: string;
    subjectId: string;
    kind: string;
    cause?: string;
  };
  if (data.subjectType !== "user" || data.kind !== "frozen") return;
  const user = await tx.user(data.subjectId, true);
  if (user === undefined || user.status === "closed") return;
  user.frozenCount = Math.max(0, user.frozenCount + step);
  await tx.saveUser(user);
  // "That wasn't me" (D-106): the WhatsApp identities linked with the PIN go.
  if (step === 1 && data.cause === "not_me") await tx.unlinkPinLinked(user.id);
}

export async function handleEvent(deps: Deps, body: unknown): Promise<"processed" | "duplicate"> {
  const type =
    body !== null && typeof body === "object"
      ? (body as Record<string, unknown>)["type"]
      : undefined;
  if (typeof type !== "string" || !Object.hasOwn(CONSUMED, type)) throw refuse("VALIDATION_FAILED");
  const name = type as keyof typeof CONSUMED;
  const parsed = parseEvent(CONSUMED[name] as EventDef, body);
  if (!parsed.ok) throw refuse("VALIDATION_FAILED");
  const event = parsed.event as Envelope;
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      if (!(await tx.recordEvent(event.id))) return "duplicate";
      await HANDLERS[name](tx, deps, event, event.correlationId);
      return "processed";
    },
    "write",
  );
}
