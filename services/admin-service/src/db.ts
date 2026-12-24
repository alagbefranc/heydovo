import type { ReviewItemKind } from "@heydovo/contracts";
import { Actor as OpenedBy, ReviewItemKind as Kind } from "@heydovo/contracts";
import { postgresOutbox, postgresProcessed } from "@heydovo/sdk";
import type { SqlTx } from "@heydovo/sdk";
import { Client } from "pg";
import { z } from "zod";

import { FlagRules } from "./flags";
import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type { Actor, Ending, FlagRow, ItemRow, SettingRow, Store, Tx } from "./store";

/**
 * The one data module of admin-service (docs/SECURITY.md, Platform; docs/RLS_POLICIES.md): every
 * query runs inside `withActor`, one short transaction with the actor set transaction-locally, so
 * a pooled Hyperdrive connection never carries it over. Parameterised single statements only
 * (D-059); rows are checked with zod before they are used. infra/db/tests/48_admin.sql runs every
 * statement below verbatim as svc_admin_app (test/db.test.ts keeps the texts equal).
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

/**
 * The six context values `SET_ACTOR_SQL` sets, empty when they do not apply. A staff member's own
 * id is set as `app.user_id`: the policies tie every row that names who changed it to the caller.
 */
export const actorValues = (actor: Actor): string[] => [
  actor.kind,
  actor.kind === "staff" ? actor.id : "",
  "",
  "",
  "",
  actor.kind === "staff" ? actor.role : "",
];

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
      await connection.query(SET_ACTOR_SQL, actorValues(actor));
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
 * `error` event (with no listener, an unhandled rejection in the Worker): quiet once ended. Before
 * that, a connection-level error is logged at warn with its SQLSTATE and type only, never its
 * message (it can carry a host, a role or a statement). A failure during a query still rejects
 * that query.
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

const ITEM_COLUMNS = `id, kind, subject_type, subject_id, opened_by, reason, status, assignee_id,
  sla_due_at, resolution, resolved_by, created_at, resolved_at`;

export const ITEM_INSERT_SQL = `insert into admin.review_items (id, kind, subject_type, subject_id,
  opened_by, alarm, reason, sla_due_at, evidence_due_at, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`;
export const ITEM_UNRESOLVED_SQL = `select id from admin.review_items
  where kind = $1 and subject_type = $2 and subject_id = $3 and alarm = $4
    and status <> 'resolved' limit 1`;
/** The newest note first, so a long history never hides it (the contract takes 500 characters). */
export const ITEM_NOTE_SQL = `update admin.review_items set reason = left($5 || ' ' || reason, 500)
  where kind = $1 and subject_type = $2 and subject_id = $3 and ($4::text is null or alarm = $4)
    and status <> 'resolved' returning id`;
export const CHARGEBACK_SQL = `select ${ITEM_COLUMNS}, evidence_due_at from admin.review_items
  where kind = 'chargeback' and subject_type = 'chargeback_case' and subject_id = $1
  order by created_at desc, id desc limit 1 for update`;
/** A new deadline counts from the start: the old one's report is forgotten. */
export const CHARGEBACK_MOVE_SQL = `update admin.review_items set sla_due_at = $2, evidence_due_at = $3,
  reason = $4, sla_reported_at = null where id = $1`;
export const CHARGEBACK_CLOSE_SQL = `update admin.review_items set status = 'resolved', resolution = $2,
  resolved_at = $3 where id = $1 returning ${ITEM_COLUMNS}`;
export const ITEM_LOCK_SQL = `select ${ITEM_COLUMNS} from admin.review_items where id = $1 for update`;
/** The queue, soonest deadline first. $1 the kinds, $2 a status, $3 whose, $4 the caller, $5 and $6 the last item seen. */
export const ITEMS_SQL = `select ${ITEM_COLUMNS} from admin.review_items
  where kind = any($1::text[]) and ($2::text is null or status = $2)
    and ($3::text = 'anyone' or ($3 = 'me' and assignee_id = $4::uuid)
      or ($3 = 'none' and assignee_id is null))
    and ($5::timestamptz is null or (sla_due_at, id) > ($5::timestamptz, $6::uuid))
  order by sla_due_at, id limit $7`;
