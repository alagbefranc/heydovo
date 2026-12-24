import { postgresOutbox, postgresProcessed } from "@heydovo/sdk";
import type { SqlTx } from "@heydovo/sdk";
import { Client } from "pg";
import { z } from "zod";

import { refuse } from "./refuse";
import type {
  Actor,
  ClosureRow,
  DocumentFileRow,
  DocumentRow,
  HoursRow,
  LocationRow,
  Point,
  SetupRow,
  SlotRow,
  StaffRow,
  Store,
  Tx,
  VendorRow,
} from "./store";

/**
 * The one data module of vendor-service (docs/SECURITY.md, Platform; docs/RLS_POLICIES.md): every
 * query runs inside `withActor`, one short transaction with the actor set transaction-locally, so
 * a pooled Hyperdrive connection never carries it over. Parameterised single statements only;
 * rows are checked with zod before they are used. infra/db/tests/25_vendors.sql runs every
 * statement below verbatim as svc_vendor_app (test/db.test.ts keeps the texts equal).
 */

export interface Queryable {
  query(text: string, values: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
}

export interface Connection extends Queryable {
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

export const SET_ACTOR_SQL = `select set_config('app.actor_kind', $1, true),
  set_config('app.vendor_id', $2, true), set_config('app.vendor_role', $3, true),
  set_config('app.vendor_status', $4, true), set_config('app.staff_role', $5, true)`;

/** The five context values of an actor; an unset one is the empty string (reads as NULL). */
export function contextOf(actor: Actor): string[] {
  if (actor.kind === "vendor") return ["vendor", actor.vendorId, actor.role, actor.status, ""];
  if (actor.kind === "staff") return ["staff", "", "", "", actor.staffRole];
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

/** A Hyperdrive connection (one per call; Hyperdrive pools them), bounded in time. */
export function hyperdriveConnect(hyperdrive: Hyperdrive): Connect {
  return async () => {
    const client = new Client({
      connectionString: hyperdrive.connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    });
    // pg-cloudflare reports the socket closing after `end()` as an `error` event; without a
    // listener that is an unhandled rejection in the Worker (seen in test/integration, as in the
    // other services). A failure during a query still rejects that query.
    client.on("error", () => undefined);
    await client.connect();
    return {
      query: async (text, values) => client.query(text, [...values]),
      end: () => client.end(),
    };
  };
}

// --- Statements ----------------------------------------------------------------------------------

const VENDOR_COLUMNS = `id, kind, legal_name, display_name, business_number, gst_hst_number, status,
  status_reason, commission_bps_override, stripe_connect_account_id, rating_avg, rating_count,
  accept_rate, on_time_rate, legal_hold, closed_at, created_at, public_phone_e164`;
export const VENDOR_SQL = `select ${VENDOR_COLUMNS} from vendors.vendors where id = $1`;
export const VENDOR_LOCK_SQL = `select ${VENDOR_COLUMNS} from vendors.vendors where id = $1 for update`;
export const VENDOR_INSERT_SQL = `insert into vendors.vendors (id, kind, legal_name, display_name,
  business_number, gst_hst_number, status, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)`;
export const VENDOR_SAVE_SQL = `update vendors.vendors set display_name = $2, status = $3,
  status_reason = $4, closed_at = $5, public_phone_e164 = $6 where id = $1`;
/**
 * A vendor whose public phone this is and whose owner is not this person (system): a staff number
 * never doubles as a public phone, except the owner's own (D-074, D-132 item 2).
 */
export const PUBLIC_PHONE_TAKEN_SQL = `select v.id from vendors.vendors v
  where v.public_phone_e164 = $1 and not exists (select 1 from vendors.vendor_staff s
    where s.vendor_id = v.id and s.role = 'owner' and s.auth_user_id = $2::uuid) limit 1`;

export const CATEGORIES_SQL = `select vendor_id, category, paused_at from vendors.vendor_categories
  where vendor_id = $1 order by category`;
export const CATEGORY_INSERT_SQL = `insert into vendors.vendor_categories (vendor_id, category)
  values ($1, $2)`;
export const CATEGORIES_PAUSE_SQL = `update vendors.vendor_categories set paused_at = $3
  where vendor_id = $1 and category = any($2::text[]) and (paused_at is null) <> ($3::timestamptz is null)
  returning category`;
export const REQUIRED_SQL = `select vendor_kind, category, doc_kind from vendors.required_documents
  where vendor_kind = $1 order by category nulls first, doc_kind`;

const LOCATION_COLUMNS = `id, vendor_id, line1, line2, city, province, postal_code,
  extensions.st_y(geom::extensions.geometry) as lat, extensions.st_x(geom::extensions.geometry) as lng,
  timezone, pickup_enabled, delivery_enabled, self_delivery_enabled, delivery_radius_m,
  extensions.st_asgeojson(service_area) as service_area, pickup_hold_minutes, paused, paused_at,
  created_at`;
export const LOCATIONS_SQL = `select ${LOCATION_COLUMNS} from vendors.vendor_locations
  where vendor_id = $1 order by created_at, id limit 50`;
export const LOCATION_SQL = `select ${LOCATION_COLUMNS} from vendors.vendor_locations where id = $1`;
export const LOCATION_LOCK_SQL = `select ${LOCATION_COLUMNS} from vendors.vendor_locations
  where id = $1 for update`;
// $9, $10: longitude, latitude (both null without a point); $16: the service area as WKT or null.
export const LOCATION_INSERT_SQL = `insert into vendors.vendor_locations (id, vendor_id, line1,
  line2, city, province, postal_code, geom, timezone, created_at) values ($1, $2, $3, $4, $5, $6, $7,
  case when $9::float8 is null then null else extensions.st_setsrid(extensions.st_makepoint($9::float8,
    $10::float8), 4326)::extensions.geography end, $8, $11)`;
export const LOCATION_SAVE_SQL = `update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, self_delivery_enabled = $4, delivery_radius_m = $5,
  pickup_hold_minutes = $6, paused = $7, paused_at = $8,
  service_area = case when $9::text is null then null
    else extensions.st_multi(extensions.st_geomfromtext($9::text, 4326))::extensions.geography end
  where id = $1 and vendor_id = $10`;

export const HOURS_SQL = `select location_id, weekday, to_char(opens, 'HH24:MI') as opens,
  to_char(closes, 'HH24:MI') as closes from vendors.vendor_hours
  where location_id = any($1::uuid[]) order by location_id, weekday, opens`;
// Get started step 2 (D-191): the first location, with or without a point.
const SETUP_COLUMNS = `select id, vendor_id, pickup_enabled, delivery_enabled, service_places,
  prep_minutes, travel_radius_m from vendors.vendor_locations
  where vendor_id = $1 order by created_at, id limit 1`;
export const SETUP_SQL = SETUP_COLUMNS;
export const SETUP_LOCK_SQL = `${SETUP_COLUMNS} for update`;
export const SETUP_SAVE_SQL = `update vendors.vendor_locations set pickup_enabled = $2,
  delivery_enabled = $3, service_places = $4::text[], prep_minutes = $5, travel_radius_m = $6
  where id = $1 and vendor_id = $7`;

export const HOURS_DELETE_SQL = "delete from vendors.vendor_hours where location_id = $1";
export const HOURS_INSERT_SQL = `insert into vendors.vendor_hours (location_id, weekday, opens, closes)
  values ($1, $2, $3::time, $4::time)`;
export const CLOSURES_SQL = `select id, location_id, starts_at, ends_at, reason
  from vendors.vendor_closures where location_id = any($1::uuid[]) order by location_id, starts_at`;
export const CLOSURES_DELETE_SQL = "delete from vendors.vendor_closures where location_id = $1";
export const CLOSURE_INSERT_SQL = `insert into vendors.vendor_closures (id, location_id, starts_at,
  ends_at, reason) values ($1, $2, $3, $4, $5)`;

const DOCUMENT_COLUMNS = `id, vendor_id, kind, r2_key, content_type, size_bytes,
  to_char(expires_at, 'YYYY-MM-DD') as expires_at, status, reason, reviewed_by, reviewed_at,
  reminded_days, created_at`;
/** The newest 50 (the profile and the application show these). */
export const DOCUMENTS_SQL = `select ${DOCUMENT_COLUMNS} from vendors.vendor_documents
  where vendor_id = $1 order by created_at desc, id desc limit 50`;
/** Every approved document still valid on the day $2, however many rows the vendor has. */
export const DOCUMENTS_VALID_SQL = `select ${DOCUMENT_COLUMNS} from vendors.vendor_documents
  where vendor_id = $1 and status = 'approved' and (expires_at is null or expires_at >= $2::date)
  order by created_at, id`;
/** Every R2 key of the vendor's documents (retention), however many rows it has. */
export const DOCUMENT_KEYS_SQL = `select r2_key from vendors.vendor_documents where vendor_id = $1
  order by created_at, id`;
export const DOCUMENT_SQL = `select ${DOCUMENT_COLUMNS} from vendors.vendor_documents where id = $1`;
export const DOCUMENT_LOCK_SQL = `select ${DOCUMENT_COLUMNS} from vendors.vendor_documents
  where id = $1 for update`;
export const DOCUMENT_INSERT_SQL = `insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7::date, $8, $9)`;
/** A file stored through the R2 binding, with its SHA-256 (D-194; pgTAP 46). */
export const DOCUMENT_UPLOAD_SQL = `insert into vendors.vendor_documents (id, vendor_id, kind, r2_key,
  content_type, size_bytes, sha256, expires_at, status, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8::date, 'pending', $9)`;
export const DOCUMENT_FILE_SQL = `select id, vendor_id, kind, r2_key, content_type, size_bytes, sha256
  from vendors.vendor_documents where id = $1 and sha256 is not null`;
export const DOCUMENT_SAVE_SQL = `update vendors.vendor_documents set status = $2, reason = $3,
  reviewed_by = $4, reviewed_at = $5, reminded_days = $6 where id = $1 and vendor_id = $7`;
export const DOCUMENTS_EXPIRING_SQL = `select ${DOCUMENT_COLUMNS} from vendors.vendor_documents
  where status = 'approved' and expires_at <= $1::date order by expires_at, id limit 200`;

const STAFF_COLUMNS = `id, vendor_id, auth_user_id, role, location_ids, phone_e164,
  phone_verified_at, pending_phone_e164, pending_challenge_id, pending_expires_at, created_at`;
export const STAFF_SQL = `select ${STAFF_COLUMNS} from vendors.vendor_staff where vendor_id = $1
  order by created_at, id limit 200`;
export const STAFF_MEMBER_SQL = `select ${STAFF_COLUMNS} from vendors.vendor_staff where id = $1`;
export const STAFF_MEMBER_LOCK_SQL = `select ${STAFF_COLUMNS} from vendors.vendor_staff
  where id = $1 for update`;
export const STAFF_BY_AUTH_SQL = `select ${STAFF_COLUMNS} from vendors.vendor_staff
  where auth_user_id = $1 order by created_at, id limit 50`;
export const STAFF_BY_PHONE_SQL = `select ${STAFF_COLUMNS} from vendors.vendor_staff
  where phone_e164 = $1 order by created_at, id limit 10`;
export const STAFF_INSERT_SQL = `insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role,
  location_ids, created_at) values ($1, $2, $3, $4, $5::uuid[], $6)`;
export const STAFF_SAVE_SQL = `update vendors.vendor_staff set phone_e164 = $2,
  phone_verified_at = $3, pending_phone_e164 = $4, pending_challenge_id = $5,
  pending_expires_at = $6 where id = $1 and vendor_id = $7`;

export const PHONE_HOLDER_SQL =
  "select auth_user_id from vendors.staff_phones where phone_e164 = $1";
export const PHONE_CLAIM_SQL = `insert into vendors.staff_phones (phone_e164, auth_user_id)
  select $1::text, $2::uuid where not exists (select 1 from vendors.vendors v
    where v.public_phone_e164 = $1 and not exists (select 1 from vendors.vendor_staff s
      where s.vendor_id = v.id and s.role = 'owner' and s.auth_user_id = $2::uuid))
  on conflict (phone_e164) do nothing`;
export const PHONE_RELEASE_SQL = `delete from vendors.staff_phones p where p.phone_e164 = $1
  and p.auth_user_id = $2 and not exists (select 1 from vendors.vendor_staff s
    where s.phone_e164 = p.phone_e164 and s.auth_user_id = p.auth_user_id)`;

const SLOT_COLUMNS = "id, vendor_id, starts_at, ends_at, status, booking_id, hold_expires_at";
export const SLOTS_FREE_SQL = `select ${SLOT_COLUMNS} from vendors.calendar_slots
  where vendor_id = $1 and starts_at >= $2 and starts_at < $3
    and (status = 'free' or (status = 'held' and hold_expires_at <= $4))
  order by starts_at limit 200`;
// One statement, so two holds of one slot cannot both win: only a free slot, an expired hold, or
// the same booking's own hold (a new summary extends it).
export const SLOT_HOLD_SQL = `update vendors.calendar_slots set status = 'held', booking_id = $4,
  hold_expires_at = $5
  where vendor_id = $1 and starts_at = $2 and ends_at = $3
    and (status = 'free' or (status = 'held' and (hold_expires_at <= $6 or booking_id = $4)))
  returning ${SLOT_COLUMNS}`;
export const SLOT_FIND_SQL = `select ${SLOT_COLUMNS} from vendors.calendar_slots
  where vendor_id = $1 and starts_at = $2 and ends_at = $3`;
export const SLOT_SQL = `select ${SLOT_COLUMNS} from vendors.calendar_slots where id = $1`;
export const SLOT_RELEASE_SQL = `update vendors.calendar_slots set status = 'free',
  booking_id = null, hold_expires_at = null where id = $1 and status = 'held'`;
// D-166 item 22: only while this booking holds it or has it booked, so a late release can never
// free a slot another booking now holds.
export const SLOT_RELEASE_BOOKING_SQL = `update vendors.calendar_slots set status = 'free',
  booking_id = null, hold_expires_at = null
  where id = $1 and booking_id = $2 and status in ('held', 'booked') returning id`;
// `booking.confirmed`: a hold that still names the booking becomes booked, even past its expiry
// (nobody took it meanwhile, or it would name another booking); a booked slot never expires.
export const SLOT_BOOK_SQL = `update vendors.calendar_slots set status = 'booked',
  hold_expires_at = null
  where vendor_id = $1 and starts_at = $2 and ends_at = $3 and booking_id = $4
    and status in ('held', 'booked') returning id`;
// `booking.cancelled`: the event names only the booking.
export const SLOT_FREE_BOOKING_SQL = `update vendors.calendar_slots set status = 'free',
  booking_id = null, hold_expires_at = null
  where booking_id = $1 and status in ('held', 'booked')`;

/**
 * `listCandidates` (docs/ALGORITHMS.md §1, step 1): approved vendors of the kind, with the category
 * (unpaused) and every required document approved and unexpired at `at`, at an unpaused location
 * that serves the point (trades: inside the service area; delivery: within the delivery radius;
 * pickup: within the pickup distance), open at `at` in the location's own timezone and not
 * closed then (a trade may instead have a free slot at `at`). Nearest first, at most 100.
 * Without a category, some unpaused category of the vendor must have all its documents. A
 * document is valid through its printed date in the location's own timezone.
 * $1 lng, $2 lat, $3 kind, $4 category or null, $5 fulfilment or null, $6 at, $7 pickup metres,
 * $8 now (an expired hold frees its slot).
 */
export const CANDIDATES_SQL = `with q as (
    select extensions.st_setsrid(extensions.st_makepoint($1::float8, $2::float8), 4326)::extensions.geography as pt,
      $6::timestamptz as at)
  select v.id as vendor_id, l.id as location_id,
    round(extensions.st_distance(l.geom, q.pt))::int as distance_m
  from q, vendors.vendors v
  join vendors.vendor_locations l on l.vendor_id = v.id
  where v.status = 'approved' and v.kind = $3 and not l.paused and l.geom is not null
    and exists (select 1 from vendors.vendor_categories c where c.vendor_id = v.id
      and c.paused_at is null and ($4::text is null or c.category = $4)
      and not exists (select 1 from vendors.required_documents r
        where r.vendor_kind = v.kind and (r.category is null or r.category = c.category)
          and not exists (select 1 from vendors.vendor_documents d
            where d.vendor_id = v.id and d.kind = r.doc_kind and d.status = 'approved'
              and (d.expires_at is null
                or d.expires_at >= (q.at at time zone l.timezone)::date))))
    and case when v.kind = 'service' then
          l.service_area is not null and extensions.st_covers(l.service_area, q.pt)
        else
          (($5::text is null or $5 = 'delivery') and l.delivery_enabled
            and extensions.st_dwithin(l.geom, q.pt, l.delivery_radius_m))
          or (($5::text is null or $5 = 'pickup') and l.pickup_enabled
            and extensions.st_dwithin(l.geom, q.pt, $7::float8))
        end
    and not exists (select 1 from vendors.vendor_closures x where x.location_id = l.id
      and x.starts_at <= q.at and q.at < x.ends_at)
    and (exists (select 1 from vendors.vendor_hours h where h.location_id = l.id
          and h.weekday = extract(dow from (q.at at time zone l.timezone))
          and (q.at at time zone l.timezone)::time >= h.opens
          and (q.at at time zone l.timezone)::time < h.closes)
      or (v.kind = 'service' and exists (select 1 from vendors.calendar_slots s
          where s.vendor_id = v.id and s.starts_at <= q.at and q.at < s.ends_at
            and (s.status = 'free' or (s.status = 'held' and s.hold_expires_at <= $8::timestamptz)))))
  order by distance_m, v.id, l.id
  limit 100`;

export const RATING_ADD_SQL = `insert into vendors.review_ratings (review_id, vendor_id, rating)
  values ($1, $2, $3) on conflict (review_id) do nothing returning review_id`;
export const RATING_REMOVE_SQL = `delete from vendors.review_ratings where review_id = $1
  returning vendor_id`;
export const RATING_REFRESH_SQL = `update vendors.vendors v set
  rating_count = (select count(*) from vendors.review_ratings r where r.vendor_id = v.id),
  rating_avg = (select round(avg(r.rating), 2) from vendors.review_ratings r where r.vendor_id = v.id)
  where v.id = $1`;

export const RETENTION_DUE_SQL = `select v.id from vendors.vendors v
  where v.status = 'closed' and v.closed_at < $1 and not v.legal_hold
    and (exists (select 1 from vendors.vendor_documents d where d.vendor_id = v.id)
      or exists (select 1 from vendors.vendor_staff s where s.vendor_id = v.id
        and (s.phone_e164 is not null or s.pending_phone_e164 is not null)))
  order by v.closed_at limit $2`;
export const DOCUMENTS_DELETE_SQL = `delete from vendors.vendor_documents where vendor_id = $1
  returning r2_key`;
export const STAFF_PHONES_ERASE_SQL = `update vendors.vendor_staff set phone_e164 = null,
  phone_verified_at = null, pending_phone_e164 = null, pending_challenge_id = null,
  pending_expires_at = null where vendor_id = $1 returning auth_user_id`;
export const PHONES_ORPHANED_DELETE_SQL = `delete from vendors.staff_phones p
  where p.auth_user_id = any($1::uuid[]) and not exists (select 1 from vendors.vendor_staff s
    where s.phone_e164 = p.phone_e164 and s.auth_user_id = p.auth_user_id)`;

export const KEY_LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended($1, 0))";
export const KEYED_SQL = `select request_hash, response from vendors.idempotency
  where method = $1 and idempotency_key = $2`;
export const KEYED_INSERT_SQL = `insert into vendors.idempotency (method, idempotency_key, vendor_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method`;

// --- Rows ----------------------------------------------------------------------------------------

const Time = z
  .union([z.date(), z.string()])
  .transform((value) => new Date(value))
  .refine((date) => !Number.isNaN(date.getTime()));
const Opt = <T extends z.ZodType>(schema: T) =>
  schema.nullable().transform((value) => value ?? undefined);
const Num = z.union([z.number(), z.string()]).transform(Number);

const VendorRecord = z
  .object({
    id: z.uuid(),
    kind: z.enum(["product", "service"]),
    legal_name: z.string(),
    display_name: z.string(),
    business_number: Opt(z.string()),
    gst_hst_number: Opt(z.string()),
    status: z.enum(["applied", "under_review", "approved", "paused", "rejected", "closed"]),
    status_reason: Opt(z.string()),
    commission_bps_override: Opt(z.int()),
    stripe_connect_account_id: Opt(z.string()),
    rating_avg: Opt(Num),
    rating_count: z.int(),
    accept_rate: Opt(Num),
    on_time_rate: Opt(Num),
    legal_hold: z.boolean(),
    closed_at: Opt(Time),
    created_at: Time,
    public_phone_e164: Opt(z.string()),
  })
  .transform((r): VendorRow => ({
    id: r.id,
    kind: r.kind,
    legalName: r.legal_name,
    displayName: r.display_name,
    businessNumber: r.business_number,
    gstHstNumber: r.gst_hst_number,
    status: r.status,
    statusReason: r.status_reason,
    commissionBpsOverride: r.commission_bps_override,
    stripeConnectAccountId: r.stripe_connect_account_id,
    ratingAvg: r.rating_avg,
    ratingCount: r.rating_count,
    acceptRate: r.accept_rate,
    onTimeRate: r.on_time_rate,
    legalHold: r.legal_hold,
    closedAt: r.closed_at,
    createdAt: r.created_at,
    publicPhoneE164: r.public_phone_e164,
  }));

/** A GeoJSON MultiPolygon as rings of points (each ring closed; holes are never written). */
const Area = z
  .string()
  .transform((text) => JSON.parse(text) as unknown)
  .pipe(
    z.object({
      type: z.literal("MultiPolygon"),
      coordinates: z.array(z.array(z.array(z.tuple([z.number(), z.number()])))),
    }),
  )
  .transform((g): Point[][] =>
    g.coordinates.map((polygon) => (polygon[0] ?? []).map(([lng, lat]) => ({ lat, lng }))),
  );

const LocationRecord = z
  .object({
    id: z.uuid(),
    vendor_id: z.uuid(),
    line1: z.string(),
    line2: Opt(z.string()),
    city: z.string(),
    province: z.string(),
    postal_code: z.string(),
    lat: Opt(Num),
    lng: Opt(Num),
    timezone: z.string(),
    pickup_enabled: z.boolean(),
    delivery_enabled: z.boolean(),
    self_delivery_enabled: z.boolean(),
    delivery_radius_m: z.int(),
    service_area: Opt(Area),
    pickup_hold_minutes: z.int(),
    paused: z.boolean(),
    paused_at: Opt(Time),
    created_at: Time,
  })
  .transform((r): LocationRow => ({
    id: r.id,
    vendorId: r.vendor_id,
    line1: r.line1,
    line2: r.line2,
    city: r.city,
    province: r.province,
    postalCode: r.postal_code,
    point: r.lat === undefined || r.lng === undefined ? undefined : { lat: r.lat, lng: r.lng },
    timezone: r.timezone,
    pickupEnabled: r.pickup_enabled,
    deliveryEnabled: r.delivery_enabled,
    selfDeliveryEnabled: r.self_delivery_enabled,
    deliveryRadiusM: r.delivery_radius_m,
    serviceArea: r.service_area,
    pickupHoldMinutes: r.pickup_hold_minutes,
    paused: r.paused,
    pausedAt: r.paused_at,
    createdAt: r.created_at,
  }));

const HoursRecord = z
  .object({ location_id: z.uuid(), weekday: z.int(), opens: z.string(), closes: z.string() })
  .transform((r): HoursRow => ({
    locationId: r.location_id,
    weekday: r.weekday,
    opens: r.opens,
    closes: r.closes,
  }));

const SetupRecord = z
  .object({
    id: z.uuid(),
    vendor_id: z.uuid(),
    pickup_enabled: z.boolean(),
    delivery_enabled: z.boolean(),
    service_places: z.array(z.enum(["vendor_place", "customer_place"])),
    prep_minutes: Opt(z.int()),
    travel_radius_m: Opt(z.int()),
  })
  .transform((r): SetupRow => ({
    locationId: r.id,
    vendorId: r.vendor_id,
    pickupEnabled: r.pickup_enabled,
    deliveryEnabled: r.delivery_enabled,
    servicePlaces: r.service_places,
    prepMinutes: r.prep_minutes,
    travelRadiusM: r.travel_radius_m,
  }));

const ClosureRecord = z
  .object({
    id: z.uuid(),
    location_id: z.uuid(),
    starts_at: Time,
    ends_at: Time,
    reason: Opt(z.string()),
  })
  .transform((r): ClosureRow => ({
    id: r.id,
    locationId: r.location_id,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    reason: r.reason,
  }));

const DOC_KINDS = [
  "id",
  "business_reg",
  "licence_electrical",
  "licence_gas",
  "licence_plumbing",
  "insurance_liability",
  "other",
  "professional_licence",
] as const;

const DocumentRecord = z
  .object({
    id: z.uuid(),
    vendor_id: z.uuid(),
    kind: z.enum(DOC_KINDS),
    r2_key: z.string(),
    content_type: z.string(),
    size_bytes: z.int(),
    expires_at: Opt(z.string()),
    status: z.enum(["pending", "approved", "rejected", "expired"]),
    reason: Opt(z.string()),
    reviewed_by: Opt(z.uuid()),
    reviewed_at: Opt(Time),
    reminded_days: Opt(z.int()),
    created_at: Time,
  })
  .transform((r): DocumentRow => ({
    id: r.id,
    vendorId: r.vendor_id,
    kind: r.kind,
    r2Key: r.r2_key,
    contentType: r.content_type,
    sizeBytes: r.size_bytes,
    expiresAt: r.expires_at,
    status: r.status,
    reason: r.reason,
    reviewedBy: r.reviewed_by,
    reviewedAt: r.reviewed_at,
    remindedDays: r.reminded_days,
    createdAt: r.created_at,
  }));

const DocumentFileRecord = z
  .object({
    id: z.uuid(),
    vendor_id: z.uuid(),
    kind: z.enum(DOC_KINDS),
    r2_key: z.string(),
    content_type: z.string(),
    size_bytes: z.int(),
    sha256: z.string(),
  })
  .transform((r): DocumentFileRow => ({
    id: r.id,
    vendorId: r.vendor_id,
    kind: r.kind,
    r2Key: r.r2_key,
    contentType: r.content_type,
    sizeBytes: r.size_bytes,
    sha256: r.sha256,
  }));

const StaffRecord = z
  .object({
    id: z.uuid(),
    vendor_id: z.uuid(),
    auth_user_id: z.uuid(),
    role: z.enum(["owner", "manager", "staff"]),
    location_ids: z.array(z.uuid()),
    phone_e164: Opt(z.string()),
    phone_verified_at: Opt(Time),
    pending_phone_e164: Opt(z.string()),
    pending_challenge_id: Opt(z.uuid()),
    pending_expires_at: Opt(Time),
    created_at: Time,
  })
  .transform((r): StaffRow => ({
    id: r.id,
    vendorId: r.vendor_id,
    authUserId: r.auth_user_id,
    role: r.role,
    locationIds: r.location_ids,
    phoneE164: r.phone_e164,
    phoneVerifiedAt: r.phone_verified_at,
    pendingPhoneE164: r.pending_phone_e164,
    pendingChallengeId: r.pending_challenge_id,
    pendingExpiresAt: r.pending_expires_at,
    createdAt: r.created_at,
  }));

const SlotRecord = z
  .object({
    id: z.uuid(),
    vendor_id: z.uuid(),
    starts_at: Time,
    ends_at: Time,
    status: z.enum(["free", "held", "booked"]),
    booking_id: Opt(z.uuid()),
    hold_expires_at: Opt(Time),
  })
  .transform((r): SlotRow => ({
    id: r.id,
    vendorId: r.vendor_id,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    status: r.status,
    bookingId: r.booking_id,
    holdExpiresAt: r.hold_expires_at,
  }));

const iso = (date: Date | undefined): string | null => date?.toISOString() ?? null;

/** A service area as WKT (longitude first), each ring as given (the caller closes it). */
export function areaWkt(area: Point[][]): string {
  const ring = (points: Point[]) => points.map((p) => `${p.lng} ${p.lat}`).join(", ");
  return `MULTIPOLYGON(${area.map((points) => `((${ring(points)}))`).join(", ")})`;
}

const outbox = postgresOutbox("vendors");
const processed = postgresProcessed("vendors");

/** The transaction's statements over one connection. */
export function postgresTx(db: Queryable): Tx {
  const rows = async (text: string, values: readonly unknown[]) =>
    (await db.query(text, values)).rows;
  const one = async <T>(schema: z.ZodType<T>, text: string, values: readonly unknown[]) => {
    const [row] = await rows(text, values);
    return row === undefined ? undefined : schema.parse(row);
  };
  const many = async <T>(schema: z.ZodType<T>, text: string, values: readonly unknown[]) =>
    (await rows(text, values)).map((row) => schema.parse(row));
  const ids = (key: string) => (row: unknown) => z.record(z.string(), z.string()).parse(row)[key];
  const sql: SqlTx = {
    query: async (text, params = []) =>
      (await db.query(text, params)).rows as Record<string, unknown>[],
  };
  return {
    vendor: (id, lock = false) => one(VendorRecord, lock ? VENDOR_LOCK_SQL : VENDOR_SQL, [id]),
    async insertVendor(v) {
      await rows(VENDOR_INSERT_SQL, [
        v.id,
        v.kind,
        v.legalName,
        v.displayName,
        v.businessNumber ?? null,
        v.gstHstNumber ?? null,
        v.status,
        v.createdAt.toISOString(),
      ]);
    },
    async saveVendor(v) {
      await rows(VENDOR_SAVE_SQL, [
        v.id,
        v.displayName,
        v.status,
        v.statusReason ?? null,
        iso(v.closedAt),
        v.publicPhoneE164 ?? null,
      ]);
    },

    categories: (vendorId) =>
      many(
        z
          .object({ vendor_id: z.uuid(), category: z.string(), paused_at: Opt(Time) })
          .transform((r) => ({
            vendorId: r.vendor_id,
            category: r.category,
            pausedAt: r.paused_at,
          })),
        CATEGORIES_SQL,
        [vendorId],
      ),
    async insertCategory(c) {
      await rows(CATEGORY_INSERT_SQL, [c.vendorId, c.category]);
    },
    setCategoriesPaused: async (vendorId, categories, at) =>
      (await rows(CATEGORIES_PAUSE_SQL, [vendorId, categories, iso(at)])).map(
        (r) => z.object({ category: z.string() }).parse(r).category,
      ),
    requiredDocuments: (kind) =>
      many(
        z
          .object({
            vendor_kind: z.enum(["product", "service"]),
            category: Opt(z.string()),
            doc_kind: z.enum(DOC_KINDS),
          })
          .transform((r) => ({
            vendorKind: r.vendor_kind,
            category: r.category,
            docKind: r.doc_kind,
          })),
        REQUIRED_SQL,
        [kind],
      ),

    locations: (vendorId) => many(LocationRecord, LOCATIONS_SQL, [vendorId]),
    location: (id, lock = false) =>
      one(LocationRecord, lock ? LOCATION_LOCK_SQL : LOCATION_SQL, [id]),
    async insertLocation(l) {
      await rows(LOCATION_INSERT_SQL, [
        l.id,
        l.vendorId,
        l.line1,
        l.line2 ?? null,
        l.city,
        l.province,
        l.postalCode,
        l.timezone,
        l.point?.lng ?? null,
        l.point?.lat ?? null,
        l.createdAt.toISOString(),
      ]);
    },
    async saveLocation(l) {
      await rows(LOCATION_SAVE_SQL, [
        l.id,
        l.pickupEnabled,
        l.deliveryEnabled,
        l.selfDeliveryEnabled,
        l.deliveryRadiusM,
        l.pickupHoldMinutes,
        l.paused,
        iso(l.pausedAt),
        l.serviceArea === undefined ? null : areaWkt(l.serviceArea),
        l.vendorId,
      ]);
    },
    setup: (vendorId, lock = false) =>
      one(SetupRecord, lock ? SETUP_LOCK_SQL : SETUP_SQL, [vendorId]),
    async saveSetup(s) {
      await rows(SETUP_SAVE_SQL, [
        s.locationId,
        s.pickupEnabled,
        s.deliveryEnabled,
        s.servicePlaces,
        s.prepMinutes ?? null,
        s.travelRadiusM ?? null,
        s.vendorId,
      ]);
    },
    hours: (locationIds) => many(HoursRecord, HOURS_SQL, [locationIds]),
    async replaceHours(locationId, hours) {
      await rows(HOURS_DELETE_SQL, [locationId]);
      for (const h of hours)
        await rows(HOURS_INSERT_SQL, [locationId, h.weekday, h.opens, h.closes]);
    },
    closures: (locationIds) => many(ClosureRecord, CLOSURES_SQL, [locationIds]),
    async replaceClosures(locationId, closures) {
      await rows(CLOSURES_DELETE_SQL, [locationId]);
      for (const c of closures) {
        await rows(CLOSURE_INSERT_SQL, [
          c.id,
          locationId,
          c.startsAt.toISOString(),
          c.endsAt.toISOString(),
          c.reason ?? null,
        ]);
      }
    },

    documents: (vendorId) => many(DocumentRecord, DOCUMENTS_SQL, [vendorId]),
    validDocuments: (vendorId, day) => many(DocumentRecord, DOCUMENTS_VALID_SQL, [vendorId, day]),
    documentKeys: async (vendorId) =>
      (await rows(DOCUMENT_KEYS_SQL, [vendorId])).map(ids("r2_key")) as string[],
    document: (id, lock = false) =>
      one(DocumentRecord, lock ? DOCUMENT_LOCK_SQL : DOCUMENT_SQL, [id]),
    async insertDocument(d) {
      await rows(DOCUMENT_INSERT_SQL, [
        d.id,
        d.vendorId,
        d.kind,
        d.r2Key,
        d.contentType,
        d.sizeBytes,
        d.expiresAt ?? null,
        d.status,
        d.createdAt.toISOString(),
      ]);
    },
    async insertUpload(d) {
      await rows(DOCUMENT_UPLOAD_SQL, [
        d.id,
        d.vendorId,
        d.kind,
        d.r2Key,
        d.contentType,
        d.sizeBytes,
        d.sha256,
        d.expiresAt ?? null,
        d.createdAt.toISOString(),
      ]);
    },
    documentFile: (id) => one(DocumentFileRecord, DOCUMENT_FILE_SQL, [id]),
    async saveDocument(d) {
      await rows(DOCUMENT_SAVE_SQL, [
        d.id,
        d.status,
        d.reason ?? null,
        d.reviewedBy ?? null,
        iso(d.reviewedAt),
        d.remindedDays ?? null,
        d.vendorId,
      ]);
    },
    expiringDocuments: (until) => many(DocumentRecord, DOCUMENTS_EXPIRING_SQL, [until]),

    staff: (vendorId) => many(StaffRecord, STAFF_SQL, [vendorId]),
    staffMember: (id, lock = false) =>
      one(StaffRecord, lock ? STAFF_MEMBER_LOCK_SQL : STAFF_MEMBER_SQL, [id]),
    staffByAuthUser: (authUserId) => many(StaffRecord, STAFF_BY_AUTH_SQL, [authUserId]),
    staffByPhone: (phone) => many(StaffRecord, STAFF_BY_PHONE_SQL, [phone]),
    async insertStaff(s) {
      await rows(STAFF_INSERT_SQL, [
        s.id,
        s.vendorId,
        s.authUserId,
        s.role,
        s.locationIds,
        s.createdAt.toISOString(),
      ]);
    },
    async saveStaff(s) {
      await rows(STAFF_SAVE_SQL, [
        s.id,
        s.phoneE164 ?? null,
        iso(s.phoneVerifiedAt),
        s.pendingPhoneE164 ?? null,
        s.pendingChallengeId ?? null,
        iso(s.pendingExpiresAt),
        s.vendorId,
      ]);
    },

    publicPhoneTaken: async (phone, authUserId) =>
      (await rows(PUBLIC_PHONE_TAKEN_SQL, [phone, authUserId])).length > 0,
    phoneHolder: async (phone) =>
      (await rows(PHONE_HOLDER_SQL, [phone])).map(ids("auth_user_id"))[0],
    async claimPhone(phone, authUserId) {
      try {
        await rows(PHONE_CLAIM_SQL, [phone, authUserId]);
      } catch (error) {
        // 23505 from `staff_phones_not_public` (0031): a vendor's public phone, set at the same
        // moment. The transaction is aborted; it rolls back when the work returns.
        if ((error as { code?: unknown } | null)?.code === "23505") return false;
        throw error;
      }
      const [holder] = (await rows(PHONE_HOLDER_SQL, [phone])).map(ids("auth_user_id"));
      return holder === authUserId;
    },
    async releasePhone(phone, authUserId) {
      await rows(PHONE_RELEASE_SQL, [phone, authUserId]);
    },

    freeSlots: (vendorId, from, to, now) =>
      many(SlotRecord, SLOTS_FREE_SQL, [
        vendorId,
        from.toISOString(),
        to.toISOString(),
        now.toISOString(),
      ]),
    async holdSlot(vendorId, startsAt, endsAt, bookingId, until, now) {
      const held = await one(SlotRecord, SLOT_HOLD_SQL, [
        vendorId,
        startsAt.toISOString(),
        endsAt.toISOString(),
        bookingId,
        until.toISOString(),
        now.toISOString(),
      ]);
      if (held !== undefined) return held;
      const found = await one(SlotRecord, SLOT_FIND_SQL, [
        vendorId,
        startsAt.toISOString(),
        endsAt.toISOString(),
      ]);
      return found === undefined ? undefined : "taken";
    },
    slot: (id) => one(SlotRecord, SLOT_SQL, [id]),
    async releaseSlot(id) {
      await rows(SLOT_RELEASE_SQL, [id]);
    },
    releaseBookingSlot: async (id, bookingId) =>
      (await rows(SLOT_RELEASE_BOOKING_SQL, [id, bookingId])).length > 0,
    bookSlot: async (vendorId, startsAt, endsAt, bookingId) =>
      (
        await rows(SLOT_BOOK_SQL, [
          vendorId,
          startsAt.toISOString(),
          endsAt.toISOString(),
          bookingId,
        ])
      ).length > 0,
    async freeBookingSlots(bookingId) {
      await rows(SLOT_FREE_BOOKING_SQL, [bookingId]);
    },

    candidates: (q) =>
      many(
        z
          .object({ vendor_id: z.uuid(), location_id: z.uuid(), distance_m: z.int() })
          .transform((r) => ({
            vendorId: r.vendor_id,
            locationId: r.location_id,
            distanceM: r.distance_m,
          })),
        CANDIDATES_SQL,
        [
          q.point.lng,
          q.point.lat,
          q.kind,
          q.category ?? null,
          q.fulfilment ?? null,
          q.at.toISOString(),
          q.pickupMaxM,
          q.now.toISOString(),
        ],
      ),

    addRating: async (reviewId, vendorId, rating) =>
      (await rows(RATING_ADD_SQL, [reviewId, vendorId, rating])).length === 1,
    removeRating: async (reviewId) =>
      (await rows(RATING_REMOVE_SQL, [reviewId])).map(ids("vendor_id"))[0],
    async refreshRating(vendorId) {
      await rows(RATING_REFRESH_SQL, [vendorId]);
    },

    retentionDue: async (before, limit) =>
      (await rows(RETENTION_DUE_SQL, [before.toISOString(), limit])).map(ids("id")) as string[],
    deleteDocuments: async (vendorId) =>
      (await rows(DOCUMENTS_DELETE_SQL, [vendorId])).map(ids("r2_key")) as string[],
    async eraseStaffPhones(vendorId) {
      const people = (await rows(STAFF_PHONES_ERASE_SQL, [vendorId])).map(ids("auth_user_id"));
      await rows(PHONES_ORPHANED_DELETE_SQL, [people]);
    },

    async actAs(person) {
      await rows(SET_ACTOR_SQL, contextOf(person));
    },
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
    async putKeyed(method, key, vendorId, row) {
      const inserted = await rows(KEYED_INSERT_SQL, [
        method,
        key,
        vendorId ?? null,
        row.requestHash,
        JSON.stringify(row.response),
      ]);
      // Taken by a request this actor cannot see (another vendor's key).
      if (inserted.length !== 1) throw refuse("IDEMPOTENCY_KEY_REUSED");
    },

    writeEvent: (envelope) => outbox.insert(sql, envelope),
    recordEvent: (eventId) => processed.recordOnce(sql, eventId),
  };
}

export function postgresStore(connect: Connect): Store {
  return {
    tx: (actor, work, access = "read") =>
      withActor(connect, actor, (db) => work(postgresTx(db)), access),
  };
}
