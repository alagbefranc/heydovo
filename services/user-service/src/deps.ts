import type { Address, Envelope, EventDef, Locale, Point, UserProfile } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { z } from "zod";

import type { Config } from "./config";
import { hex } from "./lib/bytes";
import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type { Actor, Store, Tx, UserRow } from "./store";

/** Where an address is (src/mapbox.ts). `undefined`: no confident match for that address. */
export interface Geocoder {
  /** `log`: the request's own logger (its correlation id). */
  geocode(
    address: Address,
    language: Locale,
    log: Logger,
  ): Promise<(Place & { placeId?: string }) | undefined>;
}

/** Where a geocoded address is: its point, and Mapbox's city and province when it gave them. */
export interface Place {
  point: Point;
  city?: string;
  province?: string;
}

/** admin-service's launch regions (step 19). Throws when it cannot answer: fail closed. */
export interface ServedArea {
  contains(place: Place): Promise<boolean>;
}

/** order-booking's open orders and bookings for a user (step 13). Throws when it cannot answer. */
export interface OpenOrders {
  hasOpen(userId: string): Promise<boolean>;
}

/**
 * admin-service's review queue (step 19): an `erasure_overdue` item (§22). `requestId` is its key:
 * the queue opens one item per request, since two daily runs at once, or a run whose flag failed
 * after the item was opened, ask for the same one again.
 */
export interface ReviewItems {
  openErasureOverdue(item: { userId: string; requestId: string; missing: string[] }): Promise<void>;
}

export interface Deps {
  store: Store;
  now: () => number;
  logger: (correlationId: string) => Logger;
  /** Without it (no MAPS_API_KEY) addAddress answers UNAVAILABLE. */
  geocoder: Geocoder | undefined;
  servedArea: ServedArea;
  openOrders: OpenOrders;
  reviewItems: ReviewItems;
}

const notYet = (what: string) => () => Promise.reject(new Error(`${what} is not built yet`));

/**
 * shortcut: stand-ins until the services they ask exist (admin-service step 19, order-booking step
 * 13); each fails closed, so addAddress and closeAccount answer UNAVAILABLE and an overdue erasure
 * stays unflagged (logged at error each day) in a deployed Worker until then.
 */
export const noServedArea: ServedArea = { contains: notYet("the served-area check") };

/**
 * D-141 item (a): on staging only, the cities in SERVED_CITIES_STAGING, matched on the geocoded
 * city and province (not what the user typed); a place without both is not served. Production and
 * local keep the fail-closed stand-in until admin-service exists, whatever the setting says.
 */
export function servedAreaFor(config: Config): ServedArea {
  const cities = config.SERVED_CITIES_STAGING;
  if (config.ENVIRONMENT !== "staging" || cities === undefined) return noServedArea;
  return {
    contains: ({ city, province }) =>
      Promise.resolve(
        city !== undefined &&
          province !== undefined &&
          cities.includes(`${province}:${city.normalize("NFC").trim().toLowerCase()}`),
      ),
  };
}
export const noOpenOrders: OpenOrders = { hasOpen: notYet("the open-orders check") };
export const noReviewItems: ReviewItems = { openErasureOverdue: notYet("the review queue") };

/** What a log may say of an unexpected error: its class and SQLSTATE, never its message. */
export const errorType = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error;
export const sqlState = (error: unknown): string | undefined => {
  if (error === null || typeof error !== "object") return undefined;
  const code = (error as Record<string, unknown>)["code"];
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
};

export const userActor = (userId: string): Actor => ({ kind: "user", userId });
export const SYSTEM: Actor = { kind: "system" };

export const isFrozen = (user: UserRow): boolean => user.frozenCount > 0;

/** A user that can still be acted on: NOT_FOUND when absent or closed. */
export function live(user: UserRow | undefined): UserRow {
  if (user === undefined || user.status === "closed") throw refuse("NOT_FOUND");
  return user;
}

export function profileOf(user: UserRow): z.input<typeof UserProfile> {
  return {
    userId: user.id,
    ...(user.phoneE164 === undefined ? {} : { phoneE164: user.phoneE164 }),
    ...(user.firstName === undefined ? {} : { firstName: user.firstName }),
    language: user.language,
    status: user.status,
    onboardingStep: user.onboardingStep,
    ...(user.verifiedAt === undefined ? {} : { verifiedAt: user.verifiedAt.toISOString() }),
    frozen: isFrozen(user),
    ...(user.fulfilmentDefault === undefined ? {} : { fulfilmentDefault: user.fulfilmentDefault }),
  };
}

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
 * first answered, and changes nothing; the same key with another input is IDEMPOTENCY_KEY_REUSED.
 * `prepare` runs outside any transaction (a provider call) only when the key is new; `work` runs
 * in the transaction that records the answer, under a lock on the key.
 */
export async function keyedWrite<P, T>(
  deps: Pick<Deps, "store">,
  options: {
    actor: Actor;
    method: string;
    input: Record<string, unknown> & { idempotencyKey: string };
    /** Whose answer it is (erased with their account); a function when the work decides it. */
    userId: string | undefined | ((response: T) => string);
    prepare?: () => Promise<P>;
    work: (tx: Tx, prepared: P) => Promise<T>;
  },
): Promise<T> {
  const { actor, method, input, userId } = options;
  const hash = await requestHash(input);
  const replay = (prior: { requestHash: string; response: unknown } | undefined) => {
    if (prior === undefined) return undefined;
    if (prior.requestHash !== hash) throw refuse("IDEMPOTENCY_KEY_REUSED");
    return { response: prior.response as T };
  };
  const first = replay(await deps.store.tx(actor, (tx) => tx.keyed(method, input.idempotencyKey)));
  if (first !== undefined) return first.response;
  const prepared = (options.prepare === undefined ? undefined : await options.prepare()) as P;
  return deps.store.tx(
    actor,
    async (tx) => {
      await tx.lockKey(method, input.idempotencyKey);
      const again = replay(await tx.keyed(method, input.idempotencyKey));
      if (again !== undefined) return again.response;
      const response = await options.work(tx, prepared);
      const owner = typeof userId === "function" ? userId(response) : userId;
      await tx.putKeyed(method, input.idempotencyKey, owner, {
        requestHash: hash,
        response: JSON.parse(JSON.stringify(response)) as unknown,
      });
      return response;
    },
    "write",
  );
}
