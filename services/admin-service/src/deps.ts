import type { Envelope, EventDef, StaffActor } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import { hex } from "./lib/bytes";
import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type { Actor, AuditEntry, Store, Tx } from "./store";

/** The settings value in CONFIG_KV (`settings:v1`, D-057): one text, read and replaced whole. */
export interface SettingsCache {
  get(): Promise<string | null>;
  put(value: string): Promise<void>;
}

export interface Deps {
  store: Store;
  now: () => number;
  logger: (correlationId: string) => Logger;
  cache: SettingsCache;
}

export const SYSTEM: Actor = { kind: "system" };
export const staffRole = (actor: StaffActor): Actor => ({
  kind: "staff",
  id: actor.id,
  role: actor.role,
});
/** The staff member an audit line names. */
export const auditActor = (actor: StaffActor): AuditEntry["actor"] => ({
  kind: "staff",
  id: actor.id,
});

/** Writes an event to the outbox in the transaction that made the change. */
export async function emit<Type extends string, Data extends z.ZodType>(
  tx: Tx,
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

/** SHA-256 of the input without its key, keys sorted, so a retry is recognised field for field. */
export async function requestHash(input: Record<string, unknown>): Promise<string> {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => key !== "idempotencyKey")
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, inner]) => [key, canonical(inner)]),
      );
    }
    return value;
  };
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(input)));
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

/**
 * A staff member's keyed write (golden rule 9): a retry with the same key and the same input
 * answers what the first answered, and changes nothing; the same key with another input is
 * IDEMPOTENCY_KEY_REUSED. A key is its staff member's own: a colleague's equal key is a request of
 * theirs. One transaction, under a lock on the key, holds the work, its audit lines and the
 * answer. A refusal records nothing.
 */
export async function keyedWrite<T>(
  deps: Pick<Deps, "store">,
  options: {
    method: string;
    input: Record<string, unknown> & { actor: StaffActor; idempotencyKey: string };
    work: (tx: Tx) => Promise<T>;
  },
): Promise<T> {
  const { method, input, work } = options;
  const { actor, idempotencyKey } = input;
  const hash = await requestHash(input);
  return deps.store.tx(
    staffRole(actor),
    async (tx) => {
      await tx.lock(method, `${actor.id}:${idempotencyKey}`);
      const prior = await tx.keyed(actor.id, method, idempotencyKey);
      if (prior !== undefined) {
        if (prior.requestHash !== hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
        return prior.response as T;
      }
      const response = await work(tx);
      await tx.putKeyed(actor.id, method, idempotencyKey, {
        requestHash: hash,
        response: JSON.parse(JSON.stringify(response)) as unknown,
      });
      return response;
    },
    "write",
  );
}
