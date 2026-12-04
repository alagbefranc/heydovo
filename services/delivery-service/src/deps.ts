import type { Envelope, EventDef } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import { hex } from "./lib/bytes";
import type { Logger } from "./lib/logger";
import type { CourierDetails, DeliveryProvider, ProviderName } from "./provider";
import type { Store, Tx } from "./store";

/** order-booking's courier details for an order (step 13). Throws when it cannot answer. */
export interface CourierDetailsSource {
  forOrder(orderId: string): Promise<CourierDetails>;
}

/** A provider webhook's signature check. False refuses the request. */
export type WebhookVerifier = (body: string, headers: Headers) => Promise<boolean>;

export interface Deps {
  store: Store;
  now: () => number;
  logger: (correlationId: string) => Logger;
  /** The adapters that are configured (Uber Direct needs its three secrets). */
  providers: Partial<Record<ProviderName, DeliveryProvider>>;
  /** §11 step 1: each provider's quote waits this long at most (3 s). */
  quoteTimeoutMs: number;
  /** Platform settings (`settings:v1` in CONFIG_KV, D-057). Throws when unreadable: fail closed. */
  etaToleranceMin: () => Promise<number>;
  courierDetails: CourierDetailsSource;
  verifyWebhook: WebhookVerifier;
}

const notYet = (what: string) => () => Promise.reject(new Error(`${what} is not built yet`));

/**
 * shortcut: stand-ins, each failing closed, until what they wait for exists.
 * - Courier details: the names, phones and items a courier needs are not in `book`'s input and no
 *   contract carries them yet (owner question; order-booking is step 13), so book answers
 *   UNAVAILABLE in a deployed Worker.
 * - The Uber Direct webhook's signing method is [CONFIRM] (docs/ENV.md, OPEN_ITEMS), so every
 *   webhook is refused (401) until it is confirmed and built.
 */
export const noCourierDetails: CourierDetailsSource = {
  forOrder: notYet("courier details for an order"),
};
export const refuseEveryWebhook: WebhookVerifier = () => Promise.resolve(false);

/** Writes an event to the outbox in the transaction that made the change. */
export async function emit<Type extends string, Data extends z.ZodType>(
  tx: Tx,
  now: () => number,
  def: EventDef<Type, Data>,
  event: { data: z.input<Data>; correlationId: string; idempotencyKey: string },
): Promise<void> {
  const envelope: Envelope = buildEnvelope(def, { ...event, actor: { kind: "system" } }, now);
  await tx.writeEvent(envelope);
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
