import {
  ImportConfirmation,
  ImportFlag,
  ImportItemKind,
  ImportItemState,
  ImportSource,
  ImportStatus,
  ServicePricingType,
} from "@heydovo/contracts";
import { postgresOutbox, postgresProcessed } from "@heydovo/sdk";
import type { SqlDb, SqlTx } from "@heydovo/sdk";
import { Client } from "pg";
import { z } from "zod";

import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type {
  Actor,
  Entity,
  ImportItemRow,
  ImportRow,
  JobClaim,
  Listing,
  MistakenRow,
  ProductRow,
  QuoteRow,
  ServiceRow,
  Store,
  Tx,
} from "./store";

/**
 * The one data module of catalogue-quotes-service (docs/SECURITY.md, Platform;
 * docs/RLS_POLICIES.md): every query runs inside `withActor`, one short transaction with the actor
 * set transaction-locally, so a pooled Hyperdrive connection never carries it over. Parameterised
 * single statements only (D-059); rows are checked with zod before they are used. A search's words
 * reach Postgres only as the parameter of `websearch_to_tsquery`, and a vector only as a parameter
 * cast to `extensions.vector`. infra/db/tests/27_catalogue.sql, 50_catalogue_closed_users.sql and
 * 54_catalogue_imports.sql run every statement below verbatim as svc_catalogue_app
 * (test/db.test.ts keeps the texts equal).
 */

export interface Queryable {
  /** `rowCount`: how many rows the statement changed, for one that returns none. */
  query(
    text: string,
    values: readonly unknown[],
  ): Promise<{ rows: readonly unknown[]; rowCount?: number | null }>;
}

