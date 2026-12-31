import { isCourierTrackingUrl } from "@heydovo/contracts";
import type { Address, DeliveryStatus } from "@heydovo/contracts";
import type { z } from "zod";

import type { Logger } from "./lib/logger";

/**
 * The provider-neutral courier interface (CLAUDE.md "Interface", docs/ALGORITHMS.md §11). Uber
 * Direct is the only adapter at launch (src/uber-direct.ts); a second courier or in-house drivers
 * implement the same four parts. Errors: `ProviderRefusal` for a definite answer from the
 * provider; anything else thrown (a timeout, an outage, a broken answer) is "unavailable".
 */

export type ProviderName = "uber_direct";

export interface QuoteRequest {
  pickup: Address;
  dropoff: Address;
  orderValueCents: number;
  readyAt: Date;
}

export interface ProviderQuote {
  providerQuoteId: string;
  feeCents: number;
  etaAt: Date;
  expiresAt: Date;
}

/** Who the courier meets at each end (only what the provider requires, CLAUDE.md "Key logic"). */
export interface CourierDetails {
  pickupContact: { name: string; phoneE164: string };
  dropoffContact: { firstName: string; phoneE164: string };
  items: { name: string; quantity: number }[];
}

export interface CreateRequest extends QuoteRequest, CourierDetails {
  providerQuoteId: string;
  /** Our delivery id: the provider's idempotency key, so a retry never books a second courier. */
  deliveryId: string;
  orderId: string;
}

/** Our status, or `undefined` for a provider status we do not act on. */
export type Status = z.infer<typeof DeliveryStatus>;

export interface ProviderDelivery {
  providerDeliveryId: string;
  status: Status;
  feeCents: number;
  etaAt?: Date | undefined;
  /** The provider's link as sent (untrusted): kept only through `courierTrackingUrl` (D-153). */
  trackingUrl?: string | undefined;
  /** The courier's first name only, when one is assigned (never the phone). */
  courierFirstName?: string | undefined;
}

/**
 * A provider's tracking URL, kept only on a listed courier host (D-153, `isCourierTrackingUrl`);
 * any other is dropped (never stored or published) and only its host is logged, never the URL.
 */
export function courierTrackingUrl(url: string | undefined, log: Logger): string | undefined {
  if (url === undefined || url === "") return undefined;
  if (isCourierTrackingUrl(url)) return url;
  let host = "";
  try {
    host = new URL(url).hostname.slice(0, 253);
  } catch {
    // Not a URL: nothing to name.
  }
  log.warn("tracking_url_dropped", { host: host === "" ? "unparsed" : host });
  return undefined;
}

/** A courier's first name only, at most 40 characters. */
export function firstName(name: string | undefined): string | undefined {
  const first = name?.trim().split(/\s+/)[0];
  return first === undefined || first === "" ? undefined : first.slice(0, 40);
}

export interface DeliveryProvider {
  readonly name: ProviderName;
  quote(request: QuoteRequest): Promise<ProviderQuote>;
  create(request: CreateRequest): Promise<ProviderDelivery>;
  cancel(providerDeliveryId: string): Promise<void>;
  /** The provider's own record of a delivery. */
  get(providerDeliveryId: string): Promise<ProviderDelivery>;
}

/**
 * `request_refused`: the provider does not take something of this very request, named in `fields`,
 * and booked nothing (D-241); only for an answer it documents as such, since order-booking may end
 * the order on it. `rejected`: any other definite "no" (nothing was created or cancelled), a fault
 * of ours or of our account included; `not_sent`: the request never reached the provider (no
 * token, rate limited, our breaker open), so nothing was done either. As against an unknown
 * outcome (a timeout, an outage, a conflict), which throws.
 */
export type RefusalKind =
  "no_coverage" | "quote_expired" | "request_refused" | "not_cancellable" | "rejected" | "not_sent";

/** What of a request the provider does not take: our word for it, never its value. */
export type RefusedField = "pickup_phone" | "dropoff_phone";

/** A definite "no" from the provider. Carries no message from the provider (it can hold input). */
export class ProviderRefusal extends Error {
  override readonly name = "ProviderRefusal";
  readonly kind: RefusalKind;
  readonly fields: readonly RefusedField[];

  constructor(kind: RefusalKind, fields: readonly RefusedField[] = []) {
    super(`provider refused: ${kind}`);
    this.kind = kind;
    this.fields = fields;
  }
}
