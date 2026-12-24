import { Address } from "@heydovo/contracts";
import { postgresOutbox, postgresProcessed } from "@heydovo/sdk";
import type { SqlDb, SqlTx } from "@heydovo/sdk";
import { Client } from "pg";
import { z } from "zod";

import type { DeliveryRow, ProviderConfigRow, QuoteRow, Store, Tx } from "./store";

/**
 * The one data module of delivery-service (docs/SECURITY.md, Platform; docs/RLS_POLICIES.md):
 * every query runs inside `withSystem`, one short transaction with the actor `system` set
 * transaction-locally, so a pooled Hyperdrive connection never carries it over. Parameterised
 * single statements only; rows are checked with zod before they are used.
 * infra/db/tests/26_delivery.sql runs every statement below verbatim as svc_delivery_app
 * (test/db.test.ts keeps the texts equal).
 */

export interface Queryable {
  query(text: string, values: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
}

export interface Connection extends Queryable {
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

export const SET_ACTOR_SQL = "select set_config('app.actor_kind', 'system', true)";

export async function withSystem<T>(
  connect: Connect,
  work: (db: Queryable) => Promise<T>,
  access: "read" | "write" = "read",
): Promise<T> {
  const connection = await connect();
  try {
    await connection.query(
      access === "read" ? "begin transaction read only" : "begin transaction read write",
      [],
    );
    try {
      await connection.query(SET_ACTOR_SQL, []);
      const result = await work(connection);
      await connection.query("commit", []);
      return result;
    } catch (error) {
      await connection.query("rollback", []).catch(() => undefined);
      throw error;
    }
  } finally {
    await connection.end().catch(() => undefined);
  }
}

/** A Hyperdrive connection (one per call; Hyperdrive pools them), bounded in time. */
export function hyperdriveConnect(hyperdrive: Hyperdrive): Connect {
  return async () => {
    const client = new Client({
      connectionString: hyperdrive.connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    });
    // A socket error with no query running (workerd's "This socket has been closed" when the
    // socket is read after `end()`) is emitted on the client; without a listener it becomes an
    // uncaught error. A query running at the time is rejected by pg itself, so nothing is lost.
    client.on("error", () => undefined);
    try {
      await client.connect();
    } catch (error) {
      // Closed too when it never opened, or a socket still connecting would be left behind.
      await client.end().catch(() => undefined);
      throw error;
    }
    return {
      query: async (text, values) => client.query(text, [...values]),
      end: () => client.end(),
    };
  };
}

// --- Statements ----------------------------------------------------------------------------------

export const CONFIGS_SQL = `select provider, enabled, regions, priority from delivery.provider_config
  order by priority, provider`;

const QUOTE_COLUMNS = `id, provider, provider_quote_id, pickup, dropoff, order_value_cents,
  ready_at, fee_cents, eta_at, expires_at, created_at`;
export const QUOTE_INSERT_SQL = `insert into delivery.quotes (${QUOTE_COLUMNS})
  values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11)`;
export const QUOTE_SQL = `select ${QUOTE_COLUMNS} from delivery.quotes where id = $1`;

const DELIVERY_COLUMNS = `id, order_id, provider, quote_id, book_key, status, provider_delivery_id,
  fee_cents, eta_at, tracking_url, courier_first_name, cancel_requested_at, created_at, updated_at`;
export const DELIVERY_SQL = `select ${DELIVERY_COLUMNS} from delivery.deliveries where id = $1`;
export const DELIVERY_LOCK_SQL = `select ${DELIVERY_COLUMNS} from delivery.deliveries where id = $1
  for update`;
export const DELIVERY_FOR_ORDER_SQL = `select ${DELIVERY_COLUMNS} from delivery.deliveries
  where order_id = $1 and status <> 'refused'`;
export const DELIVERY_REFUSED_FOR_ORDER_SQL = `select ${DELIVERY_COLUMNS} from delivery.deliveries
  where order_id = $1 and status = 'refused' order by created_at desc limit 1`;
export const DELIVERY_FOR_QUOTE_SQL = `select ${DELIVERY_COLUMNS} from delivery.deliveries
  where quote_id = $1 and status <> 'refused'`;
export const DELIVERY_BY_PROVIDER_SQL = `select ${DELIVERY_COLUMNS} from delivery.deliveries
  where provider = $1 and provider_delivery_id = $2 for update`;
export const DELIVERIES_TO_POLL_SQL = `select ${DELIVERY_COLUMNS} from delivery.deliveries
  where status in ('created', 'assigned', 'picked_up') and provider_delivery_id is not null
    and created_at >= $1
  order by updated_at limit $2`;
export const DELIVERY_INSERT_SQL = `insert into delivery.deliveries (${DELIVERY_COLUMNS})
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`;
export const DELIVERY_SAVE_SQL = `update delivery.deliveries set status = $2,
  provider_delivery_id = $3, fee_cents = $4, eta_at = $5, tracking_url = $6,
  courier_first_name = $7, updated_at = $8, cancel_requested_at = $9
  where id = $1`;

export const PROVIDER_EVENT_SQL = `insert into delivery.provider_events (provider,
  provider_event_id, delivery_id, type, status, at) values ($1, $2, $3, $4, $5, $6)
  on conflict (provider, provider_event_id) do nothing returning provider_event_id`;

export const KEY_LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended($1, 0))";
export const KEYED_SQL = `select request_hash, response from delivery.idempotency
  where method = $1 and idempotency_key = $2`;
export const KEYED_INSERT_SQL = `insert into delivery.idempotency (method, idempotency_key,
  request_hash, response) values ($1, $2, $3, $4::jsonb)`;

// §22: snapshots no longer needed (see src/privacy.ts): only a booking whose outcome is still
// unknown (`requested`) resends them; once booked, the courier has them.
export const SCRUB_SQL = `update delivery.quotes q set pickup = null, dropoff = null
  where (q.pickup is not null or q.dropoff is not null) and q.expires_at <= $1
    and not exists (select 1 from delivery.deliveries d where d.quote_id = q.id
      and d.status = 'requested')
  returning q.id`;
export const ERASURE_INSERT_SQL = `insert into delivery.erasures (user_id, closed_at)
  values ($1, $2) on conflict (user_id) do nothing`;
export const ERASURES_DUE_SQL = `select e.user_id from delivery.erasures e
  where e.answered_at is null and not exists (select 1 from delivery.quotes q
    where q.created_at <= e.closed_at and (q.pickup is not null or q.dropoff is not null))
  order by e.closed_at limit 100`;
export const ERASURE_DONE_SQL = `update delivery.erasures set answered_at = $2
  where user_id = $1 and answered_at is null`;

// --- Rows ----------------------------------------------------------------------------------------

const Time = z
  .union([z.date(), z.string()])
  .transform((value) => new Date(value))
  .refine((date) => !Number.isNaN(date.getTime()));
const Opt = <T extends z.ZodType>(schema: T) =>
  schema.nullable().transform((value) => value ?? undefined);
const Provider = z.literal("uber_direct");
const Json = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (typeof v === "string" ? (JSON.parse(v) as unknown) : v), schema);

