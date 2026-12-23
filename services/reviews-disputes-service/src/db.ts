import { postgresOutbox, postgresProcessed } from "@heydovo/sdk";
import type { SqlTx } from "@heydovo/sdk";
import { Client } from "pg";
import { z } from "zod";

import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type {
  Actor,
  ChargebackRow,
  DisputeRow,
  MessageRow,
  RefRow,
  ReviewRow,
  Store,
  Tx,
} from "./store";

/**
 * The one data module of reviews-disputes-service (docs/SECURITY.md, Platform;
 * docs/RLS_POLICIES.md): every query runs inside `withActor`, one short transaction with the actor
 * set transaction-locally, so a pooled Hyperdrive connection never carries it over. Parameterised
 * single statements only (D-059); rows are checked with zod before they are used.
 * infra/db/tests/30_reviews.sql runs every statement below verbatim as svc_reviews_app
 * (test/db.test.ts keeps the texts equal).
 */

export interface Queryable {
  /** `limitMs`: how long this statement may take, when not the connection's own limit. */
  query(
    text: string,
    values: readonly unknown[],
    limitMs?: number,
  ): Promise<{ rows: readonly unknown[] }>;
}

export interface Connection extends Queryable {
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

export const SET_ACTOR_SQL = `select set_config('app.actor_kind', $1, true),
  set_config('app.user_id', $2, true), set_config('app.vendor_id', $3, true),
  set_config('app.vendor_role', $4, true), set_config('app.vendor_status', $5, true),
  set_config('app.staff_role', $6, true)`;

/** The six context values `SET_ACTOR_SQL` sets, empty when they do not apply. */
export function actorValues(actor: Actor): string[] {
  switch (actor.kind) {
    case "user":
      return ["user", actor.userId, "", "", "", ""];
    case "vendor":
      return ["vendor", "", actor.vendorId, actor.role, actor.status, ""];
    case "staff":
      return ["staff", "", "", "", "", actor.role];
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

/** How long a statement may take. */
const STATEMENT_MS = 5_000;
/**
 * How long a wait for a transaction lock may take: longer than a statement, since the holder may be
 * deleting files. Were it to fail first, a `chargeback.opened` could run out of retries and its hold
 * never be recorded. Under Hyperdrive's 60 seconds a statement.
 */
const LOCK_WAIT_MS = 30_000;

/** A Hyperdrive connection (one per call; Hyperdrive pools them), bounded in time. */
export function hyperdriveConnect(hyperdrive: Hyperdrive, log: Logger): Connect {
  return async () => {
    const client = new Client({
      connectionString: hyperdrive.connectionString,
      connectionTimeoutMillis: 5_000,
    });
    let ended = false;
    client.on(
      "error",
      clientErrorListener(log, () => ended),
    );
    await client.connect();
    return {
      query: async (text, values, limitMs = STATEMENT_MS) => {
        const statement = { text, values: [...values], query_timeout: limitMs };
        return client.query(statement);
      },
      end: () => {
        ended = true;
        return client.end();
      },
    };
  };
}

// --- Statements ----------------------------------------------------------------------------------

const REF_COLUMNS =
  "ref_type, ref_id, ref, user_id, vendor_id, fulfilled_at, completed_at, created_at";
export const REF_SQL = `select ${REF_COLUMNS} from reviews.refs where ref_type = $1 and ref_id = $2`;
export const REF_UPSERT_SQL = `insert into reviews.refs (ref_type, ref_id, ref, user_id, vendor_id,
  created_at) values ($1, $2, $3, $4, $5, $6) on conflict (ref_type, ref_id) do nothing`;
export const REF_MARK_SQL = `update reviews.refs set fulfilled_at = coalesce(fulfilled_at, $3),
  completed_at = coalesce(completed_at, $4) where ref_type = $1 and ref_id = $2`;

const REVIEW_COLUMNS = `id, ref_type, ref_id, ref, user_id, vendor_id, rating, text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at`;
export const REVIEW_BY_REF_SQL = `select ${REVIEW_COLUMNS} from reviews.reviews
  where ref_type = $1 and ref_id = $2`;
export const REVIEW_SQL = `select ${REVIEW_COLUMNS} from reviews.reviews where id = $1`;
export const REVIEW_LOCK_SQL = `select ${REVIEW_COLUMNS} from reviews.reviews where id = $1 for update`;
export const REVIEW_INSERT_SQL = `insert into reviews.reviews (id, ref_type, ref_id, ref, user_id,
  vendor_id, rating, text, lang, status, hidden_by, hidden_reason, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`;
export const REVIEW_SAVE_SQL = `update reviews.reviews set status = $2, hidden_by = $3,
  hidden_reason = $4, vendor_reply = $5, vendor_reply_held = $6, vendor_replied_at = $7,
  replied_by = $8 where id = $1`;
// Newest first; $5/$6 the previous page's last (created_at, id); $2 the statuses (null: all).
// A held review's text never reaches the vendor: it may hold a phone number (docs/AUTH.md §7).
export const VENDOR_REVIEWS_SQL = `select id, ref_type, ref_id, ref, user_id, vendor_id, rating,
  case when status = 'hidden' then null else text end as text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews
  where vendor_id = $1 and ($2::text[] is null or status = any($2::text[]))
    and ($3::timestamptz is null or created_at >= $3)
    and ($4::timestamptz is null or created_at < $4)
    and ($5::timestamptz is null or (created_at, id) < ($5, $6::uuid))
  order by created_at desc, id desc limit $7`;

const DISPUTE_COLUMNS = `id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at`;
export const DISPUTE_BY_REF_SQL = `select ${DISPUTE_COLUMNS} from reviews.disputes
  where ref_type = $1 and ref_id = $2`;
export const DISPUTE_SQL = `select ${DISPUTE_COLUMNS} from reviews.disputes where id = $1`;
export const DISPUTE_LOCK_SQL = `select ${DISPUTE_COLUMNS} from reviews.disputes where id = $1 for update`;
export const DISPUTE_INSERT_SQL = `insert into reviews.disputes (id, ref_type, ref_id, user_id,
  vendor_id, reason, description, evidence_keys, status, vendor_due_at, sla_due_at, created_at,
  updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, $12, $12)`;
export const DISPUTE_SAVE_SQL = `update reviews.disputes set status = $2, outcome = $3,
  refund_cents = $4, liable = $5, resolved_by = $6, resolution_note = $7, approval_count = $8,
  vendor_lapsed_at = $9, sla_flagged_at = $10, updated_at = $11, resolved_at = $12 where id = $1`;
export const MESSAGE_INSERT_SQL = `insert into reviews.dispute_messages (id, dispute_id,
  author_type, author_id, text, evidence_keys, at) values ($1, $2, $3, $4, $5, $6::text[], $7)`;
export const MESSAGES_SQL = `select id, dispute_id, author_type, author_id, text, evidence_keys, at
  from reviews.dispute_messages where dispute_id = $1 order by at, id`;
export const VENDOR_LAPSED_SQL = `select ${DISPUTE_COLUMNS} from reviews.disputes
  where status = 'awaiting_vendor' and vendor_lapsed_at is null and vendor_due_at <= $1
  order by vendor_due_at limit 100 for update skip locked`;
export const SLA_OVERDUE_SQL = `select ${DISPUTE_COLUMNS} from reviews.disputes
  where status in ('open', 'awaiting_vendor', 'awaiting_customer') and sla_flagged_at is null
    and sla_due_at <= $1
  order by sla_due_at limit 100 for update skip locked`;
// $1 the 24-month cutoff (D-060); $2 the chargeback window's, for an erased customer's (§22).
export const EVIDENCE_DUE_SQL = `select ${DISPUTE_COLUMNS} from reviews.disputes d
  where d.resolved_at is not null and d.evidence_erased_at is null
    and (d.resolved_at < $1 or (d.user_id is null and d.resolved_at < $2))
    and not exists (select 1 from reviews.chargebacks c where c.closed_at is null
      and c.ref_type = d.ref_type and c.ref_id = d.ref_id)
  order by d.resolved_at limit 100`;
export const EVIDENCE_ERASED_SQL = `update reviews.disputes set evidence_keys = '{}',
  evidence_erased_at = $2 where id = any($1::uuid[])`;
export const MESSAGE_EVIDENCE_CLEAR_SQL = `update reviews.dispute_messages set evidence_keys = '{}'
  where dispute_id = any($1::uuid[]) and cardinality(evidence_keys) > 0`;
export const RETAINED_KEYS_SQL = `select key from reviews.evidence_retained
  where dispute_id = any($1::uuid[]) order by key`;
export const RETAINED_DROP_SQL =
  "delete from reviews.evidence_retained where dispute_id = any($1::uuid[])";

const CHARGEBACK_COLUMNS = `case_id, user_id, ref_type, ref_id, amount_cents, evidence_due_at,
  opened_at, closed_at, outcome`;
export const CHARGEBACK_SQL = `select ${CHARGEBACK_COLUMNS} from reviews.chargebacks where case_id = $1`;
export const CHARGEBACK_INSERT_SQL = `insert into reviews.chargebacks (case_id, user_id, ref_type,
  ref_id, amount_cents, evidence_due_at, opened_at) values ($1, $2, $3, $4, $5, $6, $7)
  on conflict (case_id) do nothing`;
export const CHARGEBACK_CLOSE_SQL = `update reviews.chargebacks set closed_at = $3, outcome = $2
  where case_id = $1 and closed_at is null`;

export const USER_HELD_SQL = `select (exists (select 1 from reviews.disputes where user_id = $1
    and status in ('open', 'awaiting_vendor', 'awaiting_customer'))
  or exists (select 1 from reviews.chargebacks where user_id = $1 and closed_at is null)) as held`;
export const USER_EVIDENCE_SQL = `select d.id, d.evidence_keys || coalesce((select array_agg(k)
    from reviews.dispute_messages m, unnest(m.evidence_keys) k where m.dispute_id = d.id),
    '{}') as keys
  from reviews.disputes d where d.user_id = $1 and d.evidence_erased_at is null
    and d.resolved_at < $2 order by d.id`;
export const ERASE_REVIEWS_SQL = `update reviews.reviews set user_id = null,
  text = case when status = 'hidden' then null else text end where user_id = $1`;
export const ERASE_REFS_SQL = "update reviews.refs set user_id = null where user_id = $1";
// The photos of the customer's messages still in the chargeback window, kept before the words go.
export const RETAIN_EVIDENCE_SQL = `insert into reviews.evidence_retained (key, dispute_id)
  select k, m.dispute_id from reviews.dispute_messages m
    join reviews.disputes d on d.id = m.dispute_id, unnest(m.evidence_keys) k
  where d.user_id = $1 and d.evidence_erased_at is null
  on conflict (key) do nothing`;
export const ERASE_MESSAGES_SQL = `delete from reviews.dispute_messages
  where dispute_id in (select id from reviews.disputes where user_id = $1)`;
export const ERASE_DISPUTES_SQL = `update reviews.disputes set user_id = null, description = null,
  resolution_note = null where user_id = $1`;
export const ERASE_CHARGEBACKS_SQL =
  "update reviews.chargebacks set user_id = null where user_id = $1";
export const ERASE_KEYED_SQL = "delete from reviews.idempotency where user_id = $1";
/** Its unpublished events naming the customer: by them (their actor id) or about them (userId). */
export const ERASE_OUTBOX_SQL = `delete from reviews.outbox
  where (envelope -> 'actor' ->> 'kind' = 'user' and envelope -> 'actor' ->> 'id' = $1)
    or envelope -> 'data' ->> 'userId' = $1`;
export const ERASURE_REQUEST_SQL = `insert into reviews.erasures (user_id, requested_at)
  values ($1, $2) on conflict (user_id) do nothing`;
export const ERASURE_COMPLETE_SQL = `update reviews.erasures set completed_at = $2
  where user_id = $1 and completed_at is null`;
export const USER_ERASED_SQL = `select exists (select 1 from reviews.erasures
  where user_id = $1 and completed_at is not null) as erased`;
export const ERASURES_PENDING_SQL = `select user_id from reviews.erasures
  where completed_at is null order by requested_at limit 100`;
export const KEYED_PURGE_SQL =
  "delete from reviews.idempotency where created_at < $1 returning method";

export const KEY_LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended($1, 0))";
export const KEYED_SQL = `select request_hash, response from reviews.idempotency
  where method = $1 and idempotency_key = $2`;
export const KEYED_INSERT_SQL = `insert into reviews.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method`;

// --- Rows ----------------------------------------------------------------------------------------

const Time = z
  .union([z.date(), z.string()])
  .transform((value) => new Date(value))
  .refine((date) => !Number.isNaN(date.getTime()));
const Opt = <T extends z.ZodType>(schema: T) =>
  schema.nullable().transform((value) => value ?? undefined);
const RefTypeCol = z.enum(["order", "booking"]);

const RefRecord = z
  .object({
    ref_type: RefTypeCol,
    ref_id: z.uuid(),
    ref: z.string(),
    user_id: Opt(z.uuid()),
    vendor_id: z.uuid(),
    fulfilled_at: Opt(Time),
    completed_at: Opt(Time),
    created_at: Time,
  })
  .transform((r): RefRow => ({
    refType: r.ref_type,
    refId: r.ref_id,
    ref: r.ref,
    userId: r.user_id,
    vendorId: r.vendor_id,
    fulfilledAt: r.fulfilled_at,
    completedAt: r.completed_at,
    createdAt: r.created_at,
  }));

const ReviewFields = {
  id: z.uuid(),
  ref_type: RefTypeCol,
  ref_id: z.uuid(),
  ref: z.string(),
  user_id: Opt(z.uuid()),
  vendor_id: z.uuid(),
  rating: z.coerce.number().int(),
  text: Opt(z.string()),
  lang: Opt(z.enum(["en", "fr"])),
  status: z.enum(["published", "hidden"]),
  hidden_by: Opt(z.enum(["moderation", "staff"])),
  hidden_reason: Opt(z.string()),
  vendor_reply: Opt(z.string()),
  vendor_reply_held: z.boolean(),
  vendor_replied_at: Opt(Time),
  replied_by: Opt(z.uuid()),
  created_at: Time,
};

type ReviewRecordIn = z.output<z.ZodObject<typeof ReviewFields>>;
const toReview = (r: ReviewRecordIn): ReviewRow => ({
  id: r.id,
  refType: r.ref_type,
  refId: r.ref_id,
  ref: r.ref,
  userId: r.user_id,
  vendorId: r.vendor_id,
  rating: r.rating,
  text: r.text,
  lang: r.lang,
  status: r.status,
  hiddenBy: r.hidden_by,
  hiddenReason: r.hidden_reason,
  vendorReply: r.vendor_reply,
  vendorReplyHeld: r.vendor_reply_held,
  vendorRepliedAt: r.vendor_replied_at,
  repliedBy: r.replied_by,
  createdAt: r.created_at,
});
const ReviewRecord = z.object(ReviewFields).transform(toReview);

const DisputeRecord = z
  .object({
    id: z.uuid(),
    ref_type: RefTypeCol,
    ref_id: z.uuid(),
    user_id: Opt(z.uuid()),
    vendor_id: z.uuid(),
    reason: z.enum([
      "missing",
      "wrong",
      "damaged",
      "spoiled",
      "not_delivered",
      "quality",
      "no_show",
      "other",
    ]),
    description: Opt(z.string()),
    evidence_keys: z.array(z.string()),
    status: z.enum(["open", "awaiting_vendor", "awaiting_customer", "resolved", "rejected"]),
    outcome: Opt(z.enum(["full_refund", "partial_refund", "replacement", "none"])),
    refund_cents: Opt(z.coerce.number().int()),
    liable: Opt(z.enum(["vendor", "courier", "platform"])),
    resolved_by: Opt(z.string()),
    resolution_note: Opt(z.string()),
    approval_count: Opt(z.coerce.number().int()),
    vendor_due_at: Time,
    sla_due_at: Time,
    vendor_lapsed_at: Opt(Time),
    sla_flagged_at: Opt(Time),
    created_at: Time,
    updated_at: Time,
    resolved_at: Opt(Time),
    evidence_erased_at: Opt(Time),
  })
  .transform((r): DisputeRow => ({
    id: r.id,
    refType: r.ref_type,
    refId: r.ref_id,
    userId: r.user_id,
    vendorId: r.vendor_id,
    reason: r.reason,
    description: r.description,
    evidenceKeys: r.evidence_keys,
    status: r.status,
    outcome: r.outcome,
    refundCents: r.refund_cents,
    liable: r.liable,
    resolvedBy: r.resolved_by,
    resolutionNote: r.resolution_note,
    approvalCount: r.approval_count,
    vendorDueAt: r.vendor_due_at,
    slaDueAt: r.sla_due_at,
    vendorLapsedAt: r.vendor_lapsed_at,
    slaFlaggedAt: r.sla_flagged_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedAt: r.resolved_at,
    evidenceErasedAt: r.evidence_erased_at,
  }));

const MessageRecord = z
  .object({
    id: z.uuid(),
    dispute_id: z.uuid(),
    author_type: z.enum(["customer", "vendor", "staff"]),
    author_id: z.string(),
    text: z.string(),
    evidence_keys: z.array(z.string()),
    at: Time,
  })
  .transform((r): MessageRow => ({
    id: r.id,
    disputeId: r.dispute_id,
    authorType: r.author_type,
    authorId: r.author_id,
    text: r.text,
    evidenceKeys: r.evidence_keys,
    at: r.at,
  }));

const ChargebackRecord = z
  .object({
    case_id: z.uuid(),
    user_id: Opt(z.uuid()),
    ref_type: z.enum(["order", "booking", "topup"]),
    ref_id: z.uuid(),
    amount_cents: z.coerce.number().int(),
    evidence_due_at: Time,
    opened_at: Time,
    closed_at: Opt(Time),
    outcome: Opt(z.enum(["won", "lost"])),
  })
  .transform((r): ChargebackRow => ({
    caseId: r.case_id,
    userId: r.user_id,
    refType: r.ref_type,
    refId: r.ref_id,
    amountCents: r.amount_cents,
    evidenceDueAt: r.evidence_due_at,
    openedAt: r.opened_at,
    closedAt: r.closed_at,
    outcome: r.outcome,
  }));

const iso = (date: Date | undefined): string | null => date?.toISOString() ?? null;

const outbox = postgresOutbox("reviews");
const processed = postgresProcessed("reviews");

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
  /** An insert whose unique key another request took first (a race past the check): CONFLICT. */
  const conflict = async (text: string, values: readonly unknown[]) => {
    try {
      await rows(text, values);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "23505") throw refuse("CONFLICT");
      throw error;
    }
  };
  const sql: SqlTx = {
    query: async (text, params = []) =>
      (await db.query(text, params)).rows as Record<string, unknown>[],
  };
  const disputeValues = (d: DisputeRow) => [
    d.id,
    d.status,
    d.outcome ?? null,
    d.refundCents ?? null,
    d.liable ?? null,
    d.resolvedBy ?? null,
    d.resolutionNote ?? null,
    d.approvalCount ?? null,
    iso(d.vendorLapsedAt),
    iso(d.slaFlaggedAt),
    d.updatedAt.toISOString(),
    iso(d.resolvedAt),
  ];
  return {
    ref: (refType, refId) => one(RefRecord, REF_SQL, [refType, refId]),
    async upsertRef(r) {
      await rows(REF_UPSERT_SQL, [
        r.refType,
        r.refId,
        r.ref,
        r.userId ?? null,
        r.vendorId,
        r.createdAt.toISOString(),
      ]);
    },
    async markRef(refType, refId, at) {
      await rows(REF_MARK_SQL, [refType, refId, iso(at.fulfilledAt), iso(at.completedAt)]);
    },

    reviewByRef: (refType, refId) => one(ReviewRecord, REVIEW_BY_REF_SQL, [refType, refId]),
    review: (id, lock = false) => one(ReviewRecord, lock ? REVIEW_LOCK_SQL : REVIEW_SQL, [id]),
    async insertReview(r) {
      await conflict(REVIEW_INSERT_SQL, [
        r.id,
        r.refType,
        r.refId,
        r.ref,
        r.userId ?? null,
        r.vendorId,
        r.rating,
        r.text ?? null,
        r.lang ?? null,
        r.status,
        r.hiddenBy ?? null,
        r.hiddenReason ?? null,
        r.createdAt.toISOString(),
      ]);
    },
    async saveReview(r) {
      await rows(REVIEW_SAVE_SQL, [
        r.id,
        r.status,
        r.hiddenBy ?? null,
        r.hiddenReason ?? null,
        r.vendorReply ?? null,
        r.vendorReplyHeld,
        iso(r.vendorRepliedAt),
        r.repliedBy ?? null,
      ]);
    },
    vendorReviews: (q) =>
      many(ReviewRecord, VENDOR_REVIEWS_SQL, [
        q.vendorId,
        q.statuses ?? null,
        iso(q.from),
        iso(q.to),
        iso(q.after?.createdAt),
        q.after?.id ?? null,
        q.limit,
      ]),

    disputeByRef: (refType, refId) => one(DisputeRecord, DISPUTE_BY_REF_SQL, [refType, refId]),
    dispute: (id, lock = false) => one(DisputeRecord, lock ? DISPUTE_LOCK_SQL : DISPUTE_SQL, [id]),
    async insertDispute(d) {
      await conflict(DISPUTE_INSERT_SQL, [
        d.id,
        d.refType,
        d.refId,
        d.userId ?? null,
        d.vendorId,
        d.reason,
        d.description ?? null,
        d.evidenceKeys,
        d.status,
        d.vendorDueAt.toISOString(),
        d.slaDueAt.toISOString(),
        d.createdAt.toISOString(),
      ]);
    },
    async saveDispute(d) {
      await rows(DISPUTE_SAVE_SQL, disputeValues(d));
    },
    async insertMessage(m) {
      await rows(MESSAGE_INSERT_SQL, [
        m.id,
        m.disputeId,
        m.authorType,
        m.authorId,
        m.text,
        m.evidenceKeys,
        m.at.toISOString(),
      ]);
    },
    messages: (disputeId) => many(MessageRecord, MESSAGES_SQL, [disputeId]),
    vendorLapsed: (now) => many(DisputeRecord, VENDOR_LAPSED_SQL, [now.toISOString()]),
    slaOverdue: (now) => many(DisputeRecord, SLA_OVERDUE_SQL, [now.toISOString()]),
    evidenceDue: (before, erasedBefore) =>
      many(DisputeRecord, EVIDENCE_DUE_SQL, [before.toISOString(), erasedBefore.toISOString()]),
    retainedKeys: async (ids) =>
      ids.length === 0
        ? []
        : (await many(z.object({ key: z.string() }), RETAINED_KEYS_SQL, [ids])).map((r) => r.key),
    async markEvidenceErased(ids, at) {
      if (ids.length === 0) return;
      await rows(EVIDENCE_ERASED_SQL, [ids, at.toISOString()]);
      await rows(MESSAGE_EVIDENCE_CLEAR_SQL, [ids]);
      await rows(RETAINED_DROP_SQL, [ids]);
    },

    chargeback: (caseId) => one(ChargebackRecord, CHARGEBACK_SQL, [caseId]),
    async insertChargeback(c) {
      await rows(CHARGEBACK_INSERT_SQL, [
        c.caseId,
        c.userId ?? null,
        c.refType,
        c.refId,
        c.amountCents,
        c.evidenceDueAt.toISOString(),
        c.openedAt.toISOString(),
      ]);
    },
    async closeChargeback(caseId, outcome, at) {
      await rows(CHARGEBACK_CLOSE_SQL, [caseId, outcome, at.toISOString()]);
    },

    async userHeld(userId) {
      const row = await one(z.object({ held: z.boolean() }), USER_HELD_SQL, [userId]);
      return row?.held ?? true;
    },
    async userEvidence(userId, closedBefore) {
      const found = await many(
        z.object({ id: z.uuid(), keys: z.array(z.string()) }),
        USER_EVIDENCE_SQL,
        [userId, closedBefore.toISOString()],
      );
      return { disputeIds: found.map((r) => r.id), keys: found.flatMap((r) => r.keys) };
    },
    async anonymiseUser(userId) {
      await rows(ERASE_REVIEWS_SQL, [userId]);
      await rows(ERASE_REFS_SQL, [userId]);
      await rows(RETAIN_EVIDENCE_SQL, [userId]);
      await rows(ERASE_MESSAGES_SQL, [userId]);
      await rows(ERASE_DISPUTES_SQL, [userId]);
      await rows(ERASE_CHARGEBACKS_SQL, [userId]);
      await rows(ERASE_KEYED_SQL, [userId]);
      await rows(ERASE_OUTBOX_SQL, [userId]);
    },
    async userErased(userId) {
      const row = await one(z.object({ erased: z.boolean() }), USER_ERASED_SQL, [userId]);
      return row?.erased === true;
    },
    async requestErasure(userId, at) {
      await rows(ERASURE_REQUEST_SQL, [userId, at.toISOString()]);
    },
    async completeErasure(userId, at) {
      await rows(ERASURE_COMPLETE_SQL, [userId, at.toISOString()]);
    },
    pendingErasures: async () =>
      (await many(z.object({ user_id: z.uuid() }), ERASURES_PENDING_SQL, [])).map((r) => r.user_id),
    async purgeKeyed(before) {
      const purged = await db.query(KEYED_PURGE_SQL, [before.toISOString()]);
      return purged.rows.length;
    },

    async lockKey(method, key) {
      await db.query(KEY_LOCK_SQL, [`${method}:${key}`], LOCK_WAIT_MS);
    },
    keyed: (method, key) =>
      one(
        z
          .object({ request_hash: z.string(), response: z.unknown() })
          .transform((r) => ({ requestHash: r.request_hash, response: r.response })),
        KEYED_SQL,
        [method, key],
      ),
    async putKeyed(method, key, owner, row) {
      const inserted = await rows(KEYED_INSERT_SQL, [
        method,
        key,
        owner.userId ?? null,
        owner.vendorId ?? null,
        row.requestHash,
        JSON.stringify(row.response),
      ]);
      // Taken by a request this actor cannot see (another actor's key).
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
