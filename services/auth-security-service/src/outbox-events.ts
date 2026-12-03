import { authSecurityEvents } from "@heydovo/contracts";
import type { Envelope, EventDef } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import type { PinTx } from "./pin-store";

/**
 * Writes one event to `authsec.outbox` inside the transaction that made the change (packages/sdk
 * outbox). The envelope is checked against the event's contract by `buildEnvelope`. No event
 * carries a PIN, a one-time code or a link token (packages/contracts, "Secrets").
 */
export async function writeOutboxEvent<Type extends string, Data extends z.ZodType>(
  tx: Pick<PinTx, "writeEvent">,
  now: () => number,
  def: EventDef<Type, Data>,
  event: {
    data: z.input<Data>;
    actor: Envelope["actor"];
    correlationId: string;
    idempotencyKey: string;
  },
): Promise<void> {
  await tx.writeEvent(buildEnvelope(def, event, now));
}

/** Whether a factor counts now, and the confirmed address an alert about a change goes to. */
export interface FactorsNow {
  counted: boolean;
  address?: { addressHash: string; keyVersion: number } | undefined;
}

/**
 * `security.factor_changed` (D-079): notification-service texts the undo link and emails the
 * address named by its keyed hash, the one confirmed when the change was made (D-099 item 1).
 */
export function factorChangedData(
  userId: string,
  factor: "passkey" | "email",
  change: "added" | "removed",
  address: FactorsNow["address"],
) {
  return {
    userId,
    factor,
    change,
    ...(address === undefined
      ? {}
      : { addressHash: address.addressHash, addressKeyVersion: address.keyVersion }),
  };
}

/**
 * The outbox event a waiting factor is added with (D-096 item 3): `security.factor_added` for a
 * first factor (the cancel text), `security.factor_changed` when a factor already counted.
 */
export function factorAdded(
  now: () => number,
  userId: string,
  factor: "passkey" | "email",
  factorId: string,
  correlationId: string,
  before: FactorsNow = { counted: false },
): Envelope {
  const base = { actor: { kind: "user" as const, id: userId }, correlationId };
  return before.counted
    ? buildEnvelope(
        authSecurityEvents["security.factor_changed"],
        {
          ...base,
          data: factorChangedData(userId, factor, "added", before.address),
          idempotencyKey: `security.factor_changed:added:${factorId}`,
        },
        now,
      )
    : buildEnvelope(
        authSecurityEvents["security.factor_added"],
        { ...base, data: { userId, factor }, idempotencyKey: `security.factor_added:${factorId}` },
        now,
      );
}
