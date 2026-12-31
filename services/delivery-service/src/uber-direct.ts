import type { Address } from "@heydovo/contracts";
import { classifyResponse, createBreaker, ProviderUnavailableError } from "@heydovo/sdk";
import { z } from "zod";

import { readTextCapped } from "./lib/bytes";
import { firstName, ProviderRefusal } from "./provider";
import type { CachedToken, TokenSource } from "./token-cache";
import type {
  DeliveryProvider,
  ProviderDelivery,
  RefusalKind,
  RefusedField,
  Status,
} from "./provider";

/**
 * The Uber Direct adapter (D-003; https://developer.uber.com/docs/deliveries/overview). Plain fetch,
 * no SDK: OAuth client credentials (scope `eats.deliveries`) for a bearer token kept in memory until
 * a minute before it expires; Get Delivery Quote, Create Delivery and Cancel Delivery under our
 * customer id. Every call goes through the sdk breaker (a timeout, 5xx, 429 or network error counts
 * against Uber; a quote waits 3 s at most, §11). Only a 200 whose body parses (zod, 64 KiB at most)
 * counts; a 4xx is a `ProviderRefusal` (a known Uber error code names its kind, a customer's phone
 * number Uber does not take is `request_refused`, any other is `rejected`) except 408, 409 and a
 * Create's `request_timeout` or `used_quote`, whose outcome is unknown; a request that never reached
 * Uber (no token, a 429, the breaker open) is a `not_sent` refusal; anything else throws and the
 * service answers UNAVAILABLE. The token, the secret and Uber's error messages are never logged or
 * put in an error. Money must be CAD in whole cents.
 * Quote, Create, Get, Cancel, a retried Create (409 `duplicate_delivery`), a phone number not taken
 * and a used quote are checked against Uber's test app (test/integration, D-126, D-265). shortcut:
 * the other refusal codes below follow Uber's OpenAPI (Direct API 1.0.1) and are not produced there.
 */

export const UBER_TOKEN_URL = "https://auth.uber.com/oauth/v2/token";
export const UBER_API = "https://api.uber.com";
export const QUOTE_TIMEOUT_MS = 3_000;
const WRITE_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;

const REFUSALS: Record<string, RefusalKind> = {
  address_undeliverable: "no_coverage",
  address_undeliverable_limited_couriers: "no_coverage",
  unknown_location: "no_coverage",
  expired_quote: "quote_expired",
  noncancelable_delivery: "not_cancellable",
};

/**
 * A phone number, first sent at Create, that Uber does not take: 400 `invalid_params` with the field
 * and this sentence in `metadata`. The customer's is the one refusal of a request itself (D-241).
 * `invalid_params` alone is not enough: the same code is a field we forgot, a time or an address
 * that changed since the quote, or Uber's geocoder failing. Other words: `rejected`, as before.
 */
const REFUSED_PHONES: Record<string, { says: RegExp; field: RefusedField }> = {
  pickup_phone_number: { says: /^pickup phone number is not valid\.?$/i, field: "pickup_phone" },
  dropoff_phone_number: { says: /^dropoff phone number is not valid\.?$/i, field: "dropoff_phone" },
};

/**
 * A 400 to a Create that is no "no": Uber timed out on it, or the quote has a delivery already, which
 * can only be one of ours (a quote books once here). Its outcome is unknown, so the order stays
 * reserved and is asked again with the same delivery id: never a second courier.
 */
const MAYBE_BOOKED: readonly string[] = ["request_timeout", "used_quote"];

const STATUSES: Record<string, Status> = {
  pending: "created",
  pickup: "assigned",
  pickup_complete: "picked_up",
  dropoff: "picked_up",
  delivered: "delivered",
  canceled: "cancelled",
  returned: "failed",
};

/** Uber's delivery status as ours; `undefined` for one we do not act on. */
export function uberStatus(status: string): Status | undefined {
  return Object.hasOwn(STATUSES, status) ? STATUSES[status] : undefined;
}

const Cents = z.int().min(0).max(1_000_000);
const Time = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const Cad = z.string().refine((value) => value.toLowerCase() === "cad");

const DELIVERY_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A retried Create adopts Uber's delivery only while a courier is still on the way. */
const ADOPTABLE = new Set<Status>(["created", "assigned", "picked_up"]);

