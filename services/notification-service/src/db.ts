import { postgresOutbox, postgresProcessed } from "@heydovo/sdk";
import type { SqlDb, SqlTx } from "@heydovo/sdk";
import { Client } from "pg";
import { z } from "zod";

import type {
  Actor,
  AlertRow,
  LogRow,
  PreferenceRow,
  PushSubscriptionRow,
  Store,
  Tx,
} from "./store";

/**
 * The one data module of notification-service (docs/SECURITY.md, Platform; docs/RLS_POLICIES.md):
 * every query runs inside `withActor`, one short transaction with the actor set
 * transaction-locally, so a pooled Hyperdrive connection never carries it over. Parameterised
 * single statements only (D-059); rows are checked with zod before they are used.
 * infra/db/tests/44_notify.sql runs every statement below verbatim as svc_notify_app
 * (test/db.test.ts keeps the texts equal).
 */

export interface Queryable {
  query(text: string, values: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
}

export interface Connection extends Queryable {
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

export const SET_ACTOR_SQL = `select set_config('app.actor_kind', $1, true),
  set_config('app.vendor_id', $2, true)`;

/** The context values of an actor; an unset one is the empty string (reads as NULL). */
export const contextOf = (actor: Actor): string[] =>
  actor.kind === "vendor" ? ["vendor", actor.vendorId] : ["system", ""];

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
    // pg-cloudflare reports its socket's close after `end()` as a client 'error'; with no listener
    // that is an unhandled rejection in the isolate (found by test/integration). A failure during
    // a query still rejects that query.
    client.on("error", () => undefined);
    await client.connect();
    return {
      query: async (text, values) => client.query(text, [...values]),
      end: () => client.end(),
    };
  };
}

// --- Statements ----------------------------------------------------------------------------------

export const KEY_LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended($1, 0))";

const LOG_COLUMNS = `id, recipient_type, recipient_id, channel, template_key, status, provider_id,
  idempotency_key, request_hash, created_at`;
export const LOG_BY_KEY_SQL = `select ${LOG_COLUMNS} from notify.notification_log
  where idempotency_key = $1`;
export const LOG_INSERT_SQL = `insert into notify.notification_log (${LOG_COLUMNS})
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`;
export const LOG_SENT_SQL = `update notify.notification_log set status = 'sent', provider_id = $2
  where idempotency_key = $1`;
export const LOG_DROP_CLAIM_SQL = `delete from notify.notification_log
  where idempotency_key = $1 and status = 'sending'`;

const ALERT_COLUMNS = `order_id, ref, location_id, event_id, accept_deadline, remind_at,
  reminded_at, settled_at, vendor_id, fulfilment, ready_prompted_at`;
export const ALERT_INSERT_SQL = `insert into notify.vendor_alerts (${ALERT_COLUMNS})
  values ($1, $2, $3, $4, $5, $6, null, null, $7, $8, null) on conflict (order_id) do nothing`;
export const ALERT_SETTLE_SQL = `update notify.vendor_alerts set settled_at = $2
  where order_id = $1 and settled_at is null`;
export const ALERTS_DUE_SQL = `select ${ALERT_COLUMNS} from notify.vendor_alerts
  where settled_at is null and reminded_at is null and remind_at <= $1 and accept_deadline > $1
  order by remind_at, order_id limit 50`;
export const ALERT_REMINDED_SQL = `update notify.vendor_alerts set reminded_at = $2
  where order_id = $1`;
export const ALERT_FOR_SQL = `select ${ALERT_COLUMNS} from notify.vendor_alerts where order_id = $1`;
export const ALERT_READY_PROMPTED_SQL = `update notify.vendor_alerts set ready_prompted_at = $2
  where order_id = $1 and ready_prompted_at is null returning order_id`;