export const ITEM_ASSIGN_SQL = `update admin.review_items set status = 'in_review', assignee_id = $2
  where id = $1 returning ${ITEM_COLUMNS}`;
export const ITEM_RESOLVE_SQL = `update admin.review_items set status = 'resolved', resolution = $2,
  resolved_by = $3, resolved_at = $4, assignee_id = coalesce(assignee_id, $3::uuid)
  where id = $1 returning ${ITEM_COLUMNS}`;
export const ITEMS_OVERDUE_SQL = `update admin.review_items set sla_reported_at = $1
  where id in (select id from admin.review_items
    where status <> 'resolved' and sla_due_at < $1
      and (sla_reported_at is null or sla_reported_at <= $1::timestamptz - interval '24 hours'
        or (sla_reported_at < date_trunc('day', evidence_due_at, 'America/Toronto')
          and date_trunc('day', evidence_due_at, 'America/Toronto') <= $1))
    order by sla_due_at limit $2 for update skip locked)
  returning id, kind,
    coalesce(date_trunc('day', evidence_due_at, 'America/Toronto') <= $1, false) as evidence_due`;

export const ENDING_INSERT_SQL = `insert into admin.endings (topic, subject_id, ended_at, outcome)
  values ($1, $2, $3, $4) on conflict do nothing`;
/** Strictly after: a turn that ends one handoff and asks for the next stamps both the same millisecond. */
export const ENDING_SQL = `select topic, subject_id, ended_at, outcome from admin.endings
  where topic = $1 and subject_id = $2 and ended_at > $3 order by ended_at limit 1`;
export const ENDINGS_PURGE_SQL = "delete from admin.endings where created_at < $1 returning topic";

/**
 * Asked again under the same id, it is the same request, waiting from the later moment and for its
 * reason: an ending in between no longer ends it. The caller then looks for one after it.
 */
export const SESSION_INSERT_SQL = `insert into admin.takeover_sessions (id, conversation_id, user_id,
  reason, requested_at) values ($1, $2, $3, $4, $5)
  on conflict (id) do update set requested_at = excluded.requested_at,
    reason = excluded.reason, ended_at = null, end_reason = null
  where takeover_sessions.requested_at < excluded.requested_at`;
/** Strictly before, as ENDING_SQL is strictly after. */
export const SESSIONS_END_SQL = `update admin.takeover_sessions set ended_at = $2, end_reason = $3
  where conversation_id = $1 and ended_at is null and requested_at < $2 returning id`;

export const SETTINGS_SQL = `select key, value, version, updated_by, updated_at from admin.settings
  order by key`;
export const SETTING_SAVE_SQL = `insert into admin.settings (key, value, version, updated_by, updated_at)
  values ($1, $2, 1, $3, $4)
  on conflict (key) do update set value = excluded.value, version = settings.version + 1,
    updated_by = excluded.updated_by, updated_at = excluded.updated_at
  returning version`;
export const FLAGS_SQL = `select key, enabled, rules, version, updated_by, updated_at
  from admin.feature_flags order by key`;
export const FLAG_SAVE_SQL = `insert into admin.feature_flags (key, enabled, rules, version, updated_by,
  updated_at) values ($1, $2, $3, 1, $4, $5)
  on conflict (key) do update set enabled = excluded.enabled, rules = excluded.rules,
    version = feature_flags.version + 1, updated_by = excluded.updated_by,
    updated_at = excluded.updated_at
  returning version`;

export const AUDIT_INSERT_SQL = `insert into admin.audit_log (id, actor_kind, actor_id, action,
  target_type, target_id, before, after, correlation_id, at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`;

