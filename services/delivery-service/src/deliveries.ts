import type { deliveryServiceMethods } from "@heydovo/contracts";
import { deliveryServiceEvents } from "@heydovo/contracts";
import type { z } from "zod";

import { emit, requestHash } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { courierTrackingUrl, ProviderRefusal } from "./provider";
import type {
  CourierDetails,
  DeliveryProvider,
  ProviderDelivery,
  ProviderName,
  ProviderQuote,
  QuoteRequest,
  Status,
} from "./provider";
import { refuse } from "./refuse";
import { inRegion, rankQuotes } from "./select";
import { touchedAt } from "./store";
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

/**
 * How long a booking whose outcome is unknown is asked about again. Uber keeps an idempotency key
 * 60 minutes (its OpenAPI, docs/PENDING.md "Delivery"); after that the same Create could book a
 * second courier, so we stop ten minutes before.
 */
const RESUME_WITHIN_MS = 50 * 60_000;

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

/** How `book`'s last step ended: the key's answer, and whether its own courier is nobody's. */
interface Recorded {
  response: Output<"book"> | undefined;
  orphan: boolean;
}

/** A unique index that a racing transaction won first (SQLSTATE 23505). */
const isUniqueViolation = (error: unknown) =>
  error !== null && typeof error === "object" && (error as { code?: unknown }).code === "23505";