const PUSH_COLUMNS = "id, vendor_id, staff_id, endpoint, p256dh, auth, created_at";
export const PUSH_SAVE_SQL = `insert into notify.push_subscriptions (${PUSH_COLUMNS})
  values ($1, $2, $3, $4, $5, $6, $7)
  on conflict (endpoint) do update set vendor_id = excluded.vendor_id,
  staff_id = excluded.staff_id, p256dh = excluded.p256dh, auth = excluded.auth,
  created_at = excluded.created_at`;
export const PUSH_KEEP_NEWEST_SQL = `delete from notify.push_subscriptions where staff_id = $1
  and id not in (select id from notify.push_subscriptions where staff_id = $1
  order by created_at desc, id desc limit 10)`;
export const PUSH_DELETE_SQL = `delete from notify.push_subscriptions
  where staff_id = $1 and endpoint = $2 returning id`;
export const PUSH_TARGETS_SQL = `select ${PUSH_COLUMNS} from notify.push_subscriptions s
  where s.staff_id = any($1::uuid[]) and not exists (select 1 from notify.preferences p
  where p.staff_id = s.staff_id and p.channel = 'push' and p.kind = $2 and not p.enabled)
  order by s.staff_id, s.created_at limit 200`;
export const PUSH_FORGET_SQL = "delete from notify.push_subscriptions where id = $1";

const PREF_COLUMNS = "vendor_id, staff_id, channel, kind, enabled, changed_at";
export const PREFS_SQL = `select ${PREF_COLUMNS} from notify.preferences where staff_id = $1`;
export const PREF_SET_SQL = `insert into notify.preferences (${PREF_COLUMNS})
  values ($1, $2, $3, $4, $5, $6)
  on conflict (staff_id, channel, kind) do update set enabled = excluded.enabled,
  changed_at = excluded.changed_at`;

export const SUPPRESS_SQL = `insert into notify.email_suppressions
  (key_version, address_hash, reason, reported_at) values ($1, $2, $3, $4)
  on conflict (key_version, address_hash) do nothing`;
export const SUPPRESSED_SQL = `select reason from notify.email_suppressions
  where key_version = $1 and address_hash = $2`;

export const CONSENT_SQL = "select granted from notify.marketing_consents where user_id = $1";
export const CONSENT_SAVE_SQL = `insert into notify.marketing_consents (user_id, granted, changed_at)
  values ($1, $2, $3)
  on conflict (user_id) do update set granted = excluded.granted, changed_at = excluded.changed_at
  where notify.marketing_consents.changed_at <= excluded.changed_at`;

export const TOMBSTONE_ADD_SQL = `insert into notify.tombstones (kind, ref_id, closed_at)
  values ($1, $2, $3) on conflict (kind, ref_id) do nothing`;
export const TOMBSTONE_SQL = `select kind from notify.tombstones where kind = $1 and ref_id = $2`;
export const ORDER_KNOWN_SQL = `select
  exists (select 1 from notify.vendor_alerts where order_id = $1)
  or exists (select 1 from notify.tombstones where kind = 'order' and ref_id = $1) as known`;

export const ERASE_LOG_SQL = `delete from notify.notification_log
  where recipient_type = 'user' and recipient_id = $1`;
export const ERASE_CONSENT_SQL = "delete from notify.marketing_consents where user_id = $1";
export const PURGE_LOG_SQL = `delete from notify.notification_log where created_at < $1
  returning id`;
export const PURGE_ALERTS_SQL = "delete from notify.vendor_alerts where accept_deadline < $1";
export const PURGE_TOMBSTONES_SQL = "delete from notify.tombstones where closed_at < $1";

// --- Rows ----------------------------------------------------------------------------------------

const date = z.coerce.date();
// null first: z.coerce.date() would turn a SQL null into 1970-01-01.
const optional = <T extends z.ZodType>(schema: T) =>
  z
    .union([z.null(), schema])
    .transform((value) => (value === null ? undefined : (value as z.output<T>)));