const QuoteRecord = z
  .object({
    id: z.uuid(),
    provider: Provider,
    provider_quote_id: z.string(),
    pickup: Opt(Json(Address)),
    dropoff: Opt(Json(Address)),
    order_value_cents: z.coerce.number().int(),
    ready_at: Time,
    fee_cents: z.coerce.number().int(),
    eta_at: Time,
    expires_at: Time,
    created_at: Time,
  })
  .transform((r): QuoteRow => ({
    id: r.id,
    provider: r.provider,
    providerQuoteId: r.provider_quote_id,
    pickup: r.pickup,
    dropoff: r.dropoff,
    orderValueCents: r.order_value_cents,
    readyAt: r.ready_at,
    feeCents: r.fee_cents,
    etaAt: r.eta_at,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  }));

const DeliveryRecord = z
  .object({
    id: z.uuid(),
    order_id: z.uuid(),
    provider: Provider,
    quote_id: z.uuid(),
    book_key: z.string(),
    status: z.enum([
      "requested",
      "refused",
      "created",
      "assigned",
      "picked_up",
      "delivered",
      "cancelled",
      "failed",
    ]),
    provider_delivery_id: Opt(z.string()),
    fee_cents: Opt(z.coerce.number().int()),
    eta_at: Opt(Time),
    tracking_url: Opt(z.string()),
    courier_first_name: Opt(z.string()),
    cancel_requested_at: Opt(Time),
    created_at: Time,
    updated_at: Time,
  })
  .transform((r): DeliveryRow => ({
    id: r.id,
    orderId: r.order_id,
    provider: r.provider,
    quoteId: r.quote_id,
    bookKey: r.book_key,
    status: r.status,
    providerDeliveryId: r.provider_delivery_id,
    feeCents: r.fee_cents,
    etaAt: r.eta_at,
    trackingUrl: r.tracking_url,
    courierFirstName: r.courier_first_name,
    cancelRequestedAt: r.cancel_requested_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));

const ConfigRecord = z
  .object({
    provider: Provider,
    enabled: z.boolean(),
    regions: Opt(z.array(z.string())),
    priority: z.int(),
  })
  .transform((r): ProviderConfigRow => ({
    provider: r.provider,
    enabled: r.enabled,
    regions: r.regions,
    priority: r.priority,
  }));

const iso = (date: Date | undefined) => date?.toISOString() ?? null;

const outbox = postgresOutbox("delivery");
const processed = postgresProcessed("delivery");

export function postgresTx(db: Queryable): Tx {
  const rows = async (text: string, values: readonly unknown[]) =>
    (await db.query(text, values)).rows;
  const one = async <T>(schema: z.ZodType<T>, text: string, values: readonly unknown[]) => {
    const [row] = await rows(text, values);
    return row === undefined ? undefined : schema.parse(row);
  };
  const sql: SqlTx = {
    query: async (text, params = []) =>
      (await db.query(text, params)).rows as Record<string, unknown>[],
  };
  return {
    providerConfigs: async () => (await rows(CONFIGS_SQL, [])).map((r) => ConfigRecord.parse(r)),
    async insertQuote(q) {
      await rows(QUOTE_INSERT_SQL, [
        q.id,
        q.provider,
        q.providerQuoteId,
        q.pickup === undefined ? null : JSON.stringify(q.pickup),
        q.dropoff === undefined ? null : JSON.stringify(q.dropoff),
        q.orderValueCents,
        q.readyAt.toISOString(),
        q.feeCents,
        q.etaAt.toISOString(),
        q.expiresAt.toISOString(),
        q.createdAt.toISOString(),
      ]);
    },
    quote: (id) => one(QuoteRecord, QUOTE_SQL, [id]),
    delivery: (id, lock = false) =>
      one(DeliveryRecord, lock ? DELIVERY_LOCK_SQL : DELIVERY_SQL, [id]),
    deliveryForOrder: (orderId) => one(DeliveryRecord, DELIVERY_FOR_ORDER_SQL, [orderId]),
    refusedForOrder: (orderId) => one(DeliveryRecord, DELIVERY_REFUSED_FOR_ORDER_SQL, [orderId]),
    deliveryForQuote: (quoteId) => one(DeliveryRecord, DELIVERY_FOR_QUOTE_SQL, [quoteId]),
    deliveryByProviderId: (provider, id) =>
      one(DeliveryRecord, DELIVERY_BY_PROVIDER_SQL, [provider, id]),
    deliveriesToPoll: async (since, limit) =>
      (await rows(DELIVERIES_TO_POLL_SQL, [since.toISOString(), limit])).map((r) =>
        DeliveryRecord.parse(r),
      ),
    async insertDelivery(d) {
      await rows(DELIVERY_INSERT_SQL, [
        d.id,
        d.orderId,
        d.provider,
        d.quoteId,
        d.bookKey,
        d.status,
        d.providerDeliveryId ?? null,
        d.feeCents ?? null,
        iso(d.etaAt),
        d.trackingUrl ?? null,
        d.courierFirstName ?? null,
        iso(d.cancelRequestedAt),
        d.createdAt.toISOString(),
        d.updatedAt.toISOString(),
      ]);
    },
    async saveDelivery(d) {
      await rows(DELIVERY_SAVE_SQL, [
        d.id,
        d.status,
        d.providerDeliveryId ?? null,
        d.feeCents ?? null,
        iso(d.etaAt),
        d.trackingUrl ?? null,
        d.courierFirstName ?? null,
        d.updatedAt.toISOString(),
        iso(d.cancelRequestedAt),
      ]);
    },
    recordProviderEvent: async (e) =>
      (
        await rows(PROVIDER_EVENT_SQL, [
          e.provider,
          e.providerEventId,
          e.deliveryId,
          e.type,
          e.status,
          e.at.toISOString(),
        ])
      ).length === 1,
    async lockKey(method, key) {
      await rows(KEY_LOCK_SQL, [`${method}:${key}`]);
    },
    keyed: (method, key) =>
      one(
        z
          .object({ request_hash: z.string(), response: z.unknown() })
          .transform((r) => ({ requestHash: r.request_hash, response: r.response })),
        KEYED_SQL,
        [method, key],
      ),
    async putKeyed(method, key, row) {
      await rows(KEYED_INSERT_SQL, [method, key, row.requestHash, JSON.stringify(row.response)]);
    },
    writeEvent: (envelope) => outbox.insert(sql, envelope),
    recordEvent: (eventId) => processed.recordOnce(sql, eventId),
    async pruneEvents() {
      await processed.prune(sql, 30 * 86_400_000);
    },
    scrubSnapshots: async (now) => (await rows(SCRUB_SQL, [now.toISOString()])).length,
    async addErasure(userId, closedAt) {
      await rows(ERASURE_INSERT_SQL, [userId, closedAt.toISOString()]);
    },
    erasuresDue: async () =>
      (await rows(ERASURES_DUE_SQL, [])).map(
        (r) => z.object({ user_id: z.uuid() }).parse(r).user_id,
      ),
    async markErased(userId, at) {
      await rows(ERASURE_DONE_SQL, [userId, at.toISOString()]);
    },
  };
}

export function postgresStore(connect: Connect): Store {
  return {
    tx: (work, access = "read") => withSystem(connect, (db) => work(postgresTx(db)), access),
  };
}

/** The sdk's database interface (the outbox publisher), as system, one transaction per call. */
export function postgresDb(connect: Connect): SqlDb {
  return {
    transaction: (fn) =>
      withSystem(
        connect,
        (db) =>
          fn({
            query: async (text, params = []) =>
              (await db.query(text, params)).rows as Record<string, unknown>[],
          }),
        "write",
      ),
  };
}
