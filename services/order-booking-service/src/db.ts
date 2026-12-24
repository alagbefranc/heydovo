import { Address, OrderStatus, PaymentPlan, Totals } from "@heydovo/contracts";
import { postgresOutbox, postgresProcessed } from "@heydovo/sdk";
import type { SqlDb, SqlTx } from "@heydovo/sdk";
import { Client } from "pg";
import { z } from "zod";

import { refuse } from "./refuse";
import type {
  Actor,
  BookingRow,
  FinalQuote,
  KeyedRow,
  LineRow,
  OrderRow,
  OverCap,
  Settlement,
  StatusEventRow,
  Store,
  Tx,
} from "./store";

/**
 * The one data module of order-booking-service (docs/SECURITY.md, Platform; docs/RLS_POLICIES.md,
 * "orders tables"): every query runs inside `withActor`, one short transaction with the actor set
 * transaction-locally, so a pooled Hyperdrive connection never carries it over. Parameterised
 * single statements only; rows are checked with zod before they are used. A state change, its
 * status event, its outbox event and its wallet steps (`settlements`) are written in the one
 * transaction the caller opens, so they commit or roll back together.
 * infra/db/tests/29_orders.sql runs every `*_SQL` statement below verbatim as svc_orders_app
 * (test/db.test.ts keeps the texts equal); the savepoint commands cannot run inside pgTAP's
 * function and are covered by test/pg (a real database).
 */

