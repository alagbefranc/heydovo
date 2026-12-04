import { vendorServiceMethods } from "@heydovo/contracts";
import type { Envelope, EventDef, VendorActor } from "@heydovo/contracts";
import { buildEnvelope, createRpcClient } from "@heydovo/sdk";
import type { RpcClient, RpcStub } from "@heydovo/sdk";
import type { z } from "zod";

import { hex } from "./lib/bytes";
import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type { Actor, Store, Tx } from "./store";

/** vendor-service as this service calls it (packages/sdk client; its caller table). */
export type Vendors = RpcClient<
  typeof vendorServiceMethods,
  "listCandidates" | "getVendor" | "getAvailability"
>;

/**
 * The search embedding provider (§2). `model` names the vectors it makes; a query is compared
 * only with vectors of the same model and size. Throws when it cannot answer: search then falls
 * back to full text and the job tries again later.
 */
export interface Embedder {
  readonly model: string;
  embed(text: string, log: Logger): Promise<number[]>;
}

export interface Deps {
  store: Store;
  now: () => number;
  logger: (correlationId: string) => Logger;
  vendors: Vendors;
  /** Without it (the model is [CONFIRM]) search is full text only and jobs wait. */
  embedder: Embedder | undefined;
}

/**
 * vendor-service through its `CatalogueApi` binding (wrangler.jsonc, VENDOR_SERVICE), with
 * packages/sdk's client: input and output checked against packages/contracts, this service's
 * caller table, a timeout and the retries the sdk allows for a read. A failure throws: search
 * answers UNAVAILABLE, never a list without vendor-service's filter.
 */
export const vendorsFrom = (stub: RpcStub): Vendors =>
  createRpcClient(vendorServiceMethods, stub, {
    caller: "catalogue-quotes-service",
    methods: ["listCandidates", "getVendor", "getAvailability"],
  });

export const SYSTEM: Actor = { kind: "system" };
export const userActor = (userId?: string): Actor => ({ kind: "user", userId });

type VendorActorIn = z.infer<typeof VendorActor>;

export const vendorActor = (actor: VendorActorIn): Actor => ({
  kind: "vendor",
  vendorId: actor.vendorId,
  role: actor.role,
  status: actor.vendorStatus,
});

/**
 * A vendor write: only an approved vendor (RLS says so too), and only the roles given
 * (api-gateway checks the route's roles first; this is defence in depth).
 */
export function mayWrite(actor: VendorActorIn, roles: readonly string[]): void {
  if (actor.vendorStatus !== "approved" || !roles.includes(actor.role)) throw refuse("FORBIDDEN");
}

/** The envelope actor of a vendor's action: the staff member and the door it came through. */
export const vendorEnvelopeActor = (actor: VendorActorIn): Envelope["actor"] => ({
  kind: "vendor",
  id: actor.id,
  via: actor.via,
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
 * A keyed write (golden rule 9): a retry with the same key and the same input answers what the
 * first answered and changes nothing; the same key with another input is IDEMPOTENCY_KEY_REUSED;
 * a refusal records nothing. `work` runs in the transaction that records the answer, under a lock
 * on the key, as `actor` (RLS).
 */
export async function keyedWrite<T>(
  deps: Pick<Deps, "store">,
  options: {
    actor: Actor;
    method: string;
    input: Record<string, unknown> & { idempotencyKey: string };
    work: (tx: Tx) => Promise<T>;
  },
): Promise<T> {
  const { actor, method, input } = options;
  const hash = await requestHash(input);
  const owner =
    actor.kind === "user"
      ? { userId: actor.userId }
      : actor.kind === "vendor"
        ? { vendorId: actor.vendorId }
        : {};
  return deps.store.tx(
    actor,
    async (tx) => {
      await tx.lockKey(method, input.idempotencyKey);
      const prior = await tx.keyed(method, input.idempotencyKey);
      if (prior !== undefined) {
        if (prior.requestHash !== hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
        return prior.response as T;
      }
      const response = await options.work(tx);
      await tx.putKeyed(method, input.idempotencyKey, owner, {
        requestHash: hash,
        response: JSON.parse(JSON.stringify(response)) as unknown,
      });
      return response;
    },
    "write",
  );
}