const LogRecord = z
  .object({
    id: z.uuid(),
    recipient_type: z.enum(["user", "vendor_staff"]),
    recipient_id: z.uuid(),
    channel: z.enum(["text", "email", "push"]),
    template_key: z.string(),
    status: z.enum(["sending", "sent", "queued"]),
    provider_id: optional(z.string()),
    idempotency_key: optional(z.string()),
    request_hash: optional(z.string()),
    created_at: date,
  })
  .transform((r): LogRow => ({
    id: r.id,
    recipientType: r.recipient_type,
    recipientId: r.recipient_id,
    channel: r.channel,
    templateKey: r.template_key,
    status: r.status,
    providerId: r.provider_id,
    idempotencyKey: r.idempotency_key,
    requestHash: r.request_hash,
    createdAt: r.created_at,
  }));

const AlertRecord = z
  .object({
    order_id: z.uuid(),
    ref: z.string(),
    location_id: z.uuid(),
    event_id: z.uuid(),
    accept_deadline: date,
    remind_at: date,
    reminded_at: optional(date),
    settled_at: optional(date),
    vendor_id: z.uuid(),
    fulfilment: z.enum(["delivery", "pickup"]),
    ready_prompted_at: optional(date),
  })
  .transform((r): AlertRow => ({
    orderId: r.order_id,
    ref: r.ref,
    locationId: r.location_id,
    eventId: r.event_id,
    acceptDeadline: r.accept_deadline,
    remindAt: r.remind_at,
    remindedAt: r.reminded_at,
    settledAt: r.settled_at,
    vendorId: r.vendor_id,
    fulfilment: r.fulfilment,
    readyPromptedAt: r.ready_prompted_at,
  }));

const PushRecord = z
  .object({
    id: z.uuid(),
    vendor_id: z.uuid(),
    staff_id: z.uuid(),
    endpoint: z.string(),
    p256dh: z.string(),
    auth: z.string(),
    created_at: date,
  })
  .transform((r): PushSubscriptionRow => ({
    id: r.id,
    vendorId: r.vendor_id,
    staffId: r.staff_id,
    endpoint: r.endpoint,
    p256dh: r.p256dh,
    auth: r.auth,
    createdAt: r.created_at,
  }));

const PrefRecord = z
  .object({
    vendor_id: z.uuid(),
    staff_id: z.uuid(),
    channel: z.literal("push"),
    kind: z.enum(["new_order", "security", "payout", "document"]),
    enabled: z.boolean(),
    changed_at: date,
  })
  .transform((r): PreferenceRow => ({
    vendorId: r.vendor_id,
    staffId: r.staff_id,
    channel: r.channel,
    kind: r.kind,
    enabled: r.enabled,
    changedAt: r.changed_at,
  }));