const QuoteAnswer = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  fee: Cents,
  currency: Cad,
  dropoff_eta: Time,
  expires: Time,
  live_mode: z.unknown().optional(),
});
const DeliveryAnswer = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  status: z.string(),
  fee: Cents,
  currency: Cad,
  dropoff_eta: Time.optional(),
  tracking_url: z.string().optional(),
  external_id: z.string().optional(),
  live_mode: z.unknown().optional(),
  courier: z
    .looseObject({ name: z.string().max(200).optional() })
    .nullable()
    .optional()
    .catch(undefined),
});
const ErrorAnswer = z.looseObject({ code: z.string().max(100) });
const InvalidParams = z.looseObject({
  code: z.literal("invalid_params"),
  // As parsed, not rebuilt: a rebuilt one drops a key such as `__proto__`, and every name counts.
  metadata: z.custom<object>((v) => typeof v === "object" && v !== null && !Array.isArray(v)),
});
const Duplicate = z.looseObject({
  code: z.literal("duplicate_delivery"),
  metadata: z.looseObject({ delivery_id: z.string().regex(DELIVERY_ID) }),
});
const TokenAnswer = z.looseObject({
  access_token: z.string().min(1).max(4096),
  expires_in: z.int().min(60),
});

/** The phone numbers a 400 refuses, when it complains of nothing else; else none. */
function refusedPhones(status: number, body: unknown): RefusedField[] {
  const parsed = InvalidParams.safeParse(body);
  if (status !== 400 || !parsed.success) return [];
  const named = Object.entries(parsed.data.metadata).map(([name, says]: [string, unknown]) => {
    const phone = Object.hasOwn(REFUSED_PHONES, name) ? REFUSED_PHONES[name] : undefined;
    return typeof says === "string" && phone?.says.test(says) === true ? phone.field : undefined;
  });
  const phones = named.filter((field) => field !== undefined);
  return phones.length === named.length ? phones : [];
}

/** Uber wants an address as a JSON string. */
function uberAddress(address: Address): string {
  return JSON.stringify({
    street_address: address.line2 === undefined ? [address.line1] : [address.line1, address.line2],
    city: address.city,
    state: address.province,
    zip_code: address.postalCode,
    country: address.country,
  });
}

function points(prefix: "pickup" | "dropoff", address: Address): Record<string, number> {
  return address.point === undefined
    ? {}
    : { [`${prefix}_latitude`]: address.point.lat, [`${prefix}_longitude`]: address.point.lng };
}

/** A failure that says only what kind: never a URL, a token or Uber's message. */
class UberFailed extends Error {
  override readonly name = "UberFailed";
}

/** Staging (D-151): an answer from Uber that is not in test mode; never used. */
class UberLiveMode extends Error {
  override readonly name = "UberLiveMode";
}

/** The same, and the cancel of the courier just booked failed: one may still be on its way. */
class UberLiveModeNotCancelled extends Error {
  override readonly name = "UberLiveModeNotCancelled";
}

/** Uber already has a delivery for this idempotency key: its id. */
class DuplicateDelivery extends Error {
  override readonly name = "DuplicateDelivery";
  constructor(readonly deliveryId: string) {
    super("duplicate delivery");
  }
}

async function readCapped(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new UberFailed("too large");
  }
  const text = await readTextCapped(response.body, MAX_BODY_BYTES);
  if (text === undefined) throw new UberFailed("too large");
  try {
    return JSON.parse(text);
  } catch {
    throw new UberFailed("malformed");
  }
}

export interface UberDirectOptions {
  clientId: string;
  clientSecret: string;
  customerId: string;
  fetch: typeof fetch;
  now?: () => number;
  /**
   * Uber's `test_specifications` (the Robo Courier, test app only), sent on every Create. Only
   * test/integration and staging (src/staging.ts, D-151) set it; production never does.
   */
  testSpecifications?: Record<string, unknown>;
  /**
   * Staging (D-151): every delivery answer must say `live_mode: false` and a quote carrying the
   * flag must too; otherwise the answer is never used (a delivery just created is cancelled).
   */
  requireTestMode?: boolean;
  /** One token shared by every isolate (the UBER_TOKEN Durable Object); without it, one each. */
  tokenSource?: TokenSource;
}

type Send = (url: string, init: RequestInit, timeoutMs: number) => Promise<Response>;

/** The token source answers in time or the call goes on without it (`not_sent`). */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new UberFailed("token source timed out"));
    }, ms);
  });
  return Promise.race([work, late]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * A new token from Uber's OAuth endpoint (client credentials, `eats.deliveries`; 100 requests an
 * hour for the whole app, a token lasts 30 days). Refreshed in the last tenth of its life, at most
 * an hour early. Used by the UBER_TOKEN Durable Object, or by an adapter without one.
 */
export async function requestToken(
  send: Send,
  credentials: { clientId: string; clientSecret: string },
  now: () => number,
): Promise<CachedToken> {
  const response = await send(
    UBER_TOKEN_URL,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        grant_type: "client_credentials",
        scope: "eats.deliveries",
      }).toString(),
    },
    WRITE_TIMEOUT_MS,
  );
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw new UberFailed(`token status ${String(response.status)}`);
  }
  const parsed = TokenAnswer.safeParse(await readCapped(response));
  if (!parsed.success) throw new UberFailed("token malformed");
  const lifetime = (parsed.data.expires_in - 60) * 1000;
  return {
    value: parsed.data.access_token,
    until: now() + lifetime,
    refreshAt: now() + lifetime - Math.min(3_600_000, lifetime / 10),
  };
}