export interface Queryable {
  query(text: string, values: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
}

export interface Connection extends Queryable {
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

export const SET_ACTOR_SQL = `select set_config('app.actor_kind', $1, true),
  set_config('app.user_id', $2, true), set_config('app.vendor_id', $3, true),
  set_config('app.vendor_role', $4, true), set_config('app.vendor_status', $5, true),
  set_config('app.staff_role', $6, true)`;

/** The six context values of an actor; an unset one is the empty string (reads as NULL). */
export function contextOf(actor: Actor): string[] {
  switch (actor.kind) {
    case "user":
      return ["user", actor.userId, "", "", "", ""];
    case "vendor":
      return ["vendor", "", actor.vendorId, actor.vendorRole, actor.vendorStatus, ""];
    case "staff":
      return ["staff", "", "", "", "", actor.staffRole];
    case "system":
      return ["system", "", "", "", "", ""];
  }
}

export async function withActor<T>(
  connect: Connect,
  actor: Actor,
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
      await connection.query(SET_ACTOR_SQL, contextOf(actor));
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

/** A connection (one per transaction; Hyperdrive pools them), bounded in time. */
export function urlConnect(connectionString: string): Connect {
  return async () => {
    const client = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    });
    // A socket error after the work (pg-cloudflare's reader once the connection is ended) would
    // otherwise be an unhandled 'error' event; one during a query already rejects that query.
    client.on("error", () => undefined);
    try {
      await client.connect();
    } catch (error) {
      await client.end().catch(() => undefined);
      throw error;
    }
    return {
      query: async (text, values) => client.query(text, [...values]),
      end: () => client.end(),
    };
  };
}

export const hyperdriveConnect = (hyperdrive: Hyperdrive): Connect =>
  urlConnect(hyperdrive.connectionString);

// --- Statements ----------------------------------------------------------------------------------

const ORDER_COLUMNS = `id, ref, user_id, vendor_id, vendor_name, location_id, fulfilment, status,
  items_subtotal_cents, items_tax_cents, fees_tax_cents, tax_cents, delivery_fee_cents,
  delivery_fee_tax_cents, service_fee_cents, total_cents, commission_bps, province, summary_hash,
  summary_shown_at, payment_plan, address_id, dropoff, pickup_address, quote_id, quote_fee_cents,
  quote_expires_at, eta_at, payment_expires_at, hold_id, paid_by_link, accept_deadline, ready_at,
  delivery_id, delivery_booked_fee_cents, delivery_provider, tracking_url, courier_pending,
  booking_quote_id, over_cap, pickup_code_hash, pickup_code_tries, settlements, erase_after,
  idempotency_key, correlation_id, created_at, updated_at, saved_card, points_used`;
// The order and its lines in one row; the lines follow the order's own RLS, `removed` ones unseen.
const ORDER_SELECT = `select o.*, (select coalesce(jsonb_agg(jsonb_build_object('id', i.id,
    'productId', i.product_id, 'name', i.name_snapshot, 'qty', i.qty,
    'unitPriceCents', i.unit_price_cents, 'taxCategory', i.tax_category, 'taxCents', i.tax_cents,
    'status', i.status, 'proposedSubstituteId', i.proposed_substitute_id) order by i.position),
    '[]'::jsonb) from orders.order_items i where i.order_id = o.id and i.status <> 'removed') as lines
  from orders.orders o`;
export const ORDER_SQL = `${ORDER_SELECT} where o.id = $1`;
export const ORDER_LOCK_SQL = `${ORDER_SELECT} where o.id = $1 for update of o`;
export const ORDER_BY_REF_SQL = `${ORDER_SELECT} where o.ref = $1`;
export const VENDOR_ORDERS_SQL = `${ORDER_SELECT} where o.vendor_id = $1
    and ($2::uuid[] is null or o.location_id = any($2::uuid[]))
    and ($3::text[] is null or o.status = any($3::text[]))
    and ($4::timestamptz is null or o.created_at >= $4::timestamptz)
    and ($5::timestamptz is null or o.created_at < $5::timestamptz)
    and ($6::uuid is null or o.id < $6::uuid)
  order by o.id desc limit $7`;
// Open by the state machines (src/machine.ts), or a wallet step still to take (src/settle.ts).
// The predicate is 0029's `orders_sweep` index's own, so the sweep never scans closed history.
export const OPEN_ORDERS_SQL = `${ORDER_SELECT} where (o.status in ('DRAFT', 'SUMMARY_SHOWN',
    'AWAITING_PAYMENT', 'CONFIRMED', 'ACCEPTED', 'PREPARING', 'READY', 'COURIER_ASSIGNED',
    'PICKED_UP', 'READY_FOR_PICKUP') or o.settlements_pending)
    and ($1::uuid is null or o.id > $1::uuid)
  order by o.id limit $2`;
export const USER_ORDERS_SQL = `${ORDER_SELECT} where o.user_id = $1 order by o.id`;
export const ORDERS_TO_ERASE_SQL = `${ORDER_SELECT} where o.erase_after <= $1
    and o.dropoff is not null
  order by o.erase_after limit $2`;

export const ORDER_INSERT_SQL = `insert into orders.orders (${ORDER_COLUMNS})
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19,
    $20, $21::jsonb, $22, $23::jsonb, $24::jsonb, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34,
    $35, $36, $37, $38, $39, $40::jsonb, $41, $42, $43::jsonb, $44, $45, $46, $47, $48, $49::jsonb,
    $50)`;
// Every mutable column (never the id, the parties, the key, the correlation id or the creation).
export const ORDER_SAVE_SQL = `update orders.orders set ref = $2, vendor_name = $3,
  location_id = $4, fulfilment = $5, status = $6, items_subtotal_cents = $7, items_tax_cents = $8,
  fees_tax_cents = $9, tax_cents = $10, delivery_fee_cents = $11, delivery_fee_tax_cents = $12,
  service_fee_cents = $13, total_cents = $14, commission_bps = $15, province = $16,
  summary_hash = $17, summary_shown_at = $18, payment_plan = $19::jsonb, address_id = $20,
  dropoff = $21::jsonb, pickup_address = $22::jsonb, quote_id = $23, quote_fee_cents = $24,
  quote_expires_at = $25, eta_at = $26, payment_expires_at = $27, hold_id = $28,
  paid_by_link = $29, accept_deadline = $30, ready_at = $31, delivery_id = $32,
  delivery_booked_fee_cents = $33, delivery_provider = $34, tracking_url = $35,
  courier_pending = $36, booking_quote_id = $37, over_cap = $38::jsonb, pickup_code_hash = $39,
  pickup_code_tries = $40, settlements = $41::jsonb, erase_after = $42, updated_at = $43,
  saved_card = $44::jsonb, points_used = $45
  where id = $1
  returning id`;

// The lines as arrays, one entry per position ($2 to $11). A line is never deleted: a changed one
// is updated in place, a new one inserted, and positions past the list marked `removed`.
const LINES = `unnest($2::int[], $3::uuid[], $4::uuid[], $5::text[], $6::int[], $7::int[],
    $8::text[], $9::int[], $10::text[], $11::uuid[])
    as v(position, id, product_id, name_snapshot, qty, unit_price_cents, tax_category, tax_cents,
      status, proposed_substitute_id)`;
export const LINES_UPDATE_SQL = `update orders.order_items i set id = v.id,
  product_id = v.product_id, name_snapshot = v.name_snapshot, qty = v.qty,
  unit_price_cents = v.unit_price_cents, tax_category = v.tax_category, tax_cents = v.tax_cents,
  status = v.status, proposed_substitute_id = v.proposed_substitute_id
  from ${LINES}
  where i.order_id = $1 and i.position = v.position
    and (i.id, i.product_id, i.name_snapshot, i.qty, i.unit_price_cents, i.tax_category,
      i.tax_cents, i.status, i.proposed_substitute_id) is distinct from (v.id, v.product_id,
      v.name_snapshot, v.qty, v.unit_price_cents, v.tax_category, v.tax_cents, v.status,
      v.proposed_substitute_id)`;
export const LINES_INSERT_SQL = `insert into orders.order_items (order_id, position, id,
  product_id, name_snapshot, qty, unit_price_cents, tax_category, tax_cents, status,
  proposed_substitute_id)
  select $1::uuid, v.position, v.id, v.product_id, v.name_snapshot, v.qty, v.unit_price_cents,
    v.tax_category, v.tax_cents, v.status, v.proposed_substitute_id
  from ${LINES}
  where not exists (select 1 from orders.order_items i where i.order_id = $1::uuid
    and i.position = v.position)`;
export const LINES_REMOVE_SQL = `update orders.order_items set status = 'removed',
  proposed_substitute_id = null
  where order_id = $1 and position >= $2 and status <> 'removed'`;

export const STATUS_EVENT_INSERT_SQL = `insert into orders.status_events (ref_type, ref_id,
  from_status, to_status, actor_kind, staff_id, via, reason, at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`;
export const STATUS_EVENTS_SQL = `select ref_type, ref_id, from_status, to_status, actor_kind,
  staff_id, via, reason, at from orders.status_events
  where ref_type = $1 and ref_id = $2 order by id`;

export const KEY_LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended($1, 0))";
export const KEYED_SQL = `select request_hash, response, created_at from orders.idempotency
  where method = $1 and idempotency_key = $2`;
