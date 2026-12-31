import { Settings } from "@heydovo/contracts";
import type {
  Envelope,
  EventDef,
  TransitionConflict,
  authSecurityMethods,
  catalogueQuotesMethods,
  deliveryServiceMethods,
  userServiceMethods,
  vendorServiceMethods,
  walletPaymentsMethods,
} from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { RpcClient } from "@heydovo/sdk";
import type { z } from "zod";

import type { Alerter } from "./alerts";
import type { Logger } from "./lib/logger";
import { move } from "./machine";
import type { MachineKind } from "./machine";
import type { TaxRates } from "./money";
import { refuse } from "./refuse";
import { sha256Hex } from "./summary";
import type { Actor, KeyedRow, OrderRow, Store, Tx } from "./store";

/** The other services, each through its typed client (packages/sdk), limited to what this calls. */
export interface Clients {
  wallet: RpcClient<
    typeof walletPaymentsMethods,
    | "hold"
    | "capture"
    | "release"
    | "createPaymentLink"
    | "refund"
    | "compensateVendor"
    | "getDefaultCard"
  >;
  auth: RpcClient<
    typeof authSecurityMethods,
    "createSecureLink" | "getSpendAllowance" | "consumeSecureLinks"
  >;
  catalogue: RpcClient<typeof catalogueQuotesMethods, "getProducts" | "getService">;
  delivery: RpcClient<typeof deliveryServiceMethods, "quote" | "book" | "cancel">;
  vendors: RpcClient<
    typeof vendorServiceMethods,
    "getVendor" | "getPickupLocation" | "getAvailability" | "holdSlot" | "releaseSlot"
  >;
  users: RpcClient<typeof userServiceMethods, "getCourierContact" | "getDeliveryAddress">;
}

export const CLIENT_METHODS = {
  wallet: [
    "hold",
    "capture",
    "release",
    "createPaymentLink",
    "refund",
    "compensateVendor",
    "getDefaultCard",
  ] as const,
  auth: ["createSecureLink", "getSpendAllowance", "consumeSecureLinks"] as const,
  catalogue: ["getProducts", "getService"] as const,
  delivery: ["quote", "book", "cancel"] as const,
  vendors: [
    "getVendor",
    "getPickupLocation",
    "getAvailability",
    "holdSlot",
    "releaseSlot",
  ] as const,
  users: ["getCourierContact", "getDeliveryAddress"] as const,
};

/** A card saved in the Vault, as the summary names it (D-134, D-156): the Vault's id, never Stripe's. */
export interface SavedCard {
  cardId: string;
  brand: string;
  last4: string;
}

/** The customer's default card in the Vault (the wallet's `getDefaultCard`); undefined: none. */
export interface Vault {
  defaultCard(userId: string, correlationId: string): Promise<SavedCard | undefined>;
}

export interface Deps {
  store: Store;
  now: () => number;
  logger: (correlationId: string) => Logger;
  /** Tells staff, through a record in ops-monitor's KV (src/alerts.ts). */
  alert: Alerter;
  clients: Clients;
  vault: Vault;
  /**
   * POINTS_ENABLED (docs/ENV.md; the owner, 2026-12-07): an approval carrying Dovo Points confirms
   * the order only when true; otherwise it confirms nothing and no money moves (src/events.ts).
   */
  pointsEnabled: boolean;
  /**
   * BOOKINGS_LIFECYCLE_ENABLED (D-173; docs/ENV.md): a new booking (`createBookingDraft`,
   * `requestBookingConfirmation`), a booking's cancel, the hold deadline and erasure for bookings.
   * Payment safety and the slot's release are never behind it.
   */
  bookingsLifecycle: boolean;
  /**
   * NO_COURIER_OFFER_ENABLED (D-241, D-264; docs/ENV.md): the offer of pickup or a refund when no
   * courier can be had, its answers, its end and staff's `cause: "no_courier"` (src/no-courier.ts).
   */
  noCourierOffer: boolean;
  /** admin-service's settings (the KV cache, step 19); the contract's defaults until then. */
  settings: () => Promise<z.output<typeof Settings>>;
  /** One province's tax rates [CONFIRM with the accountant]. Throws when it cannot answer. */
  taxRates: (province: string) => Promise<TaxRates>;
  /**
   * PICKUP_ATTEMPT_KEY (a Worker secret, docs/ENV.md): the HMAC key a wrong pickup code is kept
   * under, so a retry of the same attempt counts once. Without it the hand-over is UNAVAILABLE.
   */
  pickupAttemptKey?: string | undefined;
  /**
   * The store's display name and public contact phone for the courier (D-128 item 1; never a staff
   * member's number, D-074), from vendor-service. Undefined when it cannot say (no public phone).
   */
  storeContact: (
    vendorId: string,
    locationId: string,
    correlationId: string,
  ) => Promise<{ storeName: string; storePhone: string } | undefined>;
  /** Staging's sample shops that accept and get ready on their own (D-141; src/auto.ts). */
  autoAcceptVendorIds?: readonly string[] | undefined;
}