export function postgresTx(db: Queryable): Tx {
  const rows = async (text: string, values: readonly unknown[]) =>
    (await db.query(text, values)).rows;
  const sql: SqlTx = {
    query: async (text, params = []) =>
      (await db.query(text, params)).rows as Record<string, unknown>[],
  };
  const outbox = postgresOutbox("notify");
  const processed = postgresProcessed("notify");
  return {
    async lockKey(key) {
      await rows(KEY_LOCK_SQL, [key]);
    },
    async logByKey(key) {
      const [row] = await rows(LOG_BY_KEY_SQL, [key]);
      return row === undefined ? undefined : LogRecord.parse(row);
    },
    async insertLog(r) {
      await rows(LOG_INSERT_SQL, [
        r.id,
        r.recipientType,
        r.recipientId,
        r.channel,
        r.templateKey,
        r.status,
        r.providerId ?? null,
        r.idempotencyKey ?? null,
        r.requestHash ?? null,
        r.createdAt.toISOString(),
      ]);
    },
    async markSent(key, providerId) {
      await rows(LOG_SENT_SQL, [key, providerId]);
    },
    async dropClaim(key) {
      await rows(LOG_DROP_CLAIM_SQL, [key]);
    },

    writeEvent: (envelope) => outbox.insert(sql, envelope),
    recordEvent: (eventId) => processed.recordOnce(sql, eventId),
    pruneProcessed: (olderThanMs) => processed.prune(sql, olderThanMs),

    async insertAlert(a) {
      await rows(ALERT_INSERT_SQL, [
        a.orderId,
        a.ref,
        a.locationId,
        a.eventId,
        a.acceptDeadline.toISOString(),
        a.remindAt.toISOString(),
        a.vendorId,
        a.fulfilment,
      ]);
    },
    async settleAlert(orderId, at) {
      await rows(ALERT_SETTLE_SQL, [orderId, at.toISOString()]);
    },
    dueAlerts: async (now) =>
      (await rows(ALERTS_DUE_SQL, [now.toISOString()])).map((r) => AlertRecord.parse(r)),
    async markReminded(orderId, at) {
      await rows(ALERT_REMINDED_SQL, [orderId, at.toISOString()]);
    },
    async alertFor(orderId) {
      const [row] = await rows(ALERT_FOR_SQL, [orderId]);
      return row === undefined ? undefined : AlertRecord.parse(row);
    },
    markReadyPrompted: async (orderId, at) =>
      (await rows(ALERT_READY_PROMPTED_SQL, [orderId, at.toISOString()])).length === 1,

    async savePushSubscription(p) {
      await rows(PUSH_SAVE_SQL, [
        p.id,
        p.vendorId,
        p.staffId,
        p.endpoint,
        p.p256dh,
        p.auth,
        p.createdAt.toISOString(),
      ]);
      await rows(PUSH_KEEP_NEWEST_SQL, [p.staffId]);
    },
    deletePushSubscription: async (staffId, endpoint) =>
      (await rows(PUSH_DELETE_SQL, [staffId, endpoint])).length > 0,
    pushTargets: async (staffIds, kind) =>
      (await rows(PUSH_TARGETS_SQL, [staffIds, kind])).map((r) => PushRecord.parse(r)),
    async forgetPushSubscription(id) {
      await rows(PUSH_FORGET_SQL, [id]);
    },
    preferences: async (staffId) =>
      (await rows(PREFS_SQL, [staffId])).map((r) => PrefRecord.parse(r)),
    async setPreference(p) {
      await rows(PREF_SET_SQL, [
        p.vendorId,
        p.staffId,
        p.channel,
        p.kind,
        p.enabled,
        p.changedAt.toISOString(),
      ]);
    },

    async suppress(keyVersion, addressHash, reason, at) {
      await rows(SUPPRESS_SQL, [keyVersion, addressHash, reason, at.toISOString()]);
    },
    isSuppressed: async (keyVersion, addressHash) =>
      (await rows(SUPPRESSED_SQL, [keyVersion, addressHash])).length > 0,

    async marketingConsent(userId) {
      const [row] = await rows(CONSENT_SQL, [userId]);
      return row === undefined ? undefined : z.object({ granted: z.boolean() }).parse(row).granted;
    },
    async saveMarketingConsent(userId, granted, at) {
      await rows(CONSENT_SAVE_SQL, [userId, granted, at.toISOString()]);
    },

    async addTombstone(kind, id, at) {
      await rows(TOMBSTONE_ADD_SQL, [kind, id, at.toISOString()]);
    },
    hasTombstone: async (kind, id) => (await rows(TOMBSTONE_SQL, [kind, id])).length === 1,
    async orderKnown(orderId) {
      const [row] = await rows(ORDER_KNOWN_SQL, [orderId]);
      return z.object({ known: z.boolean() }).parse(row).known;
    },

    async eraseUser(userId) {
      await rows(ERASE_LOG_SQL, [userId]);
      await rows(ERASE_CONSENT_SQL, [userId]);
    },
    async purge(before) {
      const purged = (await rows(PURGE_LOG_SQL, [before.toISOString()])).length;
      await rows(PURGE_ALERTS_SQL, [before.toISOString()]);
      await rows(PURGE_TOMBSTONES_SQL, [before.toISOString()]);
      return purged;
    },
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