export const LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended($1, 0))";
export const KEYED_SQL = `select request_hash, response from admin.idempotency
  where staff_id = $1 and method = $2 and idempotency_key = $3`;
export const KEYED_INSERT_SQL = `insert into admin.idempotency (staff_id, method, idempotency_key,
  request_hash, response) values ($1, $2, $3, $4, $5)`;
export const KEYED_PURGE_SQL =
  "delete from admin.idempotency where created_at < $1 returning method";

export const AUDIT_SAVEPOINT = "savepoint audit_as_system";
export const AUDIT_RELEASE = "release savepoint audit_as_system";
export const AUDIT_ROLLBACK = "rollback to savepoint audit_as_system";

// --- Rows ----------------------------------------------------------------------------------------

const Time = z
  .union([z.date(), z.string()])
  .transform((value) => new Date(value))
  .refine((date) => !Number.isNaN(date.getTime()));
const Opt = <T extends z.ZodType>(schema: T) =>
  schema.nullable().transform((value) => value ?? undefined);

const ItemColumns = z.object({
  id: z.uuid(),
  kind: Kind,
  subject_type: z.enum(["user", "staff_phone", "vendor", "order", "booking", "chargeback_case"]),
  subject_id: z.string(),
  opened_by: OpenedBy,
  reason: z.string(),
  status: z.enum(["open", "in_review", "resolved"]),
  assignee_id: Opt(z.uuid()),
  sla_due_at: Time,
  resolution: Opt(z.string()),
  resolved_by: Opt(z.uuid()),
  created_at: Time,
  resolved_at: Opt(Time),
});
const itemOf = (r: z.output<typeof ItemColumns>): ItemRow => ({
  id: r.id,
  kind: r.kind,
  subjectType: r.subject_type,
  subjectId: r.subject_id,
  openedBy: r.opened_by,
  reason: r.reason,
  status: r.status,
  assigneeId: r.assignee_id,
  slaDueAt: r.sla_due_at,
  resolution: r.resolution,
  resolvedBy: r.resolved_by,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at,
});
const ItemRecord = ItemColumns.transform(itemOf);
const ChargebackRecord = ItemColumns.extend({ evidence_due_at: Time }).transform((r) => ({
  ...itemOf(r),
  evidenceDueAt: r.evidence_due_at,
}));

const Versioned = { version: z.int(), updated_by: z.uuid(), updated_at: Time };
const SettingRecord = z
  .object({ key: z.string(), value: z.unknown(), ...Versioned })
  .transform((r): SettingRow => ({
    key: r.key,
    value: r.value,
    version: r.version,
    updatedBy: r.updated_by,
    updatedAt: r.updated_at,
  }));
const FlagRecord = z
  .object({ key: z.string(), enabled: z.boolean(), rules: FlagRules, ...Versioned })
  .transform((r): FlagRow => ({
    key: r.key,
    enabled: r.enabled,
    rules: r.rules,
    version: r.version,
    updatedBy: r.updated_by,
    updatedAt: r.updated_at,
  }));
const VersionRecord = z.object({ version: z.int() });
const IdRecord = z.object({ id: z.uuid() });
const OverdueRecord = z
  .object({ id: z.uuid(), kind: z.string(), evidence_due: z.boolean() })
  .transform((r) => ({ id: r.id, kind: r.kind, evidenceDue: r.evidence_due }));
const EndingRecord = z
  .object({ topic: z.string(), subject_id: z.string(), ended_at: Time, outcome: z.string() })
  .transform((r): Ending => ({
    topic: r.topic,
    subjectId: r.subject_id,
    endedAt: r.ended_at,
    outcome: r.outcome,
  }));
const KeyedRecord = z
  .object({ request_hash: z.string(), response: z.unknown() })
  .transform((r) => ({ requestHash: r.request_hash, response: r.response }));

