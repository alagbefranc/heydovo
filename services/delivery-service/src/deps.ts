import type { Envelope, EventDef } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import { hex } from "./lib/bytes";
import type { Logger } from "./lib/logger";
import type { DeliveryProvider, ProviderName } from "./provider";
import type { Store, Tx } from "./store";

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
  verifyWebhook: WebhookVerifier;
  /** Staging only (D-151, src/staging.ts): the minute job asks the provider (src/poll.ts). */
  pollDeliveries?: boolean;
}

/**
 * shortcut: a stand-in failing closed until the owner gives Uber's signing key: without
 * UBER_DIRECT_WEBHOOK_SIGNING_KEY every webhook is refused (401); with it, src/signature.ts.
 */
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
