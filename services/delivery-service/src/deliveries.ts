import type { deliveryServiceMethods } from "@heydovo/contracts";
import { deliveryServiceEvents } from "@heydovo/contracts";
import type { z } from "zod";

import { emit, requestHash } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { courierTrackingUrl, ProviderRefusal } from "./provider";
import type { CourierDetails, ProviderName, ProviderQuote, QuoteRequest } from "./provider";
import { refuse } from "./refuse";
import { inRegion, rankQuotes } from "./select";
import type { DeliveryRow, KeyedRow, QuoteRow, Tx } from "./store";

/**
 * quote, book, cancel and get (packages/contracts delivery-service; docs/ALGORITHMS.md §11, §19).
 * The absorb cap and the over-cap choices are order-booking's: this service answers honestly, a
 * fresh quote every time and the fee the courier actually booked at.
 */

type Input<M extends keyof typeof deliveryServiceMethods> = z.output<
  (typeof deliveryServiceMethods)[M]["input"]
>;
type Output<M extends keyof typeof deliveryServiceMethods> = z.input<
  (typeof deliveryServiceMethods)[M]["output"]
>;

const IN_FLIGHT_OR_DONE = new Set(["picked_up", "delivered", "failed"]);

const iso = (date: Date | undefined) => date?.toISOString();

