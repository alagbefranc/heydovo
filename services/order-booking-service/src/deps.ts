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

import type { Logger } from "./lib/logger";
import { move } from "./machine";
import type { MachineKind } from "./machine";
import type { TaxRates } from "./money";
import { refuse } from "./refuse";
import { sha256Hex } from "./summary";
import type { Actor, OrderRow, Store, Tx } from "./store";

/** The other services, each through its typed client (packages/sdk), limited to what this calls. */
export interface Clients {
  wallet: RpcClient<
    typeof walletPaymentsMethods,
    "hold" | "capture" | "release" | "createPaymentLink" | "refund" | "compensateVendor"
  >;
  auth: RpcClient<typeof authSecurityMethods, "createSecureLink" | "getSpendAllowance">;
  catalogue: RpcClient<typeof catalogueQuotesMethods, "getProducts">;
  delivery: RpcClient<typeof deliveryServiceMethods, "quote" | "book" | "cancel">;
  vendors: RpcClient<typeof vendorServiceMethods, "getVendor">;
  users: RpcClient<typeof userServiceMethods, "listAddresses">;
}

export const CLIENT_METHODS = {
  wallet: [
    "hold",
    "capture",
    "release",
    "createPaymentLink",
    "refund",
    "compensateVendor",
  ] as const,
  auth: ["createSecureLink", "getSpendAllowance"] as const,
  catalogue: ["getProducts"] as const,
  delivery: ["quote", "book", "cancel"] as const,
  vendors: ["getVendor"] as const,
  users: ["listAddresses"] as const,
};

/** Whether the customer has a card saved in the Vault (wallet step 12; no contract method yet). */
export interface Vault {
  hasSavedCard(userId: string): Promise<boolean>;
}

export interface Deps {
  store: Store;
  now: () => number;
  logger: (correlationId: string) => Logger;
  clients: Clients;
  vault: Vault;
  /** admin-service's settings (the KV cache, step 19); the contract's defaults until then. */
  settings: () => Promise<z.output<typeof Settings>>;
  /** One province's tax rates [CONFIRM with the accountant]. Throws when it cannot answer. */
  taxRates: (province: string) => Promise<TaxRates>;
}

const notYet = (what: string) => () => Promise.reject(new Error(`${what} is not built yet`));

/**
 * shortcut: stand-ins until their owners exist. Each fails closed: without tax rates no draft is
 * priced (UNAVAILABLE), and without the Vault's answer every order goes by payment link.
 */
export const noTaxRates: Deps["taxRates"] = notYet("the tax-rate config");
export const noVault: Vault = { hasSavedCard: () => Promise.resolve(false) };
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
export async function conflict(tx: Tx, order: OrderRow): Promise<never> {
  const events = await tx.statusEvents("order", order.id);
  const last = events.at(-1);
  const details: z.input<typeof TransitionConflict> = {
    current: order.status,
    ref: order.ref,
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

/**
 * A keyed write (golden rule 9): a retry with the same key and input answers what the first
 * answered and changes nothing; the same key with another input is IDEMPOTENCY_KEY_REUSED. The
 * answer is recorded only when `work` succeeds, so a refusal can be retried. The key table is the
 * service's own bookkeeping, read and written as `system` (docs/RLS_POLICIES.md, orders tables).
 */
export async function keyed<T>(
  deps: Pick<Deps, "store" | "now">,
  _actor: Actor,
  method: string,
  input: Record<string, unknown> & { idempotencyKey: string },
  work: () => Promise<T>,
): Promise<T> {
  const hash = await requestHash(input);
  const prior = await deps.store.tx(SYSTEM, (tx) => tx.keyed(method, input.idempotencyKey));
  if (prior !== undefined) {
    if (prior.requestHash !== hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
    return prior.response as T;
  }
  const response = await work();
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey(method, input.idempotencyKey);
      const again = await tx.keyed(method, input.idempotencyKey);
      if (again !== undefined) {
        if (again.requestHash !== hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
        return again.response as T;
      }
      await tx.putKeyed(method, input.idempotencyKey, {
        requestHash: hash,
        response: JSON.parse(JSON.stringify(response)) as unknown,
        createdAt: new Date(deps.now()),
      });
      return response;
    },
    "write",
  );
}

/** A remote refusal's code (packages/sdk RpcError), or undefined for anything else. */
export const remoteCode = (error: unknown): string | undefined => {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as Record<string, unknown>)["code"];
  return typeof code === "string" ? code : undefined;
};