export interface Connection extends Queryable {
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

export const SET_ACTOR_SQL = `select set_config('app.actor_kind', $1, true),
  set_config('app.user_id', $2, true), set_config('app.vendor_id', $3, true),
  set_config('app.vendor_role', $4, true), set_config('app.vendor_status', $5, true)`;

export function actorSettings(actor: Actor): string[] {
  if (actor.kind === "user") return ["user", actor.userId ?? "", "", "", ""];
  if (actor.kind === "vendor") {
    return ["vendor", "", actor.vendorId, actor.role, actor.status];
  }
  return ["system", "", "", "", ""];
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
      await connection.query(SET_ACTOR_SQL, actorSettings(actor));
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

/**
 * The client's `error` listener. pg-cloudflare reports the socket closing after `end()` as an
 * `error` event (with no listener, an unhandled rejection in the Worker; found by
 * test/integration): quiet once ended. Before that, a connection-level error is logged at warn with
 * its SQLSTATE and type only, never its message (it can carry a host, a role or a statement). A
 * failure during a query still rejects that query.
 */
export function clientErrorListener(log: Logger, ended: () => boolean) {
  return (error: unknown): void => {
    if (ended()) return;
    const code = (error as { code?: unknown } | null)?.code;
    log.warn("db_client_error", {
      // A SQLSTATE has a digit; a socket code (EPIPE) is not one.
      sqlState: typeof code === "string" && /^(?=.*\d)[0-9A-Z]{5}$/.test(code) ? code : undefined,
      // A name is a class name; anything longer or odder is not logged.
      errorType: error instanceof Error && /^\w{1,40}$/.test(error.name) ? error.name : "unknown",
    });
  };
}

/** A Hyperdrive connection (one per call; Hyperdrive pools them), bounded in time. */
export function hyperdriveConnect(hyperdrive: Hyperdrive, log: Logger): Connect {
  return async () => {
    const client = new Client({
      connectionString: hyperdrive.connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    });
    let ended = false;
    client.on(
      "error",
      clientErrorListener(log, () => ended),
    );
    await client.connect();
    return {
      query: async (text, values) => client.query(text, [...values]),
      end: () => {
        ended = true;
        return client.end();
      },
    };
  };
}

// --- Statements ----------------------------------------------------------------------------------

export const SYNONYMS_SQL =
  "select term, equivalents from catalogue.synonyms where term = any($1::text[])";
export const WEIGHTS_SQL = `select version, weights, emergency_weights from catalogue.ranking_weights
  where category = $1 order by version desc limit 1`;

const APPROVED = `exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = l.vendor_id and v.status = 'approved')`;
const TSQUERY = `(select websearch_to_tsquery('english', $T) || websearch_to_tsquery('french', $T)
    || websearch_to_tsquery('simple', $T) as q) w`;

export const PRODUCTS_TEXT_SQL = `select l.id from catalogue.products l, ${TSQUERY.replaceAll("$T", "$2")}
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and ${APPROVED}
    and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $3`;
export const PRODUCTS_VECTOR_SQL = `select l.id from catalogue.products l
  join catalogue.embeddings e on e.entity = 'product' and e.entity_id = l.id
  where l.location_id = any($1::uuid[]) and l.active and l.in_stock and ${APPROVED}
    and e.model = $2
    and extensions.vector_dims(e.embedding) = extensions.vector_dims($3::extensions.vector)
  order by e.embedding operator(extensions.<=>) $3::extensions.vector, l.id limit $4`;
export const SERVICES_TEXT_SQL = `select l.id from catalogue.services_offered l, ${TSQUERY.replaceAll("$T", "$3")}
  where l.vendor_id = any($1::uuid[]) and ($2::text is null or l.category = $2) and l.active
    and ${APPROVED} and l.search_tsv @@ w.q
  order by ts_rank_cd(l.search_tsv, w.q) desc, l.id limit $4`;
export const SERVICES_VECTOR_SQL = `select l.id from catalogue.services_offered l
  join catalogue.embeddings e on e.entity = 'service' and e.entity_id = l.id
  where l.vendor_id = any($1::uuid[]) and ($2::text is null or l.category = $2) and l.active
    and ${APPROVED} and e.model = $3
    and extensions.vector_dims(e.embedding) = extensions.vector_dims($4::extensions.vector)
  order by e.embedding operator(extensions.<=>) $4::extensions.vector, l.id limit $5`;

const PRODUCT_COLUMNS = `id, vendor_id, location_id, name, description, category, brand, size_label,
  unit, price_cents, sale_price_cents, sale_starts_at, sale_ends_at, tax_category, in_stock,
  stock_qty, image_keys, active, created_at, updated_at`;
export const PRODUCTS_SQL = `select ${PRODUCT_COLUMNS} from catalogue.products where id = any($1::uuid[])`;
export const PRODUCT_SQL = `select ${PRODUCT_COLUMNS} from catalogue.products where id = $1`;
export const PRODUCT_LOCK_SQL = `select ${PRODUCT_COLUMNS} from catalogue.products where id = $1 for update`;
export const PRODUCT_INSERT_SQL = `insert into catalogue.products (${PRODUCT_COLUMNS})
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text[], $18,
    $19, $20)`;
export const PRODUCT_SAVE_SQL = `update catalogue.products set location_id = $2, name = $3,
  description = $4, category = $5, brand = $6, size_label = $7, unit = $8, price_cents = $9,
  sale_price_cents = $10, sale_starts_at = $11, sale_ends_at = $12, tax_category = $13,
  in_stock = $14, stock_qty = $15, image_keys = $16::text[], active = $17, updated_at = $18
  where id = $1`;
export const PRODUCTS_LIST_SQL = `select ${PRODUCT_COLUMNS} from catalogue.products
  where vendor_id = $1
    and ($2::text[] is null or (active and in_stock and 'active' = any($2::text[]))
      or (not active and 'inactive' = any($2::text[]))
      or (active and not in_stock and 'out_of_stock' = any($2::text[])))
    and ($3::uuid is null or location_id = $3)
    and ($4::timestamptz is null or updated_at >= $4) and ($5::timestamptz is null or updated_at < $5)
    and ($6::timestamptz is null or (updated_at, id) < ($6, $7::uuid))
    and ($9::uuid[] is null or location_id = any($9::uuid[]))
  order by updated_at desc, id desc limit $8`;

const SERVICE_COLUMNS = `id, vendor_id, category, name, description, pricing_type, price_cents,
  hourly_rate_cents, min_hours, callout_fee_cents, emergency_callout_fee_cents,
  after_hours_multiplier_bps, active, created_at, updated_at`;
export const SERVICES_SQL = `select ${SERVICE_COLUMNS} from catalogue.services_offered where id = any($1::uuid[])`;
export const SERVICE_SQL = `select ${SERVICE_COLUMNS} from catalogue.services_offered where id = $1`;
export const SERVICE_LOCK_SQL = `select ${SERVICE_COLUMNS} from catalogue.services_offered where id = $1 for update`;
export const SERVICE_INSERT_SQL = `insert into catalogue.services_offered (${SERVICE_COLUMNS})
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`;
export const SERVICE_SAVE_SQL = `update catalogue.services_offered set category = $2, name = $3,
  description = $4, pricing_type = $5, price_cents = $6, hourly_rate_cents = $7, min_hours = $8,
  callout_fee_cents = $9, emergency_callout_fee_cents = $10, after_hours_multiplier_bps = $11,
  active = $12, updated_at = $13 where id = $1`;
export const SERVICES_LIST_SQL = `select ${SERVICE_COLUMNS} from catalogue.services_offered
  where vendor_id = $1
    and ($2::text[] is null or (active and 'active' = any($2::text[]))
      or (not active and 'inactive' = any($2::text[])))
    and ($3::timestamptz is null or updated_at >= $3) and ($4::timestamptz is null or updated_at < $4)
    and ($5::timestamptz is null or (updated_at, id) < ($5, $6::uuid))
  order by updated_at desc, id desc limit $7`;

// --- The menu import (0054) ---
export const LISTINGS_SQL = `select id, name, size_label, brand, price_cents, active
  from catalogue.products where vendor_id = $1 and location_id = $2 order by id`;
/** In one order whoever asks, so two calls that change the same products never wait for each other. */
export const PRODUCTS_LOCK_SQL = `select ${PRODUCT_COLUMNS} from catalogue.products
  where id = any($1::uuid[]) order by id for update`;
const MISTAKEN_COLUMNS = "id, vendor_id, listing_id, word, item_name, text_key, staff_id, said_at";
export const MISTAKEN_SQL = `select ${MISTAKEN_COLUMNS} from catalogue.mistaken_words
  where listing_id = any($1::uuid[]) order by said_at, id`;
export const MISTAKEN_INSERT_SQL = `insert into catalogue.mistaken_words (${MISTAKEN_COLUMNS})
  values ($1, $2, $3, $4, $5, $6, $7, $8)`;

const IMPORT_COLUMNS = `id, vendor_id, location_id, source, status, file_hash, default_kind,
  default_category, default_tax_category, created_at, expires_at`;
export const IMPORT_SQL = `select ${IMPORT_COLUMNS} from catalogue.imports where id = $1`;
export const IMPORT_LOCK_SQL = `select ${IMPORT_COLUMNS} from catalogue.imports where id = $1 for update`;
export const IMPORTS_LIST_SQL = `select ${IMPORT_COLUMNS} from catalogue.imports
  where vendor_id = $1 and expires_at > $2 and status in ('open', 'reading', 'ready', 'failed')
    and ($3::uuid[] is null or location_id = any($3::uuid[]))
    and ($4::timestamptz is null or (created_at, id) < ($4, $5::uuid))
  order by created_at desc, id desc limit $6`;
export const IMPORT_INSERT_SQL = `insert into catalogue.imports (${IMPORT_COLUMNS})
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;
export const IMPORT_STATUS_SQL = "update catalogue.imports set status = $2 where id = $1";
export const IMPORTS_EXPIRED_SQL = `select id, expires_at from catalogue.imports
  where expires_at <= $1 and ($2::timestamptz is null or (expires_at, id) > ($2, $3::uuid))
  order by expires_at, id limit $4`;
export const IMPORT_DELETE_SQL = "delete from catalogue.imports where id = $1";

const ITEM_COLUMNS = `id, import_id, vendor_id, position, page_number, section, kind, fields,
  printed_price, state, flags, restricted_words, confirmed, is_new, matched_product_id, published_id`;
export const ITEMS_SQL = `select ${ITEM_COLUMNS} from catalogue.import_items
  where import_id = $1 order by position`;
export const ITEMS_PAGE_SQL = `select ${ITEM_COLUMNS} from catalogue.import_items
  where import_id = $1 and ($2::text is null or state = $2) and position > $3
  order by position limit $4`;
export const ITEMS_COUNT_SQL = `select import_id, state, count(*)::int as items
  from catalogue.import_items where import_id = any($1::uuid[]) group by import_id, state`;
/** Many items in one statement, as one JSON parameter: a file of 500 is a few calls, not 500. */
export const ITEMS_INSERT_SQL = `insert into catalogue.import_items (${ITEM_COLUMNS})
  select ${ITEM_COLUMNS} from jsonb_to_recordset($1::jsonb) as r (id uuid, import_id uuid,
    vendor_id uuid, position smallint, page_number smallint, section text, kind text, fields jsonb,
    printed_price text, state text, flags text[], restricted_words text[], confirmed text[],
    is_new boolean, matched_product_id uuid, published_id uuid)`;
export const ITEMS_SAVE_SQL = `update catalogue.import_items i set kind = r.kind, fields = r.fields,
    state = r.state, flags = r.flags, restricted_words = r.restricted_words,
    confirmed = r.confirmed, is_new = r.is_new, matched_product_id = r.matched_product_id,
    published_id = r.published_id
  from jsonb_to_recordset($1::jsonb) as r (id uuid, kind text, fields jsonb, state text,
    flags text[], restricted_words text[], confirmed text[], is_new boolean,
    matched_product_id uuid, published_id uuid)
  where i.id = r.id returning i.id`;
export const ITEMS_DELETE_SQL = "delete from catalogue.import_items where import_id = $1";

export const VENDOR_STATUS_SQL =
  "select status from catalogue.vendor_signals_cache where vendor_id = $1";
export const VENDOR_STATUS_SET_SQL = `insert into catalogue.vendor_signals_cache
  (vendor_id, kind, status, status_at) values ($1, $2, $3, $4)
  on conflict (vendor_id) do update set kind = excluded.kind, status = excluded.status,
    status_at = excluded.status_at, updated_at = now()
  where catalogue.vendor_signals_cache.status_at < excluded.status_at
    or (catalogue.vendor_signals_cache.status_at = excluded.status_at
      and excluded.status <> 'approved')`;

const QUOTE_COLUMNS = `id, user_id, vendor_id, service_id, description, photo_keys, status,
  amount_cents, valid_until, vendor_note, created_at, quoted_at, decided_at, erased_at`;
export const QUOTE_SQL = `select ${QUOTE_COLUMNS} from catalogue.quote_requests where id = $1`;
export const QUOTE_LOCK_SQL = `select ${QUOTE_COLUMNS} from catalogue.quote_requests where id = $1 for update`;
export const QUOTE_INSERT_SQL = `insert into catalogue.quote_requests (id, user_id, vendor_id,
  service_id, description, photo_keys, status, created_at)
  values ($1, $2, $3, $4, $5, $6::text[], $7, $8)`;
export const QUOTE_SAVE_SQL = `update catalogue.quote_requests set status = $2, amount_cents = $3,
  valid_until = $4, vendor_note = $5, quoted_at = $6, decided_at = $7 where id = $1`;
export const QUOTES_EXPIRED_SQL = `select ${QUOTE_COLUMNS} from catalogue.quote_requests
  where status = 'quoted' and valid_until < $1 order by valid_until limit $2 for update skip locked`;
/**
 * §22: the customer's words, their photos and the vendor's note go; the amount and the dates stay,
 * and so does the status of a quote already decided. One still open ends here, with no event:
 * nobody can act on it any more, and `quote.expired` would name a closed account.
 */
const QUOTES_ERASE = `update catalogue.quote_requests
  set description = null, photo_keys = '{}', vendor_note = null, erased_at = $2,
    status = case when status in ('requested', 'quoted') then 'expired' else status end,
    decided_at = case when status in ('requested', 'quoted') then $2 else decided_at end`;
export const QUOTES_ERASE_USER_SQL = `${QUOTES_ERASE}
  where user_id = $1 and erased_at is null returning id`;
export const QUOTES_ERASE_OLD_SQL = `${QUOTES_ERASE}
  where created_at < $1 and erased_at is null returning id`;
export const USER_CLOSE_SQL = `insert into catalogue.closed_users (user_id, closed_at) values ($1, $2)
  on conflict (user_id) do nothing returning user_id`;
export const USER_CLOSED_SQL =
  "select exists (select 1 from catalogue.closed_users where user_id = $1) as closed";

export const JOB_INSERT_SQL = `insert into catalogue.embedding_jobs (id, entity, entity_id,
  vendor_id, requested_at, next_at) values ($1, $2, $3, $4, $5, $5)`;
/** One job a listing: an older one is dropped once a newer change of the listing is queued. */
export const JOBS_SUPERSEDED_SQL = `delete from catalogue.embedding_jobs j
  using catalogue.embedding_jobs n
  where n.entity = j.entity and n.entity_id = j.entity_id
    and (n.requested_at, n.id) > (j.requested_at, j.id)
  returning j.id`;
/**
 * Takes the listings waiting longest and counts the try before the paid call, so a call is counted
 * even if the run dies. The next try comes 10, 40, 160 and 640 minutes later; from $2 tries on, a
 * job is not taken again. `next_at <= $1` on the row itself: a second run that waited for the
 * first one's lock finds the job no longer due, and pays for nothing.
 */
export const JOBS_CLAIM_SQL = `update catalogue.embedding_jobs j
  set attempts = j.attempts + 1,
    next_at = $1::timestamptz + interval '10 minutes' * power(4, j.attempts)
  from (select entity, entity_id from catalogue.embedding_jobs
    where next_at <= $1 and attempts < $2 group by entity, entity_id
    order by min(next_at), entity, entity_id limit $3) d
  where j.entity = d.entity and j.entity_id = d.entity_id and j.next_at <= $1 and j.attempts < $2
  returning j.entity, j.entity_id, j.requested_at, j.attempts`;
export const EMBED_PRODUCT_TEXT_SQL = `select concat_ws('. ', name, brand, size_label, category,
  description) as text from catalogue.products where id = $1 and active`;
export const EMBED_SERVICE_TEXT_SQL = `select concat_ws('. ', name, category, description) as text
  from catalogue.services_offered where id = $1 and active`;
export const EMBEDDING_PUT_SQL = `insert into catalogue.embeddings (entity, entity_id, model,
  embedding) values ($1, $2, $3, $4::extensions.vector)
  on conflict (entity, entity_id) do update set model = excluded.model,
    embedding = excluded.embedding, embedded_at = now()`;
export const JOBS_FINISH_SQL = `delete from catalogue.embedding_jobs
  where entity = $1 and entity_id = $2 and requested_at <= $3`;

export const KEY_LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended($1, 0))";
export const KEYED_SQL = `select request_hash, response from catalogue.idempotency
  where method = $1 and idempotency_key = $2`;
export const KEYED_AMONG_SQL = `select idempotency_key from catalogue.idempotency
  where method = $1 and idempotency_key = any($2::text[])`;
export const KEYED_INSERT_SQL = `insert into catalogue.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method`;
export const KEYED_COUNT_SQL = `select count(*)::int as made from catalogue.idempotency
  where method = $1 and vendor_id = $2 and created_at > $3`;
export const KEYED_PRUNE_SQL =
  "delete from catalogue.idempotency where created_at < $1 returning method";
export const KEYED_ERASE_USER_SQL =
  "delete from catalogue.idempotency where user_id = $1 returning method";
export const EVENTS_PRUNE_SQL =
  "delete from catalogue.processed_events where processed_at < $1 returning event_id";

// --- Rows ----------------------------------------------------------------------------------------

const Time = z
  .union([z.date(), z.string()])
  .transform((value) => new Date(value))
  .refine((date) => !Number.isNaN(date.getTime()));
const Opt = <T extends z.ZodType>(schema: T) =>
  schema.nullable().transform((value) => value ?? undefined);
const Int = z.coerce.number().int();

const ProductRecord = z
  .object({
    id: z.string(),
    vendor_id: z.string(),
    location_id: z.string(),
    name: z.string(),
    description: Opt(z.string()),
    category: z.string(),
    brand: Opt(z.string()),
    size_label: Opt(z.string()),
    unit: Opt(z.string()),
    price_cents: Int,
    sale_price_cents: Opt(Int),
    sale_starts_at: Opt(Time),
    sale_ends_at: Opt(Time),
    tax_category: z.string(),
    in_stock: z.boolean(),
    stock_qty: Opt(Int),
    image_keys: z.array(z.string()),
    active: z.boolean(),
    created_at: Time,
    updated_at: Time,
  })
  .transform((r): ProductRow => ({
    id: r.id,
    vendorId: r.vendor_id,
    locationId: r.location_id,
    name: r.name,
    description: r.description,
    category: r.category,
    brand: r.brand,
    sizeLabel: r.size_label,
    unit: r.unit,
    priceCents: r.price_cents,
    salePriceCents: r.sale_price_cents,
    saleStartsAt: r.sale_starts_at,
    saleEndsAt: r.sale_ends_at,
    taxCategory: r.tax_category,
    inStock: r.in_stock,
    stockQty: r.stock_qty,
    imageKeys: r.image_keys,
    active: r.active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));

const ServiceRecord = z
  .object({
    id: z.string(),
    vendor_id: z.string(),
    category: z.string(),
    name: z.string(),
    description: Opt(z.string()),
    pricing_type: z.enum(["fixed", "hourly", "quote"]),
    price_cents: Opt(Int),
    hourly_rate_cents: Opt(Int),
    min_hours: Opt(z.coerce.number()),
    callout_fee_cents: Int,
    emergency_callout_fee_cents: Opt(Int),
    after_hours_multiplier_bps: Opt(Int),
    active: z.boolean(),
    created_at: Time,
    updated_at: Time,
  })
  .transform((r): ServiceRow => ({
    id: r.id,
    vendorId: r.vendor_id,
    category: r.category,
    name: r.name,
    description: r.description,
    pricingType: r.pricing_type,
    priceCents: r.price_cents,
    hourlyRateCents: r.hourly_rate_cents,
    minHours: r.min_hours,
    calloutFeeCents: r.callout_fee_cents,
    emergencyCalloutFeeCents: r.emergency_callout_fee_cents,
    afterHoursMultiplierBps: r.after_hours_multiplier_bps,
    active: r.active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));

const QuoteRecord = z
  .object({
    id: z.string(),
    user_id: z.string(),
    vendor_id: z.string(),
    service_id: Opt(z.string()),
    description: Opt(z.string()),
    photo_keys: z.array(z.string()),
    status: z.enum(["requested", "quoted", "accepted", "declined", "expired"]),
    amount_cents: Opt(Int),
    valid_until: Opt(Time),
    vendor_note: Opt(z.string()),
    created_at: Time,
    quoted_at: Opt(Time),
    decided_at: Opt(Time),
    erased_at: Opt(Time),
  })
  .transform((r): QuoteRow => ({
    id: r.id,
    userId: r.user_id,
    vendorId: r.vendor_id,
    serviceId: r.service_id,
    description: r.description,
    photoKeys: r.photo_keys,
    status: r.status,
    amountCents: r.amount_cents,
    validUntil: r.valid_until,
    vendorNote: r.vendor_note,
    createdAt: r.created_at,
    quotedAt: r.quoted_at,
    decidedAt: r.decided_at,
    erasedAt: r.erased_at,
  }));

const ListingRecord = z
  .object({
    id: z.string(),
    name: z.string(),
    size_label: Opt(z.string()),
    brand: Opt(z.string()),
    price_cents: Int,
    active: z.boolean(),
  })
  .transform((r): Listing => ({
    id: r.id,
    name: r.name,
    sizeLabel: r.size_label,
    brand: r.brand,
    priceCents: r.price_cents,
    active: r.active,
  }));

const MistakenRecord = z
  .object({
    id: z.string(),
    vendor_id: z.string(),
    listing_id: z.string(),
    word: z.string(),
    item_name: z.string(),
    text_key: z.string(),
    staff_id: z.string(),
    said_at: Time,
  })
  .transform((r): MistakenRow => ({
    id: r.id,
    vendorId: r.vendor_id,
    listingId: r.listing_id,
    word: r.word,
    itemName: r.item_name,
    textKey: r.text_key,
    staffId: r.staff_id,
    saidAt: r.said_at,
  }));

const ImportRecord = z
  .object({
    id: z.string(),
    vendor_id: z.string(),
    location_id: z.string(),
    source: ImportSource,
    status: ImportStatus,
    file_hash: Opt(z.string()),
    default_kind: ImportItemKind,
    default_category: Opt(z.string()),
    default_tax_category: Opt(z.string()),
    created_at: Time,
    expires_at: Time,
  })
  .transform((r): ImportRow => ({
    id: r.id,
    vendorId: r.vendor_id,
    locationId: r.location_id,
    source: r.source,
    status: r.status,
    fileHash: r.file_hash,
    defaultKind: r.default_kind,
    defaultCategory: r.default_category,
    defaultTaxCategory: r.default_tax_category,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  }));

/** A draft's fields, a field not said left out. */
const DraftRecord = z.strictObject({
  name: z.string().optional(),
  description: z.string().optional(),
  category: z.string().optional(),
  priceCents: z.int().optional(),
  brand: z.string().optional(),
  sizeLabel: z.string().optional(),
  unit: z.string().optional(),
  taxCategory: z.string().optional(),
  inStock: z.boolean().optional(),
  stockQty: z.int().optional(),
  pricingType: ServicePricingType.optional(),
  hourlyRateCents: z.int().optional(),
  calloutFeeCents: z.int().optional(),
});

const ItemRecord = z
  .object({
    id: z.string(),
    import_id: z.string(),
    vendor_id: z.string(),
    position: Int,
    page_number: Opt(Int),
    section: Opt(z.string()),
    kind: ImportItemKind,
    fields: DraftRecord,
    printed_price: Opt(z.string()),
    state: ImportItemState,
    flags: z.array(ImportFlag),
    restricted_words: z.array(z.string()),
    confirmed: z.array(ImportConfirmation),
    is_new: z.boolean(),
    matched_product_id: Opt(z.string()),
    published_id: Opt(z.string()),
  })
  .transform((r): ImportItemRow => ({
    id: r.id,
    importId: r.import_id,
    vendorId: r.vendor_id,
    position: r.position,
    pageNumber: r.page_number,
    section: r.section,
    kind: r.kind,
    fields: r.fields,
    printedPrice: r.printed_price,
    state: r.state,
    flags: r.flags,
    restrictedWords: r.restricted_words,
    confirmed: r.confirmed,
    isNew: r.is_new,
    matchedProductId: r.matched_product_id,
    publishedId: r.published_id,
  }));

const IdRecord = z.object({ id: z.string() });
const iso = (date: Date | undefined): string | null => date?.toISOString() ?? null;
const orNull = <T>(value: T | undefined): T | null => value ?? null;

/** What can change of an item, and all of it, by the names of its columns. */
const savedItem = (i: ImportItemRow) => ({
  id: i.id,
  kind: i.kind,
  fields: i.fields,
  state: i.state,
  flags: i.flags,
  restricted_words: i.restrictedWords,
  confirmed: i.confirmed,
  is_new: i.isNew,
  matched_product_id: i.matchedProductId,
  published_id: i.publishedId,
});
const newItem = (i: ImportItemRow) => ({
  ...savedItem(i),
  import_id: i.importId,
  vendor_id: i.vendorId,
  position: i.position,
  page_number: i.pageNumber,
  section: i.section,
  printed_price: i.printedPrice,
});

const outbox = postgresOutbox("catalogue");
const processed = postgresProcessed("catalogue");

/** The transaction's statements over one connection. */
export function postgresTx(db: Queryable): Tx {
  const rows = async (text: string, values: readonly unknown[]) =>
    (await db.query(text, values)).rows;
  const one = async <T>(schema: z.ZodType<T>, text: string, values: readonly unknown[]) => {
    const [row] = await rows(text, values);
    return row === undefined ? undefined : schema.parse(row);
  };
  const ids = async (text: string, values: readonly unknown[]) =>
    (await rows(text, values)).map((r) => IdRecord.parse(r).id);
  const sql: SqlTx = {
    query: async (text, params = []) =>
      (await db.query(text, params)).rows as Record<string, unknown>[],
  };

  return {
    async synonyms(keys) {
      const out = new Map<string, string[]>();
      for (const r of await rows(SYNONYMS_SQL, [keys])) {
        const { term, equivalents } = z
          .object({ term: z.string(), equivalents: z.array(z.string()) })
          .parse(r);
        out.set(term, [...(out.get(term) ?? []), ...equivalents]);
      }
      return out;
    },
    weights: (category) =>
      one(
        z
          .object({ version: Int, weights: z.unknown(), emergency_weights: z.unknown() })
          .transform((r) => ({
            version: r.version,
            weights: r.weights,
            emergencyWeights: r.emergency_weights ?? undefined,
          })),
        WEIGHTS_SQL,
        [category],
      ),

    searchProductsText: (locationIds, text, limit) =>
      ids(PRODUCTS_TEXT_SQL, [locationIds, text, limit]),
    searchProductsVector: (locationIds, model, vector, limit) =>
      ids(PRODUCTS_VECTOR_SQL, [locationIds, model, JSON.stringify(vector), limit]),
    searchServicesText: (vendorIds, category, text, limit) =>
      ids(SERVICES_TEXT_SQL, [vendorIds, orNull(category), text, limit]),
    searchServicesVector: (vendorIds, category, model, vector, limit) =>
      ids(SERVICES_VECTOR_SQL, [vendorIds, orNull(category), model, JSON.stringify(vector), limit]),

    products: async (list, lock = false) =>
      (await rows(lock ? PRODUCTS_LOCK_SQL : PRODUCTS_SQL, [list])).map((r) =>
        ProductRecord.parse(r),
      ),
    product: (id, lock = false) => one(ProductRecord, lock ? PRODUCT_LOCK_SQL : PRODUCT_SQL, [id]),
    async insertProduct(p) {
      await rows(PRODUCT_INSERT_SQL, [
        p.id,
        p.vendorId,
        p.locationId,
        p.name,
        orNull(p.description),
        p.category,
        orNull(p.brand),
        orNull(p.sizeLabel),
        orNull(p.unit),
        p.priceCents,
        orNull(p.salePriceCents),
        iso(p.saleStartsAt),
        iso(p.saleEndsAt),
        p.taxCategory,
        p.inStock,
        orNull(p.stockQty),
        p.imageKeys,
        p.active,
        iso(p.createdAt),
        iso(p.updatedAt),
      ]);
    },
    async saveProduct(p) {
      await rows(PRODUCT_SAVE_SQL, [
        p.id,
        p.locationId,
        p.name,
        orNull(p.description),
        p.category,
        orNull(p.brand),
        orNull(p.sizeLabel),
        orNull(p.unit),
        p.priceCents,
        orNull(p.salePriceCents),
        iso(p.saleStartsAt),
        iso(p.saleEndsAt),
        p.taxCategory,
        p.inStock,
        orNull(p.stockQty),
        p.imageKeys,
        p.active,
        iso(p.updatedAt),
      ]);
    },
    services: async (list) => (await rows(SERVICES_SQL, [list])).map((r) => ServiceRecord.parse(r)),
    service: (id, lock = false) => one(ServiceRecord, lock ? SERVICE_LOCK_SQL : SERVICE_SQL, [id]),
    async insertService(s) {
      await rows(SERVICE_INSERT_SQL, [
        s.id,
        s.vendorId,
        s.category,
        s.name,
        orNull(s.description),
        s.pricingType,
        orNull(s.priceCents),
        orNull(s.hourlyRateCents),
        orNull(s.minHours),
        s.calloutFeeCents,
        orNull(s.emergencyCalloutFeeCents),
        orNull(s.afterHoursMultiplierBps),
        s.active,
        iso(s.createdAt),
        iso(s.updatedAt),
      ]);
    },
    async saveService(s) {
      await rows(SERVICE_SAVE_SQL, [
        s.id,
        s.category,
        s.name,
        orNull(s.description),
        s.pricingType,
        orNull(s.priceCents),
        orNull(s.hourlyRateCents),
        orNull(s.minHours),
        s.calloutFeeCents,
        orNull(s.emergencyCalloutFeeCents),
        orNull(s.afterHoursMultiplierBps),
        s.active,
        iso(s.updatedAt),
      ]);
    },
    listProducts: async (vendorId, filter, after, limit) =>
      (
        await rows(PRODUCTS_LIST_SQL, [
          vendorId,
          orNull(filter.status),
          orNull(filter.locationId),
          iso(filter.from),
          iso(filter.to),
          iso(after?.updatedAt),
          orNull(after?.id),
          limit,
          orNull(filter.locationIds),
        ])
      ).map((r) => ProductRecord.parse(r)),
    listServices: async (vendorId, filter, after, limit) =>
      (
        await rows(SERVICES_LIST_SQL, [
          vendorId,
          orNull(filter.status),
          iso(filter.from),
          iso(filter.to),
          iso(after?.updatedAt),
          orNull(after?.id),
          limit,
        ])
      ).map((r) => ServiceRecord.parse(r)),

    listings: async (vendorId, locationId) =>
      (await rows(LISTINGS_SQL, [vendorId, locationId])).map((r) => ListingRecord.parse(r)),
    mistaken: async (listingIds) =>
      (await rows(MISTAKEN_SQL, [listingIds])).map((r) => MistakenRecord.parse(r)),
    async insertMistaken(m) {
      await rows(MISTAKEN_INSERT_SQL, [
        m.id,
        m.vendorId,
        m.listingId,
        m.word,
        m.itemName,
        m.textKey,
        m.staffId,
        iso(m.saidAt),
      ]);
    },
    menuImport: (id, lock = false) => one(ImportRecord, lock ? IMPORT_LOCK_SQL : IMPORT_SQL, [id]),
    listImports: async (vendorId, now, limit, filter = {}) =>
      (
        await rows(IMPORTS_LIST_SQL, [
          vendorId,
          iso(now),
          orNull(filter.locationIds),
          iso(filter.after?.createdAt),
          orNull(filter.after?.id),
          limit,
        ])
      ).map((r) => ImportRecord.parse(r)),
    async insertImport(i) {
      await rows(IMPORT_INSERT_SQL, [
        i.id,
        i.vendorId,
        i.locationId,
        i.source,
        i.status,
        orNull(i.fileHash),
        i.defaultKind,
        orNull(i.defaultCategory),
        orNull(i.defaultTaxCategory),
        iso(i.createdAt),
        iso(i.expiresAt),
      ]);
    },
    async setImportStatus(id, status) {
      await rows(IMPORT_STATUS_SQL, [id, status]);
    },
    expiredImports: async (now, after, limit) =>
      (
        await rows(IMPORTS_EXPIRED_SQL, [iso(now), iso(after?.expiresAt), orNull(after?.id), limit])
      ).map((r) => {
        const row = z.object({ id: z.string(), expires_at: Time }).parse(r);
        return { id: row.id, expiresAt: row.expires_at };
      }),
    async deleteImport(id) {
      await rows(IMPORT_DELETE_SQL, [id]);
    },
    importItems: async (importId) =>
      (await rows(ITEMS_SQL, [importId])).map((r) => ItemRecord.parse(r)),
    pageImportItems: async (importId, state, after, limit) =>
      (await rows(ITEMS_PAGE_SQL, [importId, orNull(state), after, limit])).map((r) =>
        ItemRecord.parse(r),
      ),
    countImportItems: async (importIds) =>
      (await rows(ITEMS_COUNT_SQL, [importIds])).map((r) => {
        const row = z
          .object({ import_id: z.string(), state: ImportItemState, items: Int })
          .parse(r);
        return { importId: row.import_id, state: row.state, items: row.items };
      }),
    async insertImportItems(items) {
      await rows(ITEMS_INSERT_SQL, [JSON.stringify(items.map(newItem))]);
    },
    async saveImportItems(items) {
      const saved = await rows(ITEMS_SAVE_SQL, [JSON.stringify(items.map(savedItem))]);
      // What an item became is what keeps it from being listed twice: all of it is kept, or the
      // whole call is undone.
      if (saved.length !== items.length) throw new Error("import items not saved");
    },
    async deleteImportItems(importId) {
      await rows(ITEMS_DELETE_SQL, [importId]);
    },

    vendorStatus: async (vendorId) =>
      (
        await one(
          z.object({
            status: z.enum(["applied", "under_review", "approved", "paused", "rejected", "closed"]),
          }),
          VENDOR_STATUS_SQL,
          [vendorId],
        )
      )?.status,
    async setVendorStatus(vendorId, kind, status, at) {
      await rows(VENDOR_STATUS_SET_SQL, [vendorId, kind, status, iso(at)]);
    },

    quote: (id, lock = false) => one(QuoteRecord, lock ? QUOTE_LOCK_SQL : QUOTE_SQL, [id]),
    async insertQuote(q) {
      await rows(QUOTE_INSERT_SQL, [
        q.id,
        q.userId,
        q.vendorId,
        orNull(q.serviceId),
        orNull(q.description),
        q.photoKeys,
        q.status,
        iso(q.createdAt),
      ]);
    },
    async saveQuote(q) {
      await rows(QUOTE_SAVE_SQL, [
        q.id,
        q.status,
        orNull(q.amountCents),
        iso(q.validUntil),
        orNull(q.vendorNote),
        iso(q.quotedAt),
        iso(q.decidedAt),
      ]);
    },
    // Only their ids are read here: a row that cannot be read must not hold up the others.
    expiredQuotes: (now, limit) => ids(QUOTES_EXPIRED_SQL, [iso(now), limit]),
    async closeUser(userId, closedAt) {
      await rows(USER_CLOSE_SQL, [userId, iso(closedAt)]);
    },
    userClosed: async (userId) =>
      // Fail closed: no answer is not "open".
      (await one(z.object({ closed: z.boolean() }), USER_CLOSED_SQL, [userId]))?.closed !== false,
    eraseUserQuotes: async (userId, at) =>
      (await rows(QUOTES_ERASE_USER_SQL, [userId, iso(at)])).length,
    eraseOldQuotes: async (before, at) =>
      (await rows(QUOTES_ERASE_OLD_SQL, [iso(before), iso(at)])).length,

    async enqueueEmbedding(job) {
      await rows(JOB_INSERT_SQL, [
        job.id,
        job.entity,
        job.entityId,
        job.vendorId,
        iso(job.requestedAt),
      ]);
    },
    dropSupersededJobs: async () => (await rows(JOBS_SUPERSEDED_SQL, [])).length,
    async claimEmbeddingJobs(now, tries, limit) {
      const latest = new Map<string, JobClaim>();
      for (const r of await rows(JOBS_CLAIM_SQL, [iso(now), tries, limit])) {
        const row = z
          .object({
            entity: z.enum(["product", "service"]),
            entity_id: z.string(),
            requested_at: Time,
            attempts: z.number().int(),
          })
          .parse(r);
        const k = `${row.entity}:${row.entity_id}`;
        const held = latest.get(k);
        if (held === undefined || held.requestedAt < row.requested_at) {
          latest.set(k, {
            entity: row.entity,
            entityId: row.entity_id,
            requestedAt: row.requested_at,
            attempts: row.attempts,
          });
        }
      }
      return [...latest.values()];
    },
    embeddingText: async (entity: Entity, id) =>
      (
        await one(
          z.object({ text: z.string() }),
          entity === "product" ? EMBED_PRODUCT_TEXT_SQL : EMBED_SERVICE_TEXT_SQL,
          [id],
        )
      )?.text,
    async putEmbedding(entity, id, model, vector) {
      await rows(EMBEDDING_PUT_SQL, [entity, id, model, JSON.stringify(vector)]);
    },
    finishEmbeddingJobs: async (entity, id, requestedAt) =>
      (await db.query(JOBS_FINISH_SQL, [entity, id, iso(requestedAt)])).rowCount ?? 0,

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
    keyedAmong: async (method, keys) =>
      (await rows(KEYED_AMONG_SQL, [method, [...keys]])).map(
        (r) => z.object({ idempotency_key: z.string() }).parse(r).idempotency_key,
      ),
    async putKeyed(method, key, owner, row) {
      const inserted = await rows(KEYED_INSERT_SQL, [
        method,
        key,
        orNull(owner.userId),
        orNull(owner.vendorId),
        row.requestHash,
        JSON.stringify(row.response),
      ]);
      if (inserted.length === 0) throw refuse("IDEMPOTENCY_KEY_REUSED");
    },
    keyedSince: async (method, vendorId, after) =>
      (await one(z.object({ made: z.int() }), KEYED_COUNT_SQL, [method, vendorId, iso(after)]))
        ?.made ?? 0,
    pruneKeyed: async (before) => (await rows(KEYED_PRUNE_SQL, [iso(before)])).length,
    deleteUserKeyed: async (userId) => (await rows(KEYED_ERASE_USER_SQL, [userId])).length,

    writeEvent: (envelope) => outbox.insert(sql, envelope),
    recordEvent: (eventId) => processed.recordOnce(sql, eventId),
    pruneEvents: async (before) => (await rows(EVENTS_PRUNE_SQL, [iso(before)])).length,
  };
}

export function postgresStore(connect: Connect): Store {
  return {
    tx: (actor, work, access = "read") =>
      withActor(connect, actor, (db) => work(postgresTx(db)), access),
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
