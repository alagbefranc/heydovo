import type { Envelope, EventDef, Settings } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import { hex } from "./lib/bytes";
import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type { Actor, KeyOwner, Store, Tx } from "./store";

/**
 * The private R2 `evidence` bucket (EVIDENCE_BUCKET, docs/ENV.md). This service never serves a
 * file: it checks a key exists when a dispute names it, and deletes it when its time is up.
 */
export interface EvidenceBucket {
  exists(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<void>;
}

/** r2-backup's `EvidenceCopiesApi.eraseCopies` (D-061): 1 to 100 keys a call. */
export interface EvidenceCopies {
  eraseCopies(input: {
    keys: string[];
    idempotencyKey: string;
  }): Promise<{ copiesDeleted: number }>;
}

export type DisputeSettings = Pick<Settings, "refundTwoPersonThresholdCents">;

export interface Deps {
  store: Store;
  now: () => number;
  logger: (correlationId: string) => Logger;
  evidence: EvidenceBucket;
  copies: EvidenceCopies;
  settings: DisputeSettings;
}

/** What a log line says of a failure: its kind, never its message. */
export const errorType = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;

/** Its SQLSTATE, when the database gave one. */
export const sqlState = (error: unknown): string | undefined => {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as Record<string, unknown>)["code"];
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
};

export const SYSTEM: Actor = { kind: "system" };
export const userActor = (userId: string): Actor => ({ kind: "user", userId });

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

/** Whose keyed answer a write's is: the RLS owner of its idempotency row. */
export function keyOwner(actor: Actor): KeyOwner {
  if (actor.kind === "user") return { userId: actor.userId };
  if (actor.kind === "vendor") return { vendorId: actor.vendorId };
  return {};
}

/**
 * A keyed write (golden rule 9): a retry with the same key and the same input answers what the
 * first answered, and changes nothing; the same key with another input is IDEMPOTENCY_KEY_REUSED.
 * `prepare` runs outside any transaction (an R2 check) only when the key is new; `work` runs in
 * the transaction that records the answer, under a lock on the key. A refusal records nothing.
 */
export async function keyedWrite<P, T>(
  deps: Pick<Deps, "store">,
  options: {
    actor: Actor;
    method: string;
    input: Record<string, unknown> & { idempotencyKey: string };
    prepare?: () => Promise<P>;
    work: (tx: Tx, prepared: P) => Promise<T>;
  },
): Promise<T> {
  const { actor, method, input } = options;
  const hash = await requestHash(input);
  const replay = (prior: { requestHash: string; response: unknown } | undefined) => {
    if (prior === undefined) return undefined;
    if (prior.requestHash !== hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
    return { response: prior.response as T };
  };
  const first = replay(await deps.store.tx(actor, (tx) => tx.keyed(method, input.idempotencyKey)));
  if (first !== undefined) return first.response;
  const prepared = (options.prepare === undefined ? undefined : await options.prepare()) as P;
  return deps.store.tx(
    actor,
    async (tx) => {
      await tx.lockKey(method, input.idempotencyKey);
      const again = replay(await tx.keyed(method, input.idempotencyKey));
      if (again !== undefined) return again.response;
      const response = await options.work(tx, prepared);
      await tx.putKeyed(method, input.idempotencyKey, keyOwner(actor), {
        requestHash: hash,
        response: JSON.parse(JSON.stringify(response)) as unknown,
      });
      return response;
    },
    "write",
  );
}

/** The transaction lock every deletion of original evidence and every chargeback's arrival take. */
export const EVIDENCE_LOCK = ["evidence", "all"] as const;
/**
 * The lock a customer's erasure and a new order, review or dispute that names them take. Their
 * message in a dispute needs none: it is written under that dispute's row lock while the dispute is
 * open, which holds the erasure, and the dispute can only close (so the erasure run) after it.
 */
export const erasureLock = (userId: string) => ["erasure", userId] as const;