export const KEYED_INSERT_SQL = `insert into orders.idempotency (method, idempotency_key,
  request_hash, response, created_at) values ($1, $2, $3, $4::jsonb, $5)`;
export const KEYED_DELETE_SQL = `delete from orders.idempotency
  where (method, idempotency_key) in (select method, idempotency_key from orders.idempotency
    where created_at < $1 order by created_at limit $2)
  returning method`;
/** D-164: the confirm methods' answers stored with a link (written before D-164), once it is dead. */
export const KEYED_LINK_DELETE_SQL = `delete from orders.idempotency
  where (method, idempotency_key) in (select method, idempotency_key from orders.idempotency
    where method in ('requestConfirmation', 'requestBookingConfirmation',
      'requestExtraConfirmation')
      and ((response ->> 'pinLinkUrl') is not null or (response ->> 'payLinkUrl') is not null)
      and created_at < $1 order by created_at limit $2)
  returning method`;
/**
 * D-164 (amended): the mint lease on a link, a row of the key table under the `mintLease` method
 * and the link's own key (src/lease.ts). Both statements judge time by the database's clock at the
 * statement (`statement_timestamp()`, after the key's lock was taken; `now()` would be the
 * transaction's start, before it): a lease past its `until` (a crashed holder's) gives way, then
 * ours goes in, ending $4 ms on, unless another holder's is there (nothing returned). Only the
 * holder's hash is stored, and a holder deletes only its own. The deletes never touch a row of
 * another method (the `^mintLease` rail), so no keyed answer is lost.
 */
export const LEASE_EXPIRED_DELETE_SQL = `delete from orders.idempotency
  where method = $1 and idempotency_key = $2 and method ~ '^mintLease'
    and (response ->> 'until')::timestamptz <= statement_timestamp()`;
export const LEASE_INSERT_SQL = `insert into orders.idempotency (method, idempotency_key,
  request_hash, response, created_at)
  values ($1, $2, $3, jsonb_build_object('until',
    statement_timestamp() + make_interval(secs => $4::double precision / 1000)),
    statement_timestamp())
  on conflict (method, idempotency_key) do nothing
  returning method`;
export const LEASE_RELEASE_SQL = `delete from orders.idempotency
  where method = $1 and idempotency_key = $2 and request_hash = $3 and method ~ '^mintLease'
  returning method`;

export const PROCESSED_SQL = "select event_id from orders.processed_events where event_id = $1";

/** A trades booking as drafted (D-138 item 2, migration 0033); the order's savepoint is reused. */
export const BOOKING_INSERT_SQL = `insert into orders.bookings (id, ref, user_id, vendor_id,
  vendor_name, service_id, service_name, quote_id, slot_start, slot_end, emergency, address_id,
  address, notes, photo_keys, status, callout_fee_cents, items_tax_cents, fees_tax_cents, tax_cents,
  service_fee_cents, total_cents, commission_bps, province, summary_hash, summary_shown_at,
  payment_plan, idempotency_key, correlation_id, created_at, updated_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::text[], $16, $17, $18,
    $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31)`;
export const BOOKING_SQL = "select * from orders.bookings where id = $1";
export const BOOKING_LOCK_SQL = "select * from orders.bookings where id = $1 for update";
export const BOOKING_BY_REF_SQL = "select * from orders.bookings where ref = $1";
/**
 * The fields a booking changes (confirmation, the mark, payment, cancel, expiry, erasure, the final
 * price: 0033's and 0039's `final_*` columns).
 */
export const BOOKING_SAVE_SQL = `update orders.bookings set status = $2, summary_shown_at = $3,
  payment_expires_at = $4, hold_id = $5, updated_at = $6, slot_id = $7, settlements = $8::jsonb,
  erase_after = $9, address = $10::jsonb, notes = $11, photo_keys = $12::text[],
  final_amount_cents = $13, final_summary_hash = $14, final_quote_state = $15,
  final_revision = $16, final_extra_cents = $17, final_tax_cents = $18, final_total_cents = $19,
  final_quote_expires_at = $20, final_notes = $21, final_reminded_at = $22, final_hold_id = $23,
  final_declines = $24
  where id = $1 returning id`;
/** Bookings the sweep has work on, by id, after $1 (the partial index `bookings_sweep`'s predicate). */
export const OPEN_BOOKINGS_SQL = `select * from orders.bookings
  where (status in ('DRAFT', 'SUMMARY_SHOWN', 'AWAITING_PAYMENT', 'BOOKED', 'ON_THE_WAY',
    'STARTED', 'FINAL_QUOTE_PENDING', 'FINAL_APPROVED', 'DONE') or settlements_pending)
    and ($1::uuid is null or id > $1)
  order by id limit $2`;
export const USER_BOOKINGS_SQL = "select * from orders.bookings where user_id = $1 order by id";
/** Past their erasure date and still holding a snapshot (the partial index `bookings_erase`). */
export const BOOKINGS_TO_ERASE_SQL = `select * from orders.bookings where erase_after <= $1
    and (address is not null or notes is not null or cardinality(photo_keys) > 0)
  order by erase_after limit $2`;