const REFUSED_AS = {
  no_coverage: "NO_COVERAGE",
  quote_expired: "QUOTE_EXPIRED",
  request_refused: "COURIER_REFUSED",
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
 *    A retry touches the row (`updated_at`) under its lock; one it finds freed is reserved afresh.
 * 2. Create at the provider. On a first attempt a definite refusal frees the order (`refused`),
 *    and answers NO_COVERAGE, QUOTE_EXPIRED, COURIER_REFUSED (the provider does not take this very
 *    request, D-241) or UNAVAILABLE (any other 4xx, or a request that never reached the provider:
 *    no token, a 429, the breaker open), logged `book_refused`; not when another call with
 *    the same key took the row up since, whose Create may be booking a courier: the row stays
 *    reserved and answers UNAVAILABLE (`book_unresolved`). After an unknown
 *    outcome a refusal is not trusted (the first try may have booked a courier): the row stays
 *    reserved and answers UNAVAILABLE (`book_unresolved`; reconciling it needs the provider's
 *    own record, docs/PENDING.md). Anything else leaves it reserved and answers UNAVAILABLE.
 *    Asked again for RESUME_WITHIN_MS only: later the provider is never asked, and
 *    `book_unresolved` is logged as an error for staff.
 * 3. Record the booked fee and `delivery.created`, and keep the answer under the key. When the
 *    row was freed meanwhile (by hand: no call frees one that another took up), this courier
 *    belongs to no booking: it is cancelled at once, and the answer is the one the key got since,
 *    or CONFLICT.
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
        existing.status !== "requested" ||
        existing.bookKey !== key ||
        existing.quoteId !== q.id
      ) {
        throw refuse("CONFLICT");
      }
      // Taken up again under its lock, and touched, so that the call that reserved it sees that it
      // is no longer the only one asking and does not free the order (step 2).
      const mine = await tx.delivery(existing.id, true);
      if (mine?.status === "requested") {
        mine.updatedAt = touchedAt(mine, deps.now());
        await tx.saveDelivery(mine);
        return { row: mine, quote: q, resumed: true };
      }
      // Freed while we waited for the lock: nothing is booked, so it is reserved afresh below.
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
  const log = deps.logger(correlationId);
  if (resumed && deps.now() - row.createdAt.getTime() > RESUME_WITHIN_MS) {
    log.error("book_unresolved", {
      provider: q.provider,
      kind: "too_late_to_ask",
      deliveryId: row.id,
    });
    throw refuse("UNAVAILABLE");
  }
  let created: ProviderDelivery;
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
      log.warn("book_unresolved", { provider: q.provider, kind: error.kind });
      throw refuse("UNAVAILABLE");
    }
    const freed = await deps.store.tx(async (tx) => {
      const current = await tx.delivery(row.id, true);
      if (
        current?.status !== "requested" ||
        current.updatedAt.getTime() !== row.updatedAt.getTime()
      ) {
        return false;
      }
      current.status = "refused";
      current.updatedAt = touchedAt(current, deps.now());
      await tx.saveDelivery(current);
      return true;
    }, "write");
    if (freed) {
      // Our words for what was refused, never the provider's nor the value. A store's number the
      // provider does not take stops all of that store's deliveries: an error, for staff.
      log[error.fields.includes("pickup_phone") ? "error" : "warn"]("book_refused", {
        provider: q.provider,
        kind: error.kind,
        fields: error.fields,
        deliveryId: row.id,
      });
      throw refuse(REFUSED_AS[error.kind]);
    }
    // Another call took the row up meanwhile: our "no" says nothing about its courier.
    log.warn("book_unresolved", { provider: q.provider, kind: error.kind });
    throw refuse("UNAVAILABLE");
  }
  const recorded = await deps.store.tx(async (tx): Promise<Recorded> => {
    await tx.lockKey("book", key);
    const again: { response: Output<"book"> } | undefined = replay(
      await tx.keyed("book", key),
      hash,
    );
    const current = await tx.delivery(row.id, true);
    if (again?.response.deliveryId === row.id) return { response: again.response, orphan: false };
    if (again !== undefined || current?.status !== "requested") {
      // The row was freed by hand while Uber answered: the courier is nobody's, unless Uber gave
      // us one that is already booked here.
      const known = await tx.deliveryByProviderId(q.provider, created.providerDeliveryId);
      return { response: again?.response, orphan: known === undefined };
    }
    const trackingUrl = courierTrackingUrl(created.trackingUrl, log);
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
    return { response, orphan: false };
  }, "write");
  if (recorded.orphan) {
    // Staff find it in the provider's dashboard by the provider's own id.
    const orphan = {
      provider: q.provider,
      deliveryId: row.id,
      providerDeliveryId: created.providerDeliveryId,
    };
    try {
      await provider.cancel(created.providerDeliveryId);
      log.warn("book_orphan_cancelled", orphan);
    } catch (error) {
      // A courier may still come for nobody: staff cancel it there.
      log.error("book_orphan_not_cancelled", {
        ...orphan,
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  if (recorded.response === undefined) throw refuse("CONFLICT");
  return recorded.response;
}

/** A delivery a caller may see: never a `requested` or `refused` reservation. */
async function visible(tx: Tx, deliveryId: string, lock = false) {
  const row = await tx.delivery(deliveryId, lock);
  if (row === undefined || row.status === "refused") throw refuse("NOT_FOUND");
  return row;
}

/** What the provider says a delivery is now; `undefined` when it cannot say. */
async function statusAt(provider: DeliveryProvider, id: string): Promise<Status | undefined> {
  const at = await provider.get(id).catch(() => undefined);
  return at?.providerDeliveryId === id ? at.status : undefined;
}

/**
 * Cancels before pickup (an order cancelled before the courier has it). Already cancelled: done.
 * Picked up, delivered or failed: INVALID_TRANSITION, as when the provider says not cancellable
 * on a first attempt (any other refusal: UNAVAILABLE, and the mark is cleared). The row is marked
 * before the provider is asked (`cancelRequestedAt`), so the provider's own `canceled` webhook
 * landing first still reports `order_cancelled`. On a retry after an unknown outcome "not
 * cancellable" may mean that the first call cancelled it, so the provider is asked what became of
 * it: cancelled is recorded as ours, picked up or over is INVALID_TRANSITION, and no clear answer
 * is UNAVAILABLE (`cancel_unresolved`), to be asked again. A delivery that was delivered or
 * returned meanwhile keeps its end: INVALID_TRANSITION. Keyed.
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
    const unsure = unresolved && error.kind === "not_cancellable";
    const became = unsure ? await statusAt(provider, asked.providerDeliveryId) : undefined;
    if (became !== "cancelled") {
      const tooLate = became !== undefined && IN_FLIGHT_OR_DONE.has(became);
      if (unsure && !tooLate) {
        deps.logger(correlationId).warn("cancel_unresolved", { provider: asked.provider });
        throw refuse("UNAVAILABLE");
      }
      if (!unresolved || tooLate) {
        // A definite "no": nothing was cancelled, so the mark goes again.
        await deps.store.tx(async (tx) => {
          const current = await tx.delivery(asked.id, true);
          if (current?.cancelRequestedAt === undefined) return;
          current.cancelRequestedAt = undefined;
          await tx.saveDelivery(current);
        }, "write");
      }
      throw refuse(error.kind === "not_cancellable" ? "INVALID_TRANSITION" : "UNAVAILABLE");
    }
  }
  return deps.store.tx(async (tx) => {
    await tx.lockKey("cancel", key);
    const again = replay(await tx.keyed("cancel", key), hash);
    if (again !== undefined) return again.response;
    const row = await visible(tx, input.deliveryId, true);
    // Its last status landed while the provider was cancelling: it keeps it.
    if (row.status === "delivered" || row.status === "failed") throw refuse("INVALID_TRANSITION");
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
