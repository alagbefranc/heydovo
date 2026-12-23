import type { SqlDb } from "@heydovo/sdk";
import { Client } from "pg";
import { z } from "zod";

import type { Logger } from "./lib/logger";
import type { Kind, Pseudonym } from "./pseudonym";

/**
 * The one data module of analytics-service (docs/SECURITY.md, Platform; docs/RLS_POLICIES.md);
 * the reports' own statements are in src/metrics.ts. Every query runs inside `asSystem`, one short
 * transaction with the actor set transaction-locally, so a pooled Hyperdrive connection never
 * carries it over. Parameterised single statements only (D-059); rows are checked with zod before
 * they are used. infra/db/tests/49_analytics.sql runs every statement verbatim as
 * svc_analytics_app (test/db.test.ts keeps the texts equal).
 *
 * Why late, repeated and out-of-order events end in the same rows:
 * - an event is recorded with its writes (`processed_events`), so a repeat changes nothing;
 * - any event may start a person's or an order's row, and each step keeps the earliest time seen,
 *   from the event itself (`occurredAt`), never the time it arrived;
 *   What else the event said (who cancelled, the amounts) goes with the time that is kept;
 * - nothing is counted when an event arrives: every report adds up the rows when it is read.
 */

export interface Queryable {
  query(text: string, values: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
}

export interface Connection extends Queryable {
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

/**
 * The actor, and Postgres's own limit on each statement (a wait for a lock included), a second
 * under the client's `query_timeout`: that one only stops waiting here and leaves the statement
 * running there.
 */
export const SET_ACTOR_SQL = `select set_config('app.actor_kind', 'system', true),
  set_config('statement_timeout', '4000', true)`;

/** One transaction as the system: this service acts for nobody (no door of a person's yet). */
export async function asSystem<T>(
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

/** The sdk's outbox and consumer helpers over the same connection. */
export const sqlTx = (db: Queryable) => ({
  query: async (text: string, params: readonly unknown[] = []) =>
    (await db.query(text, params)).rows as readonly Record<string, unknown>[],
});

export const sqlDb = (connect: Connect): SqlDb => ({
  transaction: (fn) => asSystem(connect, (db) => fn(sqlTx(db)), "write"),
});

/**
 * The client's `error` listener (as reviews-disputes-service's): quiet once the connection was
 * ended (pg-cloudflare reports the socket closing as an error); before that, the SQLSTATE and the
 * type only, never the message (it can carry a host, a role or a statement).
 */
export function clientErrorListener(log: Logger, ended: () => boolean) {
  return (error: unknown): void => {
    if (!ended()) log.warn("db_client_error", errorFields(error));
  };
}

/** What a log line may say of an error: its type and a SQLSTATE, never its message. */
export function errorFields(error: unknown): { errorType: string; sqlState?: string } {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    errorType: error instanceof Error && /^\w{1,40}$/.test(error.name) ? error.name : "unknown",
    // A SQLSTATE has a digit; a socket code (EPIPE) is not one.
    ...(typeof code === "string" && /^(?=.*\d)[0-9A-Z]{5}$/.test(code) ? { sqlState: code } : {}),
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

// --- Pseudonyms ---------------------------------------------------------------------------------

/**
 * The locks, always in this order, so no two transactions can wait for each other:
 * 1. one for the whole warehouse. An event shares it; an erasure and each batch of the daily
 *    retention hold it alone (`alone`), so neither ever meets an event halfway, and what they read
 *    after it is final;
 * 2. an event then holds the ids it names, under every key held, in one sorted order, so two
 *    events of a new person or order make one subject and not two, also while Workers with and
 *    without a new key run together.
 */
export const SHARE_SQL = `select pg_advisory_xact_lock_shared(hashtextextended('analytics facts', 0))`;
export const ALONE_SQL = `select pg_advisory_xact_lock(hashtextextended('analytics facts', 0))`;
export const LOCK_SQL = `select pg_advisory_xact_lock(hashtextextended(hash, 0))
  from unnest($1::text[]) as hash`;

export const LINKS_SQL = `select key_version, subject_id, erased_at from analytics.pseudonyms
  where (key_version, hash) in (select * from unnest($1::smallint[], $2::text[]))
  order by key_version desc`;

export const LINKS_ADD_SQL = `insert into analytics.pseudonyms
  (key_version, hash, kind, subject_id, erased_at)
  select n.key_version, n.hash, $3, $4::uuid, $5::timestamptz
  from unnest($1::smallint[], $2::text[]) as n (key_version, hash)`;

const Link = z.object({
  key_version: z.int(),
  subject_id: z.uuid().nullable(),
  erased_at: z.date().nullable(),
});
type Link = z.output<typeof Link>;

export type Names = readonly [Pseudonym, ...Pseudonym[]];

const versionsAndHashes = (names: readonly Pseudonym[]) => [
  names.map((n) => n.keyVersion),
  names.map((n) => n.hash),
];

/** Before anything else an event does with its facts: see the order above. */
export async function lock(db: Queryable, all: readonly Names[]): Promise<void> {
  await db.query(SHARE_SQL, []);
  await db.query(LOCK_SQL, [
    all
      .flat()
      .map((n) => n.hash)
      .sort(),
  ]);
}

/** Before an erasure or a batch of the retention. */
export async function alone(db: Queryable): Promise<void> {
  await db.query(ALONE_SQL, []);
}

async function linksOf(db: Queryable, names: Names): Promise<Link[]> {
  const { rows } = await db.query(LINKS_SQL, versionsAndHashes(names));
  return rows.map((row) => Link.parse(row));
}

/**
 * Writes the link under each key version held that has none, so a Worker holding only one of them
 * (a new key rolling out, or rolled back) finds the same subject, or the same erasure.
 */
async function fill(
  db: Queryable,
  kind: Kind,
  names: Names,
  known: readonly Link[],
  to: { subjectId: string } | { erasedAt: Date },
): Promise<void> {
  const missing = names.filter((n) => !known.some((l) => l.key_version === n.keyVersion));
  if (missing.length === 0) return;
  await db.query(LINKS_ADD_SQL, [
    ...versionsAndHashes(missing),
    kind,
    "subjectId" in to ? to.subjectId : null,
    "erasedAt" in to ? to.erasedAt : null,
  ]);
}

/**
 * The random id the facts carry for this user, vendor, order or refund, made on first sight.
 * Undefined once it was erased: nothing more is kept of it. Call `lock` first.
 */
export async function subject(
  db: Queryable,
  kind: Kind,
  names: Names,
): Promise<string | undefined> {
  const known = await linksOf(db, names);
  const erasedAt = known.map((l) => l.erased_at).find((at) => at !== null);
  if (erasedAt !== undefined) {
    await fill(db, kind, names, known, { erasedAt });
    return undefined;
  }
  const subjectId = known[0]?.subject_id ?? crypto.randomUUID();
  await fill(db, kind, names, known, { subjectId });
  return subjectId;
}

/** The random id already kept for an id, for a report about one vendor; never makes one. */
export async function findSubject(db: Queryable, names: Names): Promise<string | undefined> {
  return (await linksOf(db, names))[0]?.subject_id ?? undefined;
}

export const ERASE_LINKS_SQL = `update analytics.pseudonyms p set subject_id = null, erased_at = $2
  where p.subject_id in (
  select $1::uuid
  union all select o.order_id from analytics.orders o where o.person_id = $1::uuid
  union all select r.refund_id from analytics.refunds r where r.person_id = $1::uuid
  union all select r.refund_id from analytics.refunds r
  join analytics.orders o using (order_id) where o.person_id = $1::uuid)`;

export const ERASE_PERSON_SQL = `delete from analytics.people where person_id = $1`;

export const ERASE_ORDER_SQL = `update analytics.pseudonyms p set subject_id = null, erased_at = $2
  where p.subject_id in (select $1::uuid
  union all select r.refund_id from analytics.refunds r where r.order_id = $1::uuid)`;

/**
 * Forgets a person (§22). Their onboarding steps go; their orders and refunds stay, for nobody (the
 * foreign keys empty `person_id`). The links to all of them lead nowhere, because order-booking and
 * the wallet keep their ids beside the user's: with the key, any link left would lead back. The
 * empty links stay for a while, so what is delivered late starts none of it again. Every subject
 * the id leads to is forgotten, more than one only if a key was taken away too early.
 */
export async function erasePerson(db: Queryable, names: Names, at: Date): Promise<void> {
  await alone(db);
  const known = await linksOf(db, names);
  for (const personId of new Set(known.map((l) => l.subject_id))) {
    if (personId === null) continue;
    await db.query(ERASE_LINKS_SQL, [personId, at]);
    await db.query(ERASE_PERSON_SQL, [personId]);
  }
  await fill(db, "user", names, known, { erasedAt: at });
}

/** An order found to be an erased person's only now: its row stays as it is, for nobody. */
export async function eraseOrder(db: Queryable, orderId: string, at: Date): Promise<void> {
  await db.query(ERASE_ORDER_SQL, [orderId, at]);
}

// --- Facts --------------------------------------------------------------------------------------

export const PERSON_SAVE_SQL = `insert into analytics.people as p
  (person_id, last_at, registered_at, named_at, address_at, verified_at)
  values ($1, $2, $3, $4, $5, $6)
  on conflict (person_id) do update set
  last_at = greatest(p.last_at, excluded.last_at),
  registered_at = least(p.registered_at, excluded.registered_at),
  named_at = least(p.named_at, excluded.named_at),
  address_at = least(p.address_at, excluded.address_at),
  verified_at = least(p.verified_at, excluded.verified_at)`;

export interface PersonSteps {
  registeredAt?: Date;
  namedAt?: Date;
  addressAt?: Date;
  verifiedAt?: Date;
}

export async function savePerson(
  db: Queryable,
  personId: string,
  at: Date,
  steps: PersonSteps = {},
): Promise<void> {
  await db.query(PERSON_SAVE_SQL, [
    personId,
    at,
    steps.registeredAt ?? null,
    steps.namedAt ?? null,
    steps.addressAt ?? null,
    steps.verifiedAt ?? null,
  ]);
}

export const ORDER_SAVE_SQL = `insert into analytics.orders as o
  (order_id, last_at, person_id, vendor_id, drafted_at, confirmed_at, accepted_at, declined_at,
  cancelled_at, cancelled_by, completed_at, items_cents, service_fee_cents)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
  on conflict (order_id) do update set
  last_at = greatest(o.last_at, excluded.last_at),
  person_id = coalesce(o.person_id, excluded.person_id),
  vendor_id = coalesce(o.vendor_id, excluded.vendor_id),
  drafted_at = least(o.drafted_at, excluded.drafted_at),
  confirmed_at = least(o.confirmed_at, excluded.confirmed_at),
  accepted_at = least(o.accepted_at, excluded.accepted_at),
  declined_at = least(o.declined_at, excluded.declined_at),
  cancelled_at = least(o.cancelled_at, excluded.cancelled_at),
  cancelled_by = case when o.cancelled_at is null
  or (excluded.cancelled_at, excluded.cancelled_by) < (o.cancelled_at, o.cancelled_by)
  then excluded.cancelled_by else o.cancelled_by end,
  completed_at = least(o.completed_at, excluded.completed_at),
  items_cents = case when o.confirmed_at is null
  or (excluded.confirmed_at, excluded.items_cents, excluded.service_fee_cents)
  < (o.confirmed_at, o.items_cents, o.service_fee_cents)
  then excluded.items_cents else o.items_cents end,
  service_fee_cents = case when o.confirmed_at is null
  or (excluded.confirmed_at, excluded.items_cents, excluded.service_fee_cents)
  < (o.confirmed_at, o.items_cents, o.service_fee_cents)
  then excluded.service_fee_cents else o.service_fee_cents end`;

export interface OrderSteps {
  personId?: string | undefined;
  vendorId?: string | undefined;
  draftedAt?: Date;
  confirmedAt?: Date;
  acceptedAt?: Date;
  declinedAt?: Date;
  cancelledAt?: Date;
  cancelledBy?: "user" | "vendor" | "staff" | "system";
  completedAt?: Date;
  itemsCents?: number;
  serviceFeeCents?: number;
}

export async function saveOrder(
  db: Queryable,
  orderId: string,
  at: Date,
  steps: OrderSteps = {},
): Promise<void> {
  await db.query(ORDER_SAVE_SQL, [
    orderId,
    at,
    steps.personId ?? null,
    steps.vendorId ?? null,
    steps.draftedAt ?? null,
    steps.confirmedAt ?? null,
    steps.acceptedAt ?? null,
    steps.declinedAt ?? null,
    steps.cancelledAt ?? null,
    steps.cancelledBy ?? null,
    steps.completedAt ?? null,
    steps.itemsCents ?? null,
    steps.serviceFeeCents ?? null,
  ]);
}

/** `refund_id` is the subject its link leads to: the same refund sent again adds nothing. */
export const REFUND_ADD_SQL = `insert into analytics.refunds
  (refund_id, ref_type, order_id, person_id, reason_kind, amount_cents, issued_at)
  values ($1, $2, $3, $4, $5, $6, $7) on conflict (refund_id) do nothing`;

export const OVER_CAP_ADD_SQL = `insert into analytics.over_cap as c
  (order_id, outcome, cause, rise_cents, occurred_at) values ($1, $2, $3, $4, $5)
  on conflict (order_id, outcome) do update set
  cause = excluded.cause, rise_cents = excluded.rise_cents, occurred_at = excluded.occurred_at
  where (excluded.occurred_at, excluded.cause, excluded.rise_cents)
  < (c.occurred_at, c.cause, c.rise_cents)`;

// --- Retention ----------------------------------------------------------------------------------
// One batch each: at most $n subjects, with the links that led to them; a row back for each deleted.

export const PURGE_ORDERS_SQL = `with old as (
  select order_id from analytics.orders where last_at < $1 order by last_at limit $2),
  links as (delete from analytics.pseudonyms p where p.subject_id in (
  select order_id from old
  union all select r.refund_id from analytics.refunds r join old using (order_id)))
  delete from analytics.orders o using old where o.order_id = old.order_id returning 1`;

export const PURGE_REFUNDS_SQL = `with old as (
  select refund_id from analytics.refunds where order_id is null and issued_at < $1
  order by issued_at limit $2),
  links as (delete from analytics.pseudonyms p using old where p.subject_id = old.refund_id)
  delete from analytics.refunds r using old where r.refund_id = old.refund_id returning 1`;

export const PURGE_PEOPLE_SQL = `with old as (
  select p.person_id from analytics.people p where p.last_at < $1
  and not exists (select 1 from analytics.orders o where o.person_id = p.person_id)
  and not exists (select 1 from analytics.refunds r where r.person_id = p.person_id)
  order by p.last_at limit $2),
  links as (delete from analytics.pseudonyms p using old where p.subject_id = old.person_id)
  delete from analytics.people p using old where p.person_id = old.person_id returning 1`;

export const PURGE_VENDORS_SQL = `with idle as (
  select distinct p.subject_id from analytics.pseudonyms p where p.kind = 'vendor'
  and not exists (select 1 from analytics.orders o where o.vendor_id = p.subject_id) limit $1)
  delete from analytics.pseudonyms p using idle where p.subject_id = idle.subject_id returning 1`;

export const PURGE_ERASED_SQL = `with old as (
  select key_version, hash from analytics.pseudonyms where erased_at < $1
  order by erased_at limit $2)
  delete from analytics.pseudonyms p using old
  where p.key_version = old.key_version and p.hash = old.hash returning 1`;