const notYet = (what: string) => () => Promise.reject(new Error(`${what} is not built yet`));

/**
 * shortcut: stand-ins until their owners exist. Each fails closed: without tax rates no draft is
 * priced (UNAVAILABLE), and without the Vault's answer every order goes by payment link.
 */
export const noTaxRates: Deps["taxRates"] = notYet("the tax-rate config");
export const noVault: Vault = { defaultCard: () => Promise.resolve(undefined) };

/**
 * VAULT_ENABLED (docs/ENV.md, D-156): the wallet's read of the default card only when the flag is
 * exactly "true"; otherwise `noVault`, so every order goes by payment link, as before step 6.
 */
export function vaultFrom(flag: string | undefined, wallet: Clients["wallet"]): Vault {
  if (flag !== "true") return noVault;
  return {
    defaultCard: async (userId, correlationId) =>
      (await wallet.getDefaultCard({ userId }, { correlationId })).card ?? undefined,
  };
}
/**
 * The store's display name and public phone from vendor-service's `getPickupLocation` (D-128 item
 * 1): only for the order's own vendor (a location answered for another vendor counts as none), and
 * none without a public phone.
 */
export const pickupStoreContact =
  (vendors: Pick<Clients["vendors"], "getPickupLocation">): Deps["storeContact"] =>
  async (vendorId, locationId, correlationId) => {
    const found = await vendors.getPickupLocation({ locationId }, { correlationId });
    if (found.vendorId !== vendorId || found.publicPhoneE164 === undefined) return undefined;
    return { storeName: found.displayName, storePhone: found.publicPhoneE164 };
  };
export const defaultSettings: Deps["settings"] = () => Promise.resolve(Settings.parse({}));

export const SYSTEM: Actor = { kind: "system" };

export type EnvelopeActor = Envelope["actor"];
export const SYSTEM_ACTOR: EnvelopeActor = { kind: "system" };

/** Writes an event to the outbox in the transaction that made the change. */
export async function emit<Type extends string, Data extends z.ZodType>(
  tx: Tx,
  now: () => number,
  def: EventDef<Type, Data>,
  event: { data: z.input<Data>; actor: EnvelopeActor; correlationId: string; key: string },
): Promise<void> {
  await tx.writeEvent(
    buildEnvelope(
      def,
      {
        data: event.data,
        actor: event.actor,
        correlationId: event.correlationId,
        idempotencyKey: event.key,
      },
      now,
    ),
  );
}

export const machineOf = (order: Pick<OrderRow, "fulfilment">): MachineKind => order.fulfilment;

/** Who made a change, for `status_events` (§17: the door and the staff member). */
export interface Mover {
  kind: "user" | "vendor" | "staff" | "system";
  staffId?: string | undefined;
  via?: string | undefined;
}

/** Moves an order through the transition module and records the change. */
export async function transition(
  tx: Tx,
  now: () => number,
  order: OrderRow,
  to: OrderRow["status"],
  by: Mover,
  reason?: string,
): Promise<void> {
  const from = order.status;
  order.status = move(machineOf(order), from, to);
  order.updatedAt = new Date(now());
  // Out of READY, no courier is waited for: its tries are over (src/courier.ts `courierTried`).
  if (from === "READY") {
    order.settlements = order.settlements.filter((s) => s.kind !== "courier_tries");
  }
  await tx.addStatusEvent({
    refType: "order",
    refId: order.id,
    from,
    to,
    actorKind: by.kind,
    staffId: by.staffId,
    via: by.via,
    reason,
    at: new Date(now()),
  });
}

/**
 * INVALID_TRANSITION with what a late or second actor needs to answer (§17): the state now, and
 * who got it there, how and when (the latest change).
 */