/** Around the order's insert: a ref another order holds is given back as `false` (not an error). */
export const INSERT_SAVEPOINT = "savepoint order_insert";
export const INSERT_RELEASE = "release savepoint order_insert";
export const INSERT_ROLLBACK = "rollback to savepoint order_insert";
export const KEY_SAVEPOINT = "savepoint key_as_system";
export const KEY_RELEASE = "release savepoint key_as_system";
export const KEY_ROLLBACK = "rollback to savepoint key_as_system";

// --- Rows ----------------------------------------------------------------------------------------

const Time = z
  .union([z.date(), z.string()])
  .transform((value) => new Date(value))
  .refine((date) => !Number.isNaN(date.getTime()));
const Opt = <T extends z.ZodType>(schema: T) =>
  schema.nullable().transform((value) => value ?? undefined);
const Int = z.coerce.number().int();
const Json = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (typeof v === "string" ? (JSON.parse(v) as unknown) : v), schema);

const Line = z
  .object({
    id: z.uuid(),
    productId: z.uuid(),
    name: z.string(),
    qty: z.int(),
    unitPriceCents: z.int(),
    taxCategory: z.string(),
    taxCents: z.int(),
    status: z.enum(["ok", "substituted", "refunded"]),
    proposedSubstituteId: Opt(z.uuid()),
  })
  .transform((l): LineRow => l);

const OverCapRecord = z
  .looseObject({
    quoteId: z.uuid(),
    quoteCents: z.int(),
    extraCents: z.int(),
    extraSummaryHash: z.string(),
    extraPlan: PaymentPlan,
    replyBy: Time,
    payBy: Time.optional(),
  })
  .transform((o) => o as OverCap);

const SettlementRecord = z
  .looseObject({
    key: z.string(),
    kind: z.enum([
      "release",
      "capture",
      "refund",
      "compensate",
      "cancel_delivery",
      "slot_check",
      "consume",
      "courier_tries",
    ]),
  })
  .transform((s) => s as unknown as Settlement);

