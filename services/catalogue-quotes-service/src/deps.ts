import { vendorServiceMethods } from "@heydovo/contracts";
import type { Envelope, EventDef, VendorActor } from "@heydovo/contracts";
import { buildEnvelope, createRpcClient } from "@heydovo/sdk";
import type { RpcClient, RpcStub } from "@heydovo/sdk";
import type { z } from "zod";

import { hex } from "./lib/bytes";
import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type { RestrictedWords } from "./restricted-words";
import type { Actor, Store, Tx } from "./store";

/** vendor-service as this service calls it (packages/sdk client; its caller table). */
export type Vendors = RpcClient<
  typeof vendorServiceMethods,
  "listCandidates" | "getVendor" | "getAvailability"
>;

/**
 * The search embedding provider (§2). `model` names the vectors it makes; a query is compared
 * only with vectors of the same model and size. Throws when it cannot answer: search then falls
 * back to full text and the job tries again later. It must answer or throw well within 10 minutes,
 * the job's first retry (src/db.ts JOBS_CLAIM_SQL): later, another run would pay for it again.
 */
export interface Embedder {
  readonly model: string;
  embed(text: string, log: Logger): Promise<number[]>;
}

/**
 * Re-encodes a photo to the two copies kept (D-209): `large` for a customer's message, `small` a
 * square for the portal's own pages, both JPEG. Undefined when the bytes are not a picture that can
 * be read; throws when the service itself fails (its own error, with a numeric `code`).
 */
export interface Pictures {
  encode(bytes: Uint8Array): Promise<{ large: Uint8Array; small: Uint8Array } | undefined>;
}

/** The private product-images bucket. */
export interface PhotoStorage {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | undefined>;
  delete(keys: readonly string[]): Promise<void>;
}

export interface Deps {
  store: Store;
  now: () => number;
  logger: (correlationId: string) => Logger;
  vendors: Vendors;
  /** Without it (the model is [CONFIRM]) search is full text only and jobs wait. */
  embedder: Embedder | undefined;
  pictures: Pictures;
  photos: PhotoStorage;
  /** The words for age-restricted goods (src/restricted-words.ts). */
  restricted: RestrictedWords;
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

/**
 * May this actor act on this location? An owner on every location of its own store, whatever its
 * staff record lists (D-199: the record vendor-service makes at `apply` lists none); a manager and
 * staff only on the locations of their record. For an owner this says nothing about whose location
 * it is: a product's own row does, or `ownLocation` for one named in the input.
 */
export const inScope = (actor: VendorActorIn, locationId: string): boolean =>
  actor.role === "owner" || actor.locationIds.includes(locationId);

/**
 * NOT_FOUND unless the location named is the store's own. vendor-service has the store's locations;
 * a manager's come from it already, on the verified actor, so only an owner's is asked about. Never
 * called inside a database transaction.
 */
export async function ownLocation(
  deps: Pick<Deps, "vendors">,
  actor: VendorActorIn,
  locationId: string,
  correlationId: string,
): Promise<void> {
  if (!inScope(actor, locationId)) throw refuse("NOT_FOUND");
  if (actor.role !== "owner") return;
  const store = await deps.vendors.getVendor({ vendorId: actor.vendorId }, { correlationId });
  if (!store.locations.some((l) => l.locationId === locationId)) throw refuse("NOT_FOUND");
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
 * The lock (`Tx.lockKey`) a customer's quote request and the closing of their account both take, so
 * one waits for the other: a request that comes first is there for the closing to erase, and one
 * that comes second finds the account closed. One order: a request takes its key's lock, then this
 * one, before it touches a quote; a closing takes only this one, before any row.
 */
export const closingLock = (userId: string): [method: string, key: string] => ["closing", userId];

/**
 * A keyed write (golden rule 9): a retry with the same key and the same input answers what the
 * first answered and changes nothing; the same key with another input is IDEMPOTENCY_KEY_REUSED;
 * a refusal records nothing. `prepare` (a call to another service) runs outside any transaction and
 * only when the key is new; `work` runs in the transaction that records the answer, under a lock on
 * the key, as `actor` (RLS).
 */
export async function keyedWrite<T, P = undefined>(
  deps: Pick<Deps, "store">,
  options: {
    actor: Actor;
    method: string;
    input: Record<string, unknown> & { idempotencyKey: string };
    prepare?: () => Promise<P>;
    work: (tx: Tx, prepared: P) => Promise<T>;
  },
): Promise<T> {
  const { actor, method, input, prepare } = options;
  const hash = await requestHash(input);
  const owner =
    actor.kind === "user"
      ? { userId: actor.userId }
      : actor.kind === "vendor"
        ? { vendorId: actor.vendorId }
        : {};
  const replay = async (tx: Tx): Promise<{ response: T } | undefined> => {
    const prior = await tx.keyed(method, input.idempotencyKey);
    if (prior === undefined) return undefined;
    if (prior.requestHash !== hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
    return { response: prior.response as T };
  };
  if (prepare !== undefined) {
    const first = await deps.store.tx(actor, replay);
    if (first !== undefined) return first.response;
  }
  const prepared = (prepare === undefined ? undefined : await prepare()) as P;
  return deps.store.tx(
    actor,
    async (tx) => {
      await tx.lockKey(method, input.idempotencyKey);
      const prior = await replay(tx);
      if (prior !== undefined) return prior.response;
      const response = await options.work(tx, prepared);
      await tx.putKeyed(method, input.idempotencyKey, owner, {
        requestHash: hash,
        response: JSON.parse(JSON.stringify(response)) as unknown,
      });
      return response;
    },
    "write",
  );
}