function quoteOut(row: QuoteRow) {
  return {
    quoteId: row.id,
    provider: row.provider,
    feeCents: row.feeCents,
    etaAt: row.etaAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("timed out"));
    }, ms);
  });
  return Promise.race([work, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

type Outcome =
  | { kind: "ok"; provider: ProviderName; priority: number; quote: ProviderQuote }
  | { kind: "no_coverage" | "unavailable" };

/**
 * §11 steps 1-4: every enabled provider for the store's area, in parallel, each within the time
 * limit; no coverage or errors dropped; the selection rule. Nothing left: NO_COVERAGE when every
 * provider said so (the caller offers self-delivery if enabled, then pickup), UNAVAILABLE when any
 * failed (an outage: the same fallback, but a retry may help).
 */
export async function quote(
  deps: Deps,
  input: Input<"quote">,
  correlationId: string,
): Promise<Output<"quote">> {
  const log = deps.logger(correlationId);
  // No provider has its keys (a Worker without the Uber secrets): said plainly, nothing asked.
  if (Object.keys(deps.providers).length === 0) {
    log.warn("provider_not_configured", {});
    throw refuse("UNAVAILABLE");
  }
  const configs = (await deps.store.tx((tx) => tx.providerConfigs())).filter(
    (c) => c.enabled && inRegion(c, input.pickup),
  );
  if (configs.length === 0) throw refuse("NO_COVERAGE");
  const toleranceMin = await deps.etaToleranceMin().catch(() => {
    // Missing or invalid platform settings (D-057): refused rather than guessed.
    log.error("settings_unreadable", {});
    throw refuse("UNAVAILABLE");
  });
  const request: QuoteRequest = {
    pickup: input.pickup,
    dropoff: input.dropoff,
    orderValueCents: input.orderValueCents,
    // The courier is never asked to come in the past, as at booking.
    readyAt: new Date(Math.max(new Date(input.readyAt).getTime(), deps.now())),
  };
  const outcomes = await Promise.all(
    configs.map(async (config): Promise<Outcome> => {
      const provider = deps.providers[config.provider];
      if (provider === undefined) return { kind: "unavailable" };
      try {
        const q = await withTimeout(provider.quote(request), deps.quoteTimeoutMs);
        // A quote that cannot be booked is no quote.
        if (q.expiresAt.getTime() <= deps.now()) return { kind: "unavailable" };
        return { kind: "ok", provider: config.provider, priority: config.priority, quote: q };
      } catch (error) {
        if (error instanceof ProviderRefusal && error.kind === "no_coverage") {
          return { kind: "no_coverage" };
        }
        log.warn("quote_failed", {
          provider: config.provider,
          errorType: error instanceof Error ? error.name : typeof error,
        });
        return { kind: "unavailable" };
      }
    }),
  );
  const ok = outcomes.flatMap((o) =>
    o.kind === "ok"
      ? [{ ...o.quote, provider: o.provider, priority: o.priority, id: uuidv7(deps.now()) }]
      : [],
  );
  if (ok.length === 0) {
    throw refuse(outcomes.some((o) => o.kind === "unavailable") ? "UNAVAILABLE" : "NO_COVERAGE");
  }
  const now = new Date(deps.now());
  const rows: QuoteRow[] = rankQuotes(ok, toleranceMin).map((q) => ({
    id: q.id,
    provider: q.provider,
    providerQuoteId: q.providerQuoteId,
    pickup: input.pickup,
    dropoff: input.dropoff,
    orderValueCents: input.orderValueCents,
    readyAt: request.readyAt,
    feeCents: q.feeCents,
    etaAt: q.etaAt,
    expiresAt: q.expiresAt,
    createdAt: now,
  }));
  await deps.store.tx(async (tx) => {
    for (const row of rows) {
      await tx.insertQuote(row);
      await emit(tx, deps.now, deliveryServiceEvents["delivery.quoted"], {
        data: quoteOut(row),
        correlationId,
        idempotencyKey: `quote:${row.id}`,
      });
    }
  }, "write");
  const [best, ...alternatives] = rows.map(quoteOut);
  if (best === undefined) throw refuse("UNAVAILABLE");
  return { best, alternatives };
}

/** The keyed answer for this key, or IDEMPOTENCY_KEY_REUSED when its input was another. */
function replay(prior: KeyedRow | undefined, hash: string): { response: never } | undefined {
  if (prior === undefined) return undefined;
  if (prior.requestHash !== hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
  return { response: prior.response as never };
}

/** A unique index that a racing transaction won first (SQLSTATE 23505). */
const isUniqueViolation = (error: unknown) =>
  error !== null && typeof error === "object" && (error as { code?: unknown }).code === "23505";

const REFUSED_AS = {
  no_coverage: "NO_COVERAGE",
  quote_expired: "QUOTE_EXPIRED",
  not_cancellable: "UNAVAILABLE",
  rejected: "UNAVAILABLE",
  not_sent: "UNAVAILABLE",
} as const;

/**
 * Books the courier on a quote (at `order.ready`, D-060). Three short steps, the provider called
 * outside any transaction:
 * 1. Reserve: the order gets a `requested` row (one courier per order; a provider quote books
 *    once) unless the quote is unknown (NOT_FOUND), expired (QUOTE_EXPIRED: never reused, order-
 *    booking re-quotes, §19) or the order or quote is taken (CONFLICT). Nothing is reserved
 *    unless the provider is configured and the caller passed the courier details (`courier`). The same key resumes
 *    its own `requested` row, so a retry after an unknown outcome asks the provider again with the
 *    same delivery id, which is the provider's idempotency key: never a second courier.
 * 2. Create at the provider. On a first attempt a definite refusal frees the order (`refused`)
 *    and answers NO_COVERAGE, QUOTE_EXPIRED or UNAVAILABLE (any other 4xx, or a request that
 *    never reached the provider: no token, a 429, the breaker open). After an unknown
 *    outcome a refusal is not trusted (the first try may have booked a courier): the row stays
 *    reserved and answers UNAVAILABLE (`book_unresolved`; reconciling it needs the provider's
 *    own record, docs/PENDING.md). Anything else leaves it reserved and answers UNAVAILABLE.
 * 3. Record the booked fee and `delivery.created`, and keep the answer under the key.
 */
export async function book(
  deps: Deps,
  input: Input<"book">,
  correlationId: string,
): Promise<Output<"book">> {
  // The booking is the order and the quote: `courier` is the provider's payload, read again by a
  // retrying caller (it may differ), and is personal data never to be kept, not even hashed.
  const hash = await requestHash({ orderId: input.orderId, quoteId: input.quoteId });
  const key = input.idempotencyKey;
  // Who the courier meets and what they carry (D-128 item 1): only from the caller, never stored
  // or logged. Without them (an older caller) nothing is reserved and the answer is UNAVAILABLE.
  const details: CourierDetails | undefined =
    input.courier === undefined
      ? undefined
      : {
          pickupContact: { name: input.courier.storeName, phoneE164: input.courier.storePhone },
          dropoffContact: {
            firstName: input.courier.customerFirstName,
            phoneE164: input.courier.customerPhone,
          },
          items: input.courier.items.map(({ name, quantity }) => ({ name, quantity })),
        };
  const reserved = await deps.store.tx(async (tx) => {
    await tx.lockKey("book", key);
    const prior = replay(await tx.keyed("book", key), hash);
    if (prior !== undefined) return prior;
    const q = await tx.quote(input.quoteId);
    if (q === undefined) throw refuse("NOT_FOUND");
    if (details === undefined || deps.providers[q.provider] === undefined) {
      throw refuse("UNAVAILABLE");
    }
    const existing = await tx.deliveryForOrder(input.orderId);
    if (existing !== undefined) {
      if (
        existing.status === "requested" &&
        existing.bookKey === key &&
        existing.quoteId === q.id
      ) {
        return { row: existing, quote: q, resumed: true };
      }
      throw refuse("CONFLICT");
    }
    if ((await tx.deliveryForQuote(q.id)) !== undefined) throw refuse("CONFLICT");
    if (q.pickup === undefined || q.dropoff === undefined || q.expiresAt.getTime() <= deps.now()) {
      throw refuse("QUOTE_EXPIRED");
    }
    const now = new Date(deps.now());
    const row: DeliveryRow = {
      id: uuidv7(deps.now()),
      orderId: input.orderId,
      provider: q.provider,
      quoteId: q.id,
      bookKey: key,
      status: "requested",
      createdAt: now,
      updatedAt: now,
    };
    try {
      await tx.insertDelivery(row);
    } catch (error) {
      // Another booking of this order or quote committed between our check and our insert.
      if (isUniqueViolation(error)) throw refuse("CONFLICT");
      throw error;
    }
    return { row, quote: q, resumed: false };
  }, "write");
  if ("response" in reserved) return reserved.response;
  const { row, quote: q, resumed } = reserved;
  const provider = deps.providers[q.provider];
  if (provider === undefined || q.pickup === undefined || q.dropoff === undefined) {
    throw refuse("UNAVAILABLE");
  }
  if (details === undefined) throw refuse("UNAVAILABLE");
  let created;
  try {
    created = await provider.create({
      pickup: q.pickup,
      dropoff: q.dropoff,
      orderValueCents: q.orderValueCents,
      // The courier is never asked to come in the past (the quote's ready time may have passed).
      readyAt: new Date(Math.max(q.readyAt.getTime(), deps.now())),
      ...details,
      providerQuoteId: q.providerQuoteId,
      deliveryId: row.id,
      orderId: input.orderId,
    });
  } catch (error) {
    if (!(error instanceof ProviderRefusal)) throw error;
    if (resumed) {
      deps
        .logger(correlationId)
        .warn("book_unresolved", { provider: q.provider, kind: error.kind });
      throw refuse("UNAVAILABLE");
    }
    await deps.store.tx(async (tx) => {
      const current = await tx.delivery(row.id, true);
      if (current?.status !== "requested") return;
      current.status = "refused";
      current.updatedAt = new Date(deps.now());
      await tx.saveDelivery(current);
    }, "write");
    throw refuse(REFUSED_AS[error.kind]);
  }
  return deps.store.tx(async (tx) => {
    await tx.lockKey("book", key);
    const again = replay(await tx.keyed("book", key), hash);
    if (again !== undefined) return again.response;
    const trackingUrl = courierTrackingUrl(created.trackingUrl, deps.logger(correlationId));
    const current = await tx.delivery(row.id, true);
    if (current?.status !== "requested") throw refuse("CONFLICT");
    Object.assign(current, {
      providerDeliveryId: created.providerDeliveryId,
      status: created.status,
      feeCents: created.feeCents,
      etaAt: created.etaAt,
      trackingUrl,
      updatedAt: new Date(deps.now()),
    });
    await tx.saveDelivery(current);
    const common = {
      deliveryId: current.id,
      orderId: current.orderId,
      provider: current.provider,
      ...(created.etaAt === undefined ? {} : { etaAt: created.etaAt.toISOString() }),
      ...(trackingUrl === undefined ? {} : { trackingUrl }),
    };
    await emit(tx, deps.now, deliveryServiceEvents["delivery.created"], {
      data: { ...common, quoteId: current.quoteId, feeCents: created.feeCents },
      correlationId,
      idempotencyKey: key,
    });
    const response: Output<"book"> = {
      deliveryId: current.id,
      provider: current.provider,
      feeCents: created.feeCents,
      status: created.status,
      ...(common.etaAt === undefined ? {} : { etaAt: common.etaAt }),
      ...(common.trackingUrl === undefined ? {} : { trackingUrl: common.trackingUrl }),
    };
    await tx.putKeyed("book", key, { requestHash: hash, response });
    return response;
  }, "write");
}

/** A delivery a caller may see: never a `requested` or `refused` reservation. */
async function visible(tx: Tx, deliveryId: string, lock = false) {
  const row = await tx.delivery(deliveryId, lock);
  if (row === undefined || row.status === "refused") throw refuse("NOT_FOUND");
  return row;
}

/**
 * Cancels before pickup (an order cancelled before the courier has it). Already cancelled: done.
 * Picked up, delivered or failed: INVALID_TRANSITION, as when the provider says not cancellable
 * on a first attempt (any other refusal: UNAVAILABLE, and the mark is cleared). The row is marked before the provider is asked (`cancelRequestedAt`), so the
 * provider's own `canceled` webhook landing first still reports `order_cancelled`, and a retry
 * after an unknown outcome (the first call may have cancelled it) does not take "not
 * cancellable" as definite: UNAVAILABLE (`cancel_unresolved`) until the webhook settles the
 * status. Keyed.
 */
export async function cancel(
  deps: Deps,
  input: Input<"cancel">,
  correlationId: string,
): Promise<Output<"cancel">> {
  const hash = await requestHash(input);
  const key = input.idempotencyKey;
  const done = { ok: true as const };
  const first = await deps.store.tx(async (tx) => {
    await tx.lockKey("cancel", key);
    const prior = replay(await tx.keyed("cancel", key), hash);
    if (prior !== undefined) return prior;
    // Locked: the whole row is written back below, so a webhook's change must not slip in between.
    const row = await visible(tx, input.deliveryId, true);
    // Still being booked: its outcome is unknown, so there is nothing to cancel yet. Retry.
    if (row.status === "requested") throw refuse("UNAVAILABLE");
    if (row.status === "cancelled") {
      await tx.putKeyed("cancel", key, { requestHash: hash, response: done });
      return { response: done };
    }
    if (IN_FLIGHT_OR_DONE.has(row.status)) throw refuse("INVALID_TRANSITION");
    if (deps.providers[row.provider] === undefined || row.providerDeliveryId === undefined) {
      throw refuse("UNAVAILABLE");
    }
    const unresolved = row.cancelRequestedAt !== undefined;
    if (!unresolved) {
      row.cancelRequestedAt = new Date(deps.now());
      await tx.saveDelivery(row);
    }
    return { row, unresolved };
  }, "write");
  if ("response" in first) return first.response;
  const { row: asked, unresolved } = first;
  const provider = deps.providers[asked.provider];
  if (provider === undefined || asked.providerDeliveryId === undefined) {
    throw refuse("UNAVAILABLE");
  }
  try {
    await provider.cancel(asked.providerDeliveryId);
  } catch (error) {
    if (!(error instanceof ProviderRefusal)) throw error;
    if (unresolved && error.kind === "not_cancellable") {
      deps.logger(correlationId).warn("cancel_unresolved", { provider: asked.provider });
      throw refuse("UNAVAILABLE");
    }
    if (!unresolved) {
      // A definite "no" on a first attempt: nothing was cancelled, so the mark goes again.
      await deps.store.tx(async (tx) => {
        const current = await tx.delivery(asked.id, true);
        if (current?.cancelRequestedAt === undefined) return;
        current.cancelRequestedAt = undefined;
        await tx.saveDelivery(current);
      }, "write");
    }
    throw refuse(error.kind === "not_cancellable" ? "INVALID_TRANSITION" : "UNAVAILABLE");
  }
  return deps.store.tx(async (tx) => {
    await tx.lockKey("cancel", key);
    const again = replay(await tx.keyed("cancel", key), hash);
    if (again !== undefined) return again.response;
    const row = await visible(tx, input.deliveryId, true);
    if (row.status !== "cancelled") {
      row.status = "cancelled";
      row.updatedAt = new Date(deps.now());
      await tx.saveDelivery(row);
      await emit(tx, deps.now, deliveryServiceEvents["delivery.cancelled"], {
        data: {
          deliveryId: row.id,
          orderId: row.orderId,
          provider: row.provider,
          reasonCode: "order_cancelled",
        },
        correlationId,
        idempotencyKey: key,
      });
    }
    await tx.putKeyed("cancel", key, { requestHash: hash, response: done });
    return done;
  }, "write");
}

export async function get(deps: Deps, input: Input<"get">): Promise<Output<"get">> {
  const row = await deps.store.tx((tx) => visible(tx, input.deliveryId));
  if (row.status === "requested" || row.status === "refused" || row.feeCents === undefined) {
    throw refuse("NOT_FOUND");
  }
  return {
    deliveryId: row.id,
    orderId: row.orderId,
    provider: row.provider,
    status: row.status,
    feeCents: row.feeCents,
    ...(row.etaAt === undefined ? {} : { etaAt: iso(row.etaAt) }),
    ...(row.trackingUrl === undefined ? {} : { trackingUrl: row.trackingUrl }),
    ...(row.courierFirstName === undefined ? {} : { courierFirstName: row.courierFirstName }),
    updatedAt: row.updatedAt.toISOString(),
  };
}