const OrderRecord = z
  .object({
    id: z.uuid(),
    ref: z.string(),
    user_id: z.uuid(),
    vendor_id: z.uuid(),
    vendor_name: z.string(),
    location_id: z.uuid(),
    fulfilment: z.enum(["delivery", "pickup"]),
    status: OrderStatus,
    items_subtotal_cents: Int,
    items_tax_cents: Int,
    fees_tax_cents: Int,
    tax_cents: Int,
    delivery_fee_cents: Int,
    delivery_fee_tax_cents: Int,
    service_fee_cents: Int,
    total_cents: Int,
    commission_bps: Int,
    province: z.string(),
    summary_hash: z.string(),
    summary_shown_at: Time,
    payment_plan: Json(PaymentPlan),
    address_id: Opt(z.uuid()),
    dropoff: Opt(Json(Address)),
    pickup_address: Json(Address),
    quote_id: Opt(z.uuid()),
    quote_fee_cents: Opt(Int),
    quote_expires_at: Opt(Time),
    eta_at: Opt(Time),
    payment_expires_at: Opt(Time),
    hold_id: Opt(z.uuid()),
    paid_by_link: z.boolean(),
    accept_deadline: Opt(Time),
    ready_at: Opt(Time),
    delivery_id: Opt(z.uuid()),
    delivery_booked_fee_cents: Opt(Int),
    delivery_provider: Opt(z.string()),
    tracking_url: Opt(z.string()),
    courier_pending: z.boolean(),
    booking_quote_id: Opt(z.uuid()),
    over_cap: Opt(Json(OverCapRecord)),
    pickup_code_hash: Opt(z.string()),
    pickup_code_tries: Int,
    settlements: Json(z.array(SettlementRecord)),
    erase_after: Opt(Time),
    idempotency_key: z.string(),
    correlation_id: z.uuid(),
    created_at: Time,
    updated_at: Time,
    // As 0037's check: the Vault's id, a brand of 1 to 20 characters, four digits.
    saved_card: Opt(
      Json(
        z.object({
          cardId: z.uuid(),
          brand: z.string().min(1).max(20),
          last4: z.string().regex(/^[0-9]{4}$/),
        }),
      ),
    ),
    points_used: Int,
    lines: Json(z.array(Line)),
  })
  .transform((r): OrderRow => ({
    id: r.id,
    ref: r.ref,
    userId: r.user_id,
    vendorId: r.vendor_id,
    vendorName: r.vendor_name,
    locationId: r.location_id,
    fulfilment: r.fulfilment,
    status: r.status,
    lines: r.lines,
    totals: Totals.parse({
      itemsSubtotalCents: r.items_subtotal_cents,
      itemsTaxCents: r.items_tax_cents,
      feesTaxCents: r.fees_tax_cents,
      taxCents: r.tax_cents,
      deliveryFeeCents: r.delivery_fee_cents,
      serviceFeeCents: r.service_fee_cents,
      totalCents: r.total_cents,
    }),
    deliveryFeeTaxCents: r.delivery_fee_tax_cents,
    commissionBps: r.commission_bps,
    province: r.province,
    summaryHash: r.summary_hash,
    summaryShownAt: r.summary_shown_at,
    paymentPlan: r.payment_plan,
    savedCard: r.saved_card,
    pointsUsed: r.points_used,
    addressId: r.address_id,
    dropoff: r.dropoff,
    pickupAddress: r.pickup_address,
    quoteId: r.quote_id,
    quoteFeeCents: r.quote_fee_cents,
    quoteExpiresAt: r.quote_expires_at,
    etaAt: r.eta_at,
    paymentExpiresAt: r.payment_expires_at,
    holdId: r.hold_id,
    paidByLink: r.paid_by_link,
    acceptDeadline: r.accept_deadline,
    readyAt: r.ready_at,
    deliveryId: r.delivery_id,
    deliveryBookedFeeCents: r.delivery_booked_fee_cents,
    deliveryProvider: r.delivery_provider,
    trackingUrl: r.tracking_url,
    courierPending: r.courier_pending,
    bookingQuoteId: r.booking_quote_id,
    overCap: r.over_cap,
    pickupCodeHash: r.pickup_code_hash,
    pickupCodeTries: r.pickup_code_tries,
    settlements: r.settlements,
    eraseAfter: r.erase_after,
    idempotencyKey: r.idempotency_key,
    correlationId: r.correlation_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));

const BookingRecord = z
  .object({
    id: z.uuid(),
    ref: z.string(),
    user_id: z.uuid(),
    vendor_id: z.uuid(),
    vendor_name: z.string(),
    service_id: z.uuid(),
    service_name: z.string(),
    slot_start: Time,
    slot_end: Time,
    emergency: z.boolean(),
    address_id: z.uuid(),
    address: Opt(Json(Address)),
    notes: Opt(z.string()),
    photo_keys: z.array(z.string()),
    status: z.string(),
    callout_fee_cents: Int,
    items_tax_cents: Int,
    fees_tax_cents: Int,
    tax_cents: Int,
    service_fee_cents: Int,
    total_cents: Int,
    commission_bps: Int,
    province: z.string(),
    summary_hash: z.string(),
    summary_shown_at: Time,
    payment_plan: Json(PaymentPlan),
    payment_expires_at: Opt(Time),
    hold_id: Opt(z.uuid()),
    slot_id: Opt(z.uuid()),
    settlements: Json(z.array(SettlementRecord)),
    erase_after: Opt(Time),
    final_amount_cents: Opt(Int),
    final_summary_hash: Opt(z.string()),
    final_quote_state: Opt(z.enum(["pending", "approved", "declined"])),
    final_revision: Opt(z.coerce.number().pipe(z.union([z.literal(1), z.literal(2)]))),
    final_extra_cents: Opt(Int),
    final_tax_cents: Opt(Int),
    final_total_cents: Opt(Int),
    final_quote_expires_at: Opt(Time),
    final_notes: Opt(z.string()),
    final_reminded_at: Opt(Time),
    final_hold_id: Opt(z.uuid()),
    final_declines: Int,
    idempotency_key: z.string(),
    correlation_id: z.uuid(),
    created_at: Time,
    updated_at: Time,
  })
  .transform((r): BookingRow => ({
    id: r.id,
    ref: r.ref,
    userId: r.user_id,
    vendorId: r.vendor_id,
    vendorName: r.vendor_name,
    serviceId: r.service_id,
    serviceName: r.service_name,
    slotStart: r.slot_start,
    slotEnd: r.slot_end,
    emergency: r.emergency,
    addressId: r.address_id,
    address: r.address,
    notes: r.notes,
    photoKeys: r.photo_keys,
    status: r.status,
    calloutFeeCents: r.callout_fee_cents,
    totals: Totals.parse({
      itemsSubtotalCents: r.callout_fee_cents,
      itemsTaxCents: r.items_tax_cents,
      feesTaxCents: r.fees_tax_cents,
      taxCents: r.tax_cents,
      deliveryFeeCents: 0,
      serviceFeeCents: r.service_fee_cents,
      totalCents: r.total_cents,
    }),
    commissionBps: r.commission_bps,
    province: r.province,
    summaryHash: r.summary_hash,
    summaryShownAt: r.summary_shown_at,
    paymentPlan: r.payment_plan,
    paymentExpiresAt: r.payment_expires_at,
    holdId: r.hold_id,
    slotId: r.slot_id,
    settlements: r.settlements,
    eraseAfter: r.erase_after,
    finalQuote: finalQuoteOf(r),
    idempotencyKey: r.idempotency_key,
    correlationId: r.correlation_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));

/** 0039's `bookings_final_quote`: every column set together, or none. */
function finalQuoteOf(r: {
  final_amount_cents?: number | undefined;
  final_summary_hash?: string | undefined;
  final_quote_state?: FinalQuote["state"] | undefined;
  final_revision?: 1 | 2 | undefined;
  final_extra_cents?: number | undefined;
  final_tax_cents?: number | undefined;
  final_total_cents?: number | undefined;
  final_quote_expires_at?: Date | undefined;
  final_notes?: string | undefined;
  final_reminded_at?: Date | undefined;
  final_hold_id?: string | undefined;
  final_declines: number;
}): FinalQuote | undefined {
  if (
    r.final_quote_state === undefined ||
    r.final_amount_cents === undefined ||
    r.final_summary_hash === undefined ||
    r.final_revision === undefined ||
    r.final_extra_cents === undefined ||
    r.final_tax_cents === undefined ||
    r.final_total_cents === undefined ||
    r.final_quote_expires_at === undefined
  ) {
    return undefined;
  }
  return {
    amountCents: r.final_amount_cents,
    summaryHash: r.final_summary_hash,
    state: r.final_quote_state,
    revision: r.final_revision,
    extraCents: r.final_extra_cents,
    taxCents: r.final_tax_cents,
    totalCents: r.final_total_cents,
    expiresAt: r.final_quote_expires_at,
    notes: r.final_notes,
    remindedAt: r.final_reminded_at,
    holdId: r.final_hold_id,
    declines: r.final_declines,
  };
}

const EventRecord = z
  .object({
    ref_type: z.enum(["order", "booking"]),
    ref_id: z.uuid(),
    from_status: z.string().nullable(),
    to_status: z.string(),
    actor_kind: z.enum(["user", "vendor", "staff", "system"]),
    staff_id: Opt(z.uuid()),
    via: Opt(z.string()),
    reason: Opt(z.string()),
    at: Time,
  })
  .transform((r): StatusEventRow => ({
    refType: r.ref_type,
    refId: r.ref_id,
    from: r.from_status,
    to: r.to_status,
    actorKind: r.actor_kind,
    staffId: r.staff_id,
    via: r.via,
    reason: r.reason,
    at: r.at,
  }));

const KeyedRecord = z
  .object({ request_hash: z.string(), response: z.unknown(), created_at: Time })
  .transform((r): KeyedRow => ({
    requestHash: r.request_hash,
    response: r.response,
    createdAt: r.created_at,
  }));

const iso = (date: Date | undefined) => date?.toISOString() ?? null;
const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
const nul = <T>(value: T | undefined): T | null => value ?? null;
/** A Postgres error's SQLSTATE and constraint, if it is one. */
const pgError = (error: unknown) => {
  const e = (error ?? {}) as { code?: unknown; constraint?: unknown };
  return { code: e.code, constraint: e.constraint };
};

/** The values of ORDER_SAVE_SQL ($2 on; $1 is the id). */
function mutable(o: OrderRow): unknown[] {
  return [
    o.ref,
    o.vendorName,
    o.locationId,
    o.fulfilment,
    o.status,
    o.totals.itemsSubtotalCents,
    o.totals.itemsTaxCents,
    o.totals.feesTaxCents,
    o.totals.taxCents,
    o.totals.deliveryFeeCents,
    o.deliveryFeeTaxCents,
    o.totals.serviceFeeCents,
    o.totals.totalCents,
    o.commissionBps,
    o.province,
    o.summaryHash,
    o.summaryShownAt.toISOString(),
    JSON.stringify(o.paymentPlan),
    nul(o.addressId),
    json(o.dropoff),
    json(o.pickupAddress),
    nul(o.quoteId),
    nul(o.quoteFeeCents),
    iso(o.quoteExpiresAt),
    iso(o.etaAt),
    iso(o.paymentExpiresAt),
    nul(o.holdId),
    o.paidByLink,
    iso(o.acceptDeadline),
    iso(o.readyAt),
    nul(o.deliveryId),
    nul(o.deliveryBookedFeeCents),
    nul(o.deliveryProvider),
    nul(o.trackingUrl),
    o.courierPending,
    nul(o.bookingQuoteId),
    json(o.overCap),
    nul(o.pickupCodeHash),
    o.pickupCodeTries,
    JSON.stringify(o.settlements),
    iso(o.eraseAfter),
    o.updatedAt.toISOString(),
    json(o.savedCard),
    o.pointsUsed,
  ];
}

/** ORDER_INSERT_SQL's values, in ORDER_COLUMNS order. */
function insertValues(o: OrderRow): unknown[] {
  return [
    o.id,
    o.ref,
    o.userId,
    o.vendorId,
    o.vendorName,
    o.locationId,
    o.fulfilment,
    o.status,
    o.totals.itemsSubtotalCents,
    o.totals.itemsTaxCents,
    o.totals.feesTaxCents,
    o.totals.taxCents,
    o.totals.deliveryFeeCents,
    o.deliveryFeeTaxCents,
    o.totals.serviceFeeCents,
    o.totals.totalCents,
    o.commissionBps,
    o.province,
    o.summaryHash,
    o.summaryShownAt.toISOString(),
    JSON.stringify(o.paymentPlan),
    nul(o.addressId),
    json(o.dropoff),
    json(o.pickupAddress),
    nul(o.quoteId),
    nul(o.quoteFeeCents),
    iso(o.quoteExpiresAt),
    iso(o.etaAt),
    iso(o.paymentExpiresAt),
    nul(o.holdId),
    o.paidByLink,
    iso(o.acceptDeadline),
    iso(o.readyAt),
    nul(o.deliveryId),
    nul(o.deliveryBookedFeeCents),
    nul(o.deliveryProvider),
    nul(o.trackingUrl),
    o.courierPending,
    nul(o.bookingQuoteId),
    json(o.overCap),
    nul(o.pickupCodeHash),
    o.pickupCodeTries,
    JSON.stringify(o.settlements),
    iso(o.eraseAfter),
    o.idempotencyKey,
    o.correlationId,
    o.createdAt.toISOString(),
    o.updatedAt.toISOString(),
    json(o.savedCard),
    o.pointsUsed,
  ];
}

/** LINES_*'s arrays ($2 to $11), position by position. */
function lineArrays(lines: readonly LineRow[]): unknown[][] {
  return [
    lines.map((_, i) => i),
    lines.map((l) => l.id),
    lines.map((l) => l.productId),
    lines.map((l) => l.name),
    lines.map((l) => l.qty),
    lines.map((l) => l.unitPriceCents),
    lines.map((l) => l.taxCategory),
    lines.map((l) => l.taxCents),
    lines.map((l) => l.status),
    lines.map((l) => l.proposedSubstituteId ?? null),
  ];
}

const outbox = postgresOutbox("orders");
const processed = postgresProcessed("orders");

export function postgresTx(db: Queryable, actor: Actor = { kind: "system" }): Tx {
  const rows = async (text: string, values: readonly unknown[]) =>
    (await db.query(text, values)).rows;
  /**
   * The key table is system only (RLS). Inside a customer's or vendor's own transaction its one
   * statement runs as `system` in a savepoint, so its answer commits with the change: the actor is
   * set back before the savepoint is released, and an error rolls the savepoint back, which puts
   * the real actor back with it (set_config is transactional) and leaves the transaction usable.
   * Nothing else ever runs as system there (owner 2026-12-04, D-127; docs/RLS_POLICIES.md).
   */
  const asSystem = async <T>(work: () => Promise<T>): Promise<T> => {
    if (actor.kind === "system") return work();
    await rows(KEY_SAVEPOINT, []);
    let result: T;
    try {
      await rows(SET_ACTOR_SQL, contextOf({ kind: "system" }));
      result = await work();
      await rows(SET_ACTOR_SQL, contextOf(actor));
    } catch (error) {
      await rows(KEY_ROLLBACK, []);
      throw error;
    }
    await rows(KEY_RELEASE, []);
    return result;
  };
  const orders = async (text: string, values: readonly unknown[]) =>
    (await rows(text, values)).map((r) => OrderRecord.parse(r));
  const one = async (text: string, values: readonly unknown[]) => (await orders(text, values))[0];
  const bookings = async (text: string, values: readonly unknown[]) =>
    (await rows(text, values)).map((r) => BookingRecord.parse(r));
  const sql: SqlTx = {
    query: async (text, params = []) =>
      (await db.query(text, params)).rows as Record<string, unknown>[],
  };
  const saveLines = async (o: OrderRow) => {
    const arrays = lineArrays(o.lines);
    await rows(LINES_UPDATE_SQL, [o.id, ...arrays]);
    await rows(LINES_INSERT_SQL, [o.id, ...arrays]);
    await rows(LINES_REMOVE_SQL, [o.id, o.lines.length]);
  };
  return {
    order: (id, lock = false) => one(lock ? ORDER_LOCK_SQL : ORDER_SQL, [id]),
    orderByRef: (ref) => one(ORDER_BY_REF_SQL, [ref]),
    async insertOrder(o) {
      await rows(INSERT_SAVEPOINT, []);
      try {
        await rows(ORDER_INSERT_SQL, insertValues(o));
        await saveLines(o);
      } catch (error) {
        const { code, constraint } = pgError(error);
        if (code !== "23505") throw error;
        await rows(INSERT_ROLLBACK, []);
        if (constraint === "orders_ref_key") return false;
        if (constraint === "orders_idempotency_key_key" || constraint === "orders_pkey") {
          throw refuse("IDEMPOTENCY_KEY_REUSED");
        }
        throw error;
      }
      await rows(INSERT_RELEASE, []);
      return true;
    },
    async saveOrder(o) {
      // Under RLS a row the actor may not change is skipped, not refused: never lose a change quietly.
      if ((await rows(ORDER_SAVE_SQL, [o.id, ...mutable(o)])).length !== 1) {
        throw new Error("order not saved: not found or not this actor's to change");
      }
      await saveLines(o);
    },
    vendorOrders: (f) =>
      orders(VENDOR_ORDERS_SQL, [
        f.vendorId,
        f.locationIds === undefined ? null : [...f.locationIds],
        f.statuses === undefined ? null : [...f.statuses],
        iso(f.from),
        iso(f.to),
        nul(f.after),
        f.limit,
      ]),
    openOrders: (limit, after) => orders(OPEN_ORDERS_SQL, [nul(after), limit]),
    userOrders: (userId) => orders(USER_ORDERS_SQL, [userId]),
    userBookings: (userId) => bookings(USER_BOOKINGS_SQL, [userId]),
    bookingsToErase: (at, limit) => bookings(BOOKINGS_TO_ERASE_SQL, [at.toISOString(), limit]),
    ordersToErase: (at, limit) => orders(ORDERS_TO_ERASE_SQL, [at.toISOString(), limit]),
    async insertBooking(b) {
      await rows(INSERT_SAVEPOINT, []);
      try {
        await rows(BOOKING_INSERT_SQL, [
          b.id,
          b.ref,
          b.userId,
          b.vendorId,
          b.vendorName,
          b.serviceId,
          b.serviceName,
          null,
          b.slotStart.toISOString(),
          b.slotEnd.toISOString(),
          b.emergency,
          b.addressId,
          json(b.address),
          nul(b.notes),
          b.photoKeys,
          b.status,
          b.calloutFeeCents,
          b.totals.itemsTaxCents,
          b.totals.feesTaxCents,
          b.totals.taxCents,
          b.totals.serviceFeeCents,
          b.totals.totalCents,
          b.commissionBps,
          b.province,
          b.summaryHash,
          b.summaryShownAt.toISOString(),
          JSON.stringify(b.paymentPlan),
          b.idempotencyKey,
          b.correlationId,
          b.createdAt.toISOString(),
          b.updatedAt.toISOString(),
        ]);
      } catch (error) {
        const { code, constraint } = pgError(error);
        if (code !== "23505") throw error;
        await rows(INSERT_ROLLBACK, []);
        if (constraint === "bookings_ref_key") return false;
        if (constraint === "bookings_idempotency_key_key" || constraint === "bookings_pkey") {
          throw refuse("IDEMPOTENCY_KEY_REUSED");
        }
        throw error;
      }
      await rows(INSERT_RELEASE, []);
      return true;
    },
    booking: async (id, lock = false) =>
      (await bookings(lock ? BOOKING_LOCK_SQL : BOOKING_SQL, [id]))[0],
    bookingByRef: async (ref) => (await bookings(BOOKING_BY_REF_SQL, [ref]))[0],
    async saveBooking(b) {
      const saved = await rows(BOOKING_SAVE_SQL, [
        b.id,
        b.status,
        b.summaryShownAt.toISOString(),
        iso(b.paymentExpiresAt),
        nul(b.holdId),
        b.updatedAt.toISOString(),
        nul(b.slotId),
        JSON.stringify(b.settlements),
        iso(b.eraseAfter),
        json(b.address),
        nul(b.notes),
        b.photoKeys,
        nul(b.finalQuote?.amountCents),
        nul(b.finalQuote?.summaryHash),
        nul(b.finalQuote?.state),
        nul(b.finalQuote?.revision),
        nul(b.finalQuote?.extraCents),
        nul(b.finalQuote?.taxCents),
        nul(b.finalQuote?.totalCents),
        iso(b.finalQuote?.expiresAt),
        nul(b.finalQuote?.notes),
        iso(b.finalQuote?.remindedAt),
        nul(b.finalQuote?.holdId),
        b.finalQuote?.declines ?? 0,
      ]);
      if (saved.length !== 1) throw new Error("booking not saved: not found or not this actor's");
    },
    openBookings: (limit, after) => bookings(OPEN_BOOKINGS_SQL, [nul(after), limit]),
    async addStatusEvent(e) {
      await rows(STATUS_EVENT_INSERT_SQL, [
        e.refType,
        e.refId,
        e.from,
        e.to,
        e.actorKind,
        nul(e.staffId),
        nul(e.via),
        nul(e.reason),
        e.at.toISOString(),
      ]);
    },
    statusEvents: async (refType, refId) =>
      (await rows(STATUS_EVENTS_SQL, [refType, refId])).map((r) => EventRecord.parse(r)),
    async lockKey(method, key) {
      await rows(KEY_LOCK_SQL, [`${method}:${key}`]);
    },
    keyed: (method, key) =>
      asSystem(async () => {
        const [row] = await rows(KEYED_SQL, [method, key]);
        return row === undefined ? undefined : KeyedRecord.parse(row);
      }),
    putKeyed: (method, key, row) =>
      asSystem(async () => {
        try {
          await rows(KEYED_INSERT_SQL, [
            method,
            key,
            row.requestHash,
            JSON.stringify(row.response),
            row.createdAt.toISOString(),
          ]);
        } catch (error) {
          if (pgError(error).code === "23505") throw refuse("IDEMPOTENCY_KEY_REUSED");
          throw error;
        }
      }),
    deleteKeyedBefore: async (before, limit) =>
      (await rows(KEYED_DELETE_SQL, [before.toISOString(), limit])).length,
    deleteLinkAnswersBefore: async (before, limit) =>
      (await rows(KEYED_LINK_DELETE_SQL, [before.toISOString(), limit])).length,
    takeLease: (method, key, holderHash, leaseMs) =>
      asSystem(async () => {
        await rows(LEASE_EXPIRED_DELETE_SQL, [method, key]);
        const taken = await rows(LEASE_INSERT_SQL, [method, key, holderHash, leaseMs]);
        return taken.length === 1;
      }),
    releaseLease: (method, key, holderHash) =>
      asSystem(async () => (await rows(LEASE_RELEASE_SQL, [method, key, holderHash])).length === 1),
    writeEvent: (envelope) => outbox.insert(sql, envelope),
    isRecorded: async (eventId) => (await rows(PROCESSED_SQL, [eventId])).length > 0,
    recordEvent: (eventId) => processed.recordOnce(sql, eventId),
  };
}

export function postgresStore(connect: Connect): Store {
  return {
    tx: (actor, work, access = "read") =>
      withActor(connect, actor, (db) => work(postgresTx(db, actor)), access),
  };
}

/** The sdk's database interface (the outbox publisher), as system, one transaction per call. */
export function postgresDb(connect: Connect): SqlDb {
  return {
    transaction: (fn) =>
      withActor(
        connect,
        { kind: "system" },
        (db) =>
          fn({
            query: async (text, params = []) =>
              (await db.query(text, params)).rows as Record<string, unknown>[],
          }),
        "write",
      ),
  };
}
