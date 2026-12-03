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

/** The outbox event a waiting factor is added with (D-096 item 3). */
export function factorAdded(
  now: () => number,
  userId: string,
  factor: "passkey" | "email",
  factorId: string,
  correlationId: string,
): Envelope {
  return buildEnvelope(
    authSecurityEvents["security.factor_added"],
    {
      data: { userId, factor },
      actor: { kind: "user", id: userId },
      correlationId,
      idempotencyKey: `security.factor_added:${factorId}`,
    },
    now,
  );
}