export async function conflict(
  tx: Tx,
  row: Pick<OrderRow, "id" | "ref"> & { status: string },
  refType: "order" | "booking" = "order",
): Promise<never> {
  const events = await tx.statusEvents(refType, row.id);
  const last = events.at(-1);
  const details: z.input<typeof TransitionConflict> = {
    current: row.status as OrderRow["status"],
    ref: row.ref,
    ...(last?.via === undefined ? {} : { via: last.via as never }),
    ...(last === undefined ? {} : { at: last.at.toISOString() }),
  };
  throw refuse("INVALID_TRANSITION", details);
}

/** SHA-256 of the input without its key, keys sorted, so a retry is recognised field for field. */
export async function requestHash(input: Record<string, unknown>): Promise<string> {
  const { idempotencyKey: _ignored, ...rest } = input;
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([k, v]) => [k, canonical(v)]),
      );
    }
    return value;
  };
  return sha256Hex(JSON.stringify(canonical(rest)));
}

/** A keyed call in progress: its method, key and request hash (`keyed`). */
export interface Key {
  readonly method: string;
  readonly key: string;
  readonly hash: string;
  readonly now: () => number;
  recorded: boolean;
}

/** Thrown inside a transaction to roll it back and answer `response`: done before. */
export class Replay extends Error {
  constructor(readonly response: unknown) {
    super("answered before");
    this.name = "Replay";
  }
}

/**
 * First in the work's own transaction: waits for a concurrent call with the same key (an advisory
 * lock held to its commit) and, if that or an earlier call recorded an answer, rolls back and
 * answers that (`Replay`), or refuses a different input with the same key.
 */
export async function claimKey(tx: Tx, k: Key): Promise<void> {
  await tx.lockKey(k.method, k.key);
  const prior = await tx.keyed(k.method, k.key);
  if (prior === undefined) return;
  if (prior.requestHash !== k.hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
  throw new Replay(prior.response);
}

/** Last in the same transaction: the answer commits with the change, or neither does. */
export async function recordKey<T>(tx: Tx, k: Key, response: T): Promise<T> {
  await tx.putKeyed(k.method, k.key, {
    requestHash: k.hash,
    response: JSON.parse(JSON.stringify(response)) as unknown,
    createdAt: new Date(k.now()),
  });
  k.recorded = true;
  return response;
}

/**
 * A keyed write (golden rule 9): a retry with the same key and input answers what the first
 * answered and changes nothing; the same key with another input is IDEMPOTENCY_KEY_REUSED. `work`
 * claims the key (`claimKey`) and records its answer (`recordKey`) in the transaction that makes
 * its change, so a crash leaves both or neither; a refusal records nothing and can be retried. The
 * key table is the service's own bookkeeping, read and written as `system` (docs/RLS_POLICIES.md).
 *
 * `replay` (D-164): for a method whose answer carries a link (a live bearer token), which is never
 * stored. A retry calls it with the stored answer (no link) and the key to mint the link again, in
 * place of returning that answer; and a call that finds the key answered by another call at its
 * commit answers UNAVAILABLE (a retry then replays), never a stored answer or the link it minted.
 */
export async function keyed<T>(
  deps: Pick<Deps, "store" | "now">,
  _actor: Actor,
  method: string,
  input: Record<string, unknown> & { idempotencyKey: string },
  work: (k: Key) => Promise<T>,
  replay?: (stored: unknown, k: Key) => Promise<T>,
): Promise<T> {
  const k: Key = {
    method,
    key: input.idempotencyKey,
    hash: await requestHash(input),
    now: deps.now,
    recorded: false,
  };
  let prior: KeyedRow | undefined;
  try {
    // The common retry, answered without redoing the reads and calls before the change.
    prior = await deps.store.tx(SYSTEM, (tx) => tx.keyed(method, k.key));
    if (prior === undefined) {
      const response = await work(k);
      // Every success changes an order, in the transaction that records the answer.
      if (!k.recorded) throw new Error(`${method}: answered without recording the answer`);
      return response;
    }
  } catch (error) {
    if (!(error instanceof Replay)) throw error;
    if (replay !== undefined) throw refuse("UNAVAILABLE");
    return error.response as T;
  }
  if (prior.requestHash !== k.hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
  return replay === undefined ? (prior.response as T) : replay(prior.response, k);
}

/** A remote refusal's code (packages/sdk RpcError), or undefined for anything else. */
export const remoteCode = (error: unknown): string | undefined => {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as Record<string, unknown>)["code"];
  return typeof code === "string" ? code : undefined;
};