export function uberDirectAdapter(options: UberDirectOptions): DeliveryProvider {
  const now = options.now ?? Date.now;
  const breaker = createBreaker({ provider: "uber_direct", now });
  const base = `${UBER_API}/v1/customers/${encodeURIComponent(options.customerId)}`;
  /** This isolate's copy of the token; the source (when given) shares one across isolates. */
  let token: CachedToken | undefined;
  /** The one token request of this isolate in flight: concurrent calls wait for it. */
  let pending: Promise<string> | undefined;
  /** The token Uber just refused (401): the source replaces it unless it already has. */
  let refused: string | undefined;

  /** A 429 or the breaker open: Uber did nothing with the request, a definite `not_sent`. */
  async function send(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    let status: number | undefined;
    try {
      return await breaker.call(
        (signal) => options.fetch(url, { ...init, redirect: "manual", signal }),
        {
          timeoutMs,
          fallback: "throw",
          classify: (response) => {
            status = response.status;
            return classifyResponse(response);
          },
        },
      );
    } catch (error) {
      if (
        error instanceof ProviderUnavailableError &&
        (error.reason === "open" || status === 429)
      ) {
        throw new ProviderRefusal("not_sent");
      }
      throw error;
    }
  }

  const fresh = (t: CachedToken | undefined) => t !== undefined && t.refreshAt > now();

  /** This isolate's token, from the shared source when there is one; one request at a time. */
  async function bearer(): Promise<string> {
    if (token !== undefined && fresh(token)) return token.value;
    pending ??= (async () => {
      const bad = refused;
      refused = undefined;
      token =
        options.tokenSource === undefined
          ? await requestToken(send, options, now)
          : await withDeadline(options.tokenSource.token(bad), WRITE_TIMEOUT_MS);
      return token.value;
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  }

  /** Calls Uber (a POST of JSON, or a GET) and returns the parsed 200 answer; a known 4xx code is a refusal. */
  async function call<T extends z.ZodType>(
    path: string,
    body: unknown,
    answer: T,
    timeoutMs: number,
  ): Promise<z.output<T>> {
    // Without a token nothing is sent: whatever went wrong getting one, Uber did nothing.
    const auth = await bearer().catch(() => {
      throw new ProviderRefusal("not_sent");
    });
    const response = await send(
      `${base}${path}`,
      body === undefined
        ? {
            method: "GET",
            headers: { authorization: `Bearer ${auth}`, accept: "application/json" },
          }
        : {
            method: "POST",
            headers: {
              authorization: `Bearer ${auth}`,
              "content-type": "application/json",
              accept: "application/json",
            },
            body: JSON.stringify(body),
          },
      timeoutMs,
    );
    if (response.status === 401) {
      refused = auth;
      token = undefined;
    }
    // A Create sent again with the same idempotency key: Uber answers 409 `duplicate_delivery`
    // naming the delivery it already has (seen in the test app, 2026-12-04).
    if (response.status === 409 && path === "/deliveries") {
      const parsed = Duplicate.safeParse(await readCapped(response).catch(() => undefined));
      if (parsed.success) throw new DuplicateDelivery(parsed.data.metadata.delivery_id);
    }
    // Any other 409 leaves the outcome unknown, as 408 does (the breaker throws on it before
    // here; on a 429, `not_sent`); any other 4xx is a definite "no", nothing was created, but for
    // the two codes of `MAYBE_BOOKED`.
    if (response.status === 408 || response.status === 409) {
      await response.body?.cancel().catch(() => undefined);
      throw new UberFailed(`status ${String(response.status)}`);
    }
    if (response.status >= 400 && response.status < 500) {
      const refusal = await readCapped(response).catch(() => undefined);
      const phones = refusedPhones(response.status, refusal);
      if (phones.length > 0) {
        // The store's number is ours to put right, so it never counts against the order (D-265).
        const ours = phones.includes("pickup_phone");
        throw new ProviderRefusal(ours ? "rejected" : "request_refused", phones);
      }
      const parsed = ErrorAnswer.safeParse(refusal);
      const code = parsed.success ? parsed.data.code : "";
      if (path === "/deliveries" && MAYBE_BOOKED.includes(code)) {
        throw new UberFailed(`status ${String(response.status)} ${code}`);
      }
      const kind = Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : undefined;
      throw new ProviderRefusal(kind ?? "rejected");
    }
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new UberFailed(`status ${String(response.status)}`);
    }
    const parsed = answer.safeParse(await readCapped(response));
    if (!parsed.success) throw new UberFailed("malformed");
    return parsed.data;
  }

  const testOnly = options.requireTestMode === true;

  const toDelivery = (d: z.output<typeof DeliveryAnswer>): ProviderDelivery => {
    if (testOnly && d.live_mode !== false) throw new UberLiveMode("live mode");
    const status = uberStatus(d.status);
    if (status === undefined) throw new UberFailed("unknown status");
    return {
      providerDeliveryId: d.id,
      status,
      feeCents: d.fee,
      etaAt: d.dropoff_eta,
      // As sent: `book` and the poll keep it only on a listed host and log what they drop (D-153).
      trackingUrl: d.tracking_url,
      courierFirstName: firstName(d.courier?.name),
    };
  };

  async function cancelAt(providerDeliveryId: string): Promise<void> {
    if (!DELIVERY_ID.test(providerDeliveryId)) throw new UberFailed("bad id");
    await call(`/deliveries/${providerDeliveryId}/cancel`, {}, z.looseObject({}), WRITE_TIMEOUT_MS);
  }

  return {
    name: "uber_direct",

    async quote(request) {
      const q = await call(
        "/delivery_quotes",
        {
          pickup_address: uberAddress(request.pickup),
          dropoff_address: uberAddress(request.dropoff),
          ...points("pickup", request.pickup),
          ...points("dropoff", request.dropoff),
          pickup_ready_dt: request.readyAt.toISOString(),
          manifest_total_value: request.orderValueCents,
        },
        QuoteAnswer,
        QUOTE_TIMEOUT_MS,
      );
      if (testOnly && q.live_mode !== undefined && q.live_mode !== false) {
        throw new UberLiveMode("live mode");
      }
      return {
        providerQuoteId: q.id,
        feeCents: q.fee,
        etaAt: q.dropoff_eta,
        expiresAt: q.expires,
      };
    },

    async create(request) {
      const send = () =>
        call(
          "/deliveries",
          {
            quote_id: request.providerQuoteId,
            idempotency_key: request.deliveryId,
            external_id: request.orderId,
            pickup_name: request.pickupContact.name,
            pickup_address: uberAddress(request.pickup),
            pickup_phone_number: request.pickupContact.phoneE164,
            ...points("pickup", request.pickup),
            pickup_ready_dt: request.readyAt.toISOString(),
            dropoff_name: request.dropoffContact.firstName,
            dropoff_address: uberAddress(request.dropoff),
            dropoff_phone_number: request.dropoffContact.phoneE164,
            ...points("dropoff", request.dropoff),
            ...(request.dropoff.notes === undefined
              ? {}
              : { dropoff_notes: request.dropoff.notes }),
            manifest_items: request.items.map((item) => ({
              name: item.name,
              quantity: item.quantity,
              size: "small",
            })),
            manifest_total_value: request.orderValueCents,
            ...(options.testSpecifications === undefined
              ? {}
              : { test_specifications: options.testSpecifications }),
          },
          DeliveryAnswer,
          WRITE_TIMEOUT_MS,
        );
      const created = await send().then(
        (answer) => ({ answer, adopted: false }),
        async (error: unknown) => {
          if (!(error instanceof DuplicateDelivery)) throw error;
          // A retry of a Create that went through: the delivery Uber already has, once it is
          // this order's (our order id is its `external_id`); anything else stays unknown.
          // A delivery exists: any failure reading it is an unknown outcome, never a refusal.
          const existing = await call(
            `/deliveries/${error.deliveryId}`,
            undefined,
            DeliveryAnswer,
            WRITE_TIMEOUT_MS,
          ).catch(() => {
            throw new UberFailed("duplicate unread");
          });
          if (existing.external_id !== request.orderId) {
            throw new UberFailed("duplicate of another");
          }
          return { answer: existing, adopted: true };
        },
      );
      // Staging (D-151): a courier booked outside test mode is cancelled at once, never used.
      if (testOnly && created.answer.live_mode !== false) {
        const cancelled = await cancelAt(created.answer.id).then(
          () => true,
          () => false,
        );
        // A courier outside test mode may still be booked: its own name in the logs.
        throw cancelled ? new UberLiveMode("live mode") : new UberLiveModeNotCancelled("live mode");
      }
      const delivery = toDelivery(created.answer);
      // Already over at Uber (cancelled, delivered, returned): never announced as booked.
      if (created.adopted && !ADOPTABLE.has(delivery.status)) {
        throw new UberFailed("duplicate is over");
      }
      return delivery;
    },

    cancel: cancelAt,

    async get(providerDeliveryId) {
      if (!DELIVERY_ID.test(providerDeliveryId)) throw new UberFailed("bad id");
      return toDelivery(
        await call(
          `/deliveries/${providerDeliveryId}`,
          undefined,
          DeliveryAnswer,
          QUOTE_TIMEOUT_MS,
        ),
      );
    },
  };
}