// --- The store -----------------------------------------------------------------------------------

const outbox = postgresOutbox("admin");
const processed = postgresProcessed("admin");

/** A jsonb parameter: null stays SQL NULL ("nothing recorded"), anything else is JSON text. */
const json = (value: unknown): string | null =>
  value === undefined ? null : JSON.stringify(value);

export function postgresTx(db: Queryable, actor: Actor): Tx {
  const rows = async (text: string, values: readonly unknown[]) =>
    (await db.query(text, values)).rows;
  const many = async <T>(schema: z.ZodType<T>, text: string, values: readonly unknown[]) =>
    (await rows(text, values)).map((row) => schema.parse(row));
  const one = async <T>(schema: z.ZodType<T>, text: string, values: readonly unknown[]) => {
    const [row] = await rows(text, values);
    return row === undefined ? undefined : schema.parse(row);
  };
  /** A write that must give its row back (it was locked, or is written whole). */
  const written = async <T>(schema: z.ZodType<T>, text: string, values: readonly unknown[]) => {
    const row = await one(schema, text, values);
    if (row === undefined) throw new Error("the write changed nothing");
    return row;
  };
  const sql: SqlTx = {
    query: async (text, params = []) =>
      (await db.query(text, params)).rows as Record<string, unknown>[],
  };
  /**
   * The audit log takes lines from `system` alone (docs/RLS_POLICIES.md). Inside a staff member's
   * own transaction its one statement runs as `system` in a savepoint, so the line commits with the
   * change or not at all: the staff member is set back before the savepoint is released, and an
   * error rolls the savepoint back, which puts them back with it. Nothing else ever runs as system
   * there, and `app.user_id` stays theirs, so the database takes no line in another's name.
   * A second use of D-127's exception, for admin.audit_log only (owner, 2026-12-23).
   */
  const asSystem = async (work: () => Promise<unknown>): Promise<void> => {
    if (actor.kind === "system") {
      await work();
      return;
    }
    await rows(AUDIT_SAVEPOINT, []);
    try {
      await rows(SET_ACTOR_SQL, ["system", actor.id, "", "", "", ""]);
      await work();
      await rows(SET_ACTOR_SQL, actorValues(actor));
    } catch (error) {
      await rows(AUDIT_ROLLBACK, []);
      throw error;
    }
    await rows(AUDIT_RELEASE, []);
  };
  return {
    async lock(scope, key) {
      await rows(LOCK_SQL, [`${scope}:${key}`]);
    },

    async insertItem(item) {
      await rows(ITEM_INSERT_SQL, [
        item.id,
        item.kind,
        item.subjectType,
        item.subjectId,
        json(item.openedBy),
        item.alarm,
        item.reason,
        item.slaDueAt.toISOString(),
        item.evidenceDueAt?.toISOString() ?? null,
        item.createdAt.toISOString(),
      ]);
    },
    async unresolvedItem({ kind, subjectType, subjectId, alarm }) {
      return (await one(IdRecord, ITEM_UNRESOLVED_SQL, [kind, subjectType, subjectId, alarm]))?.id;
    },
    noteItems: async ({ kind, subjectType, subjectId, alarm }, note) =>
      (
        await many(IdRecord, ITEM_NOTE_SQL, [kind, subjectType, subjectId, alarm ?? null, note])
      ).map(({ id }) => id),
    chargebackItem: (caseId) => one(ChargebackRecord, CHARGEBACK_SQL, [caseId]),
    async moveDeadline(id, { slaDueAt, evidenceDueAt, reason }) {
      await rows(CHARGEBACK_MOVE_SQL, [
        id,
        slaDueAt.toISOString(),
        evidenceDueAt.toISOString(),
        reason,
      ]);
    },
    closeChargeback: (id, { resolution, at }) =>
      written(ItemRecord, CHARGEBACK_CLOSE_SQL, [id, resolution, at.toISOString()]),
    itemForUpdate: (id) => one(ItemRecord, ITEM_LOCK_SQL, [id]),
    items: ({ kinds, status, assignee, staffId, after, limit }) =>
      many(ItemRecord, ITEMS_SQL, [
        [...kinds] satisfies ReviewItemKind[],
        status ?? null,
        assignee,
        staffId,
        after?.slaDueAt.toISOString() ?? null,
        after?.id ?? null,
        limit,
      ]),
    assignItem: (id, assigneeId) => written(ItemRecord, ITEM_ASSIGN_SQL, [id, assigneeId]),
    resolveItem: (id, { resolution, resolvedBy, resolvedAt }) =>
      written(ItemRecord, ITEM_RESOLVE_SQL, [id, resolution, resolvedBy, resolvedAt.toISOString()]),
    takeOverdue: (now, limit) => many(OverdueRecord, ITEMS_OVERDUE_SQL, [now.toISOString(), limit]),

    async rememberEnding({ topic, subjectId, endedAt, outcome }) {
      await rows(ENDING_INSERT_SQL, [topic, subjectId, endedAt.toISOString(), outcome]);
    },
    endingAfter: (topic, subjectId, since) =>
      one(EndingRecord, ENDING_SQL, [topic, subjectId, since.toISOString()]),
    purgeEndings: async (before) => (await rows(ENDINGS_PURGE_SQL, [before.toISOString()])).length,

    async insertSession({ id, conversationId, userId, reason, requestedAt }) {
      await rows(SESSION_INSERT_SQL, [
        id,
        conversationId,
        userId,
        reason,
        requestedAt.toISOString(),
      ]);
    },
    endSessions: async (conversationId, at, reason) =>
      (await rows(SESSIONS_END_SQL, [conversationId, at.toISOString(), reason])).length,

    settings: () => many(SettingRecord, SETTINGS_SQL, []),
    saveSetting: async ({ key, value, updatedBy, updatedAt }) =>
      (
        await written(VersionRecord, SETTING_SAVE_SQL, [
          key,
          json(value),
          updatedBy,
          updatedAt.toISOString(),
        ])
      ).version,
    flags: () => many(FlagRecord, FLAGS_SQL, []),
    saveFlag: async ({ key, enabled, rules, updatedBy, updatedAt }) =>
      (
        await written(VersionRecord, FLAG_SAVE_SQL, [
          key,
          enabled,
          json(rules),
          updatedBy,
          updatedAt.toISOString(),
        ])
      ).version,

    audit: (entry) =>
      asSystem(() =>
        rows(AUDIT_INSERT_SQL, [
          uuidv7(entry.at.getTime()),
          entry.actor.kind,
          entry.actor.id ?? null,
          entry.action,
          entry.targetType,
          entry.targetId,
          json(entry.before),
          json(entry.after),
          entry.correlationId,
          entry.at.toISOString(),
        ]),
      ),

    keyed: (staffId, method, key) => one(KeyedRecord, KEYED_SQL, [staffId, method, key]),
    async putKeyed(staffId, method, key, { requestHash, response }) {
      try {
        await rows(KEYED_INSERT_SQL, [staffId, method, key, requestHash, JSON.stringify(response)]);
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === "23505") {
          throw refuse("IDEMPOTENCY_KEY_REUSED");
        }
        throw error;
      }
    },
    purgeKeyed: async (before) => (await rows(KEYED_PURGE_SQL, [before.toISOString()])).length,

    writeEvent: (envelope) => outbox.insert(sql, envelope),
    recordEvent: (eventId) => processed.recordOnce(sql, eventId),
    pruneEvents: (olderThanMs) => processed.prune(sql, olderThanMs),
  };
}

export function postgresStore(connect: Connect): Store {
  return {
    tx: (actor, work, access = "read") =>
      withActor(connect, actor, (db) => work(postgresTx(db, actor)), access),
  };
}
