import { postgresOutbox, postgresProcessed } from "@heydovo/sdk";
import type { SqlTx } from "@heydovo/sdk";
import { Client } from "pg";
import { z } from "zod";

import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";
import type { Actor, AddressRow, EmailRow, PrivacyRequestRow, Store, Tx, UserRow } from "./store";

/**
 * The one data module of user-service (docs/SECURITY.md, Platform; docs/RLS_POLICIES.md): every
 * query runs inside `withActor`, one short transaction with the actor set transaction-locally, so
 * a pooled Hyperdrive connection never carries it over. Parameterised single statements only
 * (D-059); rows are checked with zod before they are used. infra/db/tests/19_users.sql runs every
 * statement below verbatim as svc_user_app (test/db.test.ts keeps the texts equal).
 */

export interface Queryable {
  query(text: string, values: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
}

export interface Connection extends Queryable {
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

export const SET_ACTOR_SQL =
  "select set_config('app.actor_kind', $1, true), set_config('app.user_id', $2, true)";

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
      await connection.query(SET_ACTOR_SQL, [
        actor.kind,
        actor.kind === "user" ? actor.userId : "",
      ]);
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
 * The client's `error` listener (as reviews-disputes and catalogue-quotes). pg-cloudflare reports the
 * socket closing after `end()` as an `error` event (with no listener, an unhandled rejection in the
 * Worker; found by test/integration): quiet once ended. Before that, a connection-level error is
 * logged at warn with its SQLSTATE and type only, never its message (it can carry a host, a role or
 * a statement). A failure during a query still rejects that query.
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

const USER_COLUMNS = `id, phone_e164, pending_bsuid, first_name, language, status, onboarding_step,
  onboarding_data, onboarding_updated_at, reminder_sent_at, fulfilment_default, phone_verified_at,
  pin_set_at, verified_at, frozen_count, closed_at, close_mode, created_at, email_saved_at`;

export const USER_SQL = `select ${USER_COLUMNS} from users.users where id = $1`;
export const USER_LOCK_SQL = `select ${USER_COLUMNS} from users.users where id = $1 for update`;
export const USER_BY_PHONE_SQL = `select ${USER_COLUMNS} from users.users where phone_e164 = $1`;
export const USER_BY_BSUID_SQL = `select ${USER_COLUMNS} from users.users u
  where u.id = (select w.user_id from users.whatsapp_identities w where w.bsuid = $1)
     or ($2::boolean and u.pending_bsuid = $1)`;
export const USER_INSERT_SQL = `insert into users.users (id, phone_e164, pending_bsuid, language,
  onboarding_step, onboarding_data, created_at, onboarding_updated_at)
  values ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)`;
export const USER_SAVE_SQL = `update users.users set phone_e164 = $2, pending_bsuid = $3,
  first_name = $4, language = $5, status = $6, onboarding_step = $7, onboarding_data = $8::jsonb,
  onboarding_updated_at = $9, reminder_sent_at = $10, fulfilment_default = $11,
  phone_verified_at = $12, pin_set_at = $13, verified_at = $14, frozen_count = $15,
  closed_at = $16, close_mode = $17, email_saved_at = $18
  where id = $1`;
export const BSUID_LINK_SQL = `insert into users.whatsapp_identities (bsuid, user_id, pin_linked)
  values ($1, $2, $3) on conflict (bsuid) do nothing`;
export const BSUID_UNLINK_PIN_SQL = `delete from users.whatsapp_identities
  where user_id = $1 and pin_linked`;
export const BSUIDS_SQL =
  "select bsuid from users.whatsapp_identities where user_id = $1 order by bsuid";

const ADDRESS_COLUMNS = `id, user_id, label, line1, line2, city, province, postal_code,
  extensions.st_y(geom::extensions.geometry) as lat, extensions.st_x(geom::extensions.geometry) as lng,
  provider_place_id, delivery_notes, is_default, created_at`;
export const ADDRESSES_SQL = `select ${ADDRESS_COLUMNS} from users.addresses
  where user_id = $1 and ($2::uuid is null or (created_at, id) >
    (select a.created_at, a.id from users.addresses a where a.id = $2 and a.user_id = $1))
  order by created_at, id limit $3`;
export const ADDRESS_SQL = `select ${ADDRESS_COLUMNS} from users.addresses where user_id = $1 and id = $2`;
export const ADDRESS_INSERT_SQL = `insert into users.addresses (id, user_id, label, line1, line2,
  city, province, postal_code, geom, provider_place_id, delivery_notes, is_default, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8,
    extensions.st_setsrid(extensions.st_makepoint($9, $10), 4326)::extensions.geography,
    $11, $12, $13, $14)`;
export const ADDRESS_CLEAR_DEFAULT_SQL = `update users.addresses set is_default = false
  where user_id = $1 and is_default and id <> $2`;
export const ADDRESS_SET_DEFAULT_SQL = `update users.addresses set is_default = true
  where user_id = $1 and id = $2`;
export const WAITLIST_SQL = `insert into users.waitlist (user_id, postal_prefix) values ($1, $2)
  on conflict (user_id) do nothing`;

export const CONSENTS_SQL = `select id, user_id, kind, version, granted, method, source, at
  from users.consents where user_id = $1 order by at, id`;
export const CONSENT_INSERT_SQL = `insert into users.consents (id, user_id, kind, version, granted,
  method, source, at) values ($1, $2, $3, $4, $5, $6, $7, $8)`;

export const KEY_LOCK_SQL = "select pg_advisory_xact_lock(hashtextextended($1, 0))";
export const KEYED_SQL = `select request_hash, response from users.idempotency
  where method = $1 and idempotency_key = $2`;
export const KEYED_INSERT_SQL = `insert into users.idempotency (method, idempotency_key, user_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method`;

export const EMAILS_SQL = `select id, user_id, email, role, created_at, removed_at
  from users.security_emails
  where user_id = $1 and (removed_at is null or removed_at > now() - interval '72 hours')
  order by created_at, id`;
export const EMAIL_INSERT_SQL = `insert into users.security_emails (id, user_id, email, role, created_at)
  values ($1, $2, $3, $4, $5)`;
export const EMAIL_SAVE_SQL = `update users.security_emails set role = $2, removed_at = $3
  where id = $1`;
export const EMAIL_DELETE_SQL = "delete from users.security_emails where id = $1";
export const EMAILS_PURGE_SQL = `delete from users.security_emails
  where removed_at <= now() - interval '72 hours' returning id`;
// shortcut: the request hash is an unkeyed SHA-256 of the input, address included, so these answers
// go after 72 hours (a retry after that saves again); a keyed hash if a longer window is needed.
export const KEYED_EMAILS_PURGE_SQL = `delete from users.idempotency
  where method = 'saveEmailAddress' and created_at <= $1`;

const REQUEST_COLUMNS =
  "id, user_id, kind, status, mode, created_at, due_at, overdue_flagged_at, completed_at";
export const REQUESTS_SQL = `select ${REQUEST_COLUMNS} from users.privacy_requests
  where user_id = $1 order by created_at, id`;
export const REQUEST_INSERT_SQL = `insert into users.privacy_requests (id, user_id, kind, status,
  mode, created_at, due_at, phone_e164) values ($1, $2, $3, $4, $5, $6, $7, $8)`;
// The closed account's number is read and dropped here alone (D-119): never in REQUEST_COLUMNS.
export const ERASURE_TARGET_SQL = `select phone_e164 from users.privacy_requests
  where user_id = $1 and kind = 'delete' and status = 'open'`;
export const ERASURE_PHONE_DROP_SQL = `update users.privacy_requests set phone_e164 = null
  where id = $1 and phone_e164 is not null`;
export const REQUEST_SAVE_SQL = `update users.privacy_requests set status = $2,
  completed_at = $3 where id = $1`;
export const REQUEST_FLAG_SQL = `update users.privacy_requests set overdue_flagged_at = $2
  where id = $1 and overdue_flagged_at is null`;
export const REQUESTS_OVERDUE_SQL = `select ${REQUEST_COLUMNS} from users.privacy_requests r
  where r.status = 'open' and r.overdue_flagged_at is null
    and ((r.kind = 'delete' and r.created_at < $1 and not exists (select 1
          from users.legal_holds h where h.user_id = r.user_id and h.released_at is null))
      or (r.kind in ('access', 'portability') and r.due_at < $2))
  order by r.created_at limit 100`;
export const ANSWERS_SQL = `select service from users.erasure_answers where request_id = $1
  order by service`;
export const ANSWER_INSERT_SQL = `insert into users.erasure_answers (request_id, service)
  values ($1, $2) on conflict do nothing`;
export const CLOSED_NOT_ERASED_SQL = `select u.id from users.users u
  join users.privacy_requests r on r.user_id = u.id and r.kind = 'delete' and r.status = 'open'
  where u.status = 'closed' and not exists (select 1 from users.erasure_answers e
    where e.request_id = r.id and e.service = 'user-service')
  order by u.closed_at limit $1`;
// The user-service row of §22's table: everything but the tombstone and the consents.
export const ERASE_BSUIDS_SQL = "delete from users.whatsapp_identities where user_id = $1";
export const ERASE_ADDRESSES_SQL = "delete from users.addresses where user_id = $1";
export const ERASE_EMAILS_SQL = "delete from users.security_emails where user_id = $1";
export const ERASE_WAITLIST_SQL = "delete from users.waitlist where user_id = $1";
// A closing's own answer holds no personal data and is kept, so its retry still answers the same.
export const ERASE_KEYED_SQL =
  "delete from users.idempotency where user_id = $1 and method <> 'closeAccount'";

// --- Rows ----------------------------------------------------------------------------------------

const Time = z
  .union([z.date(), z.string()])
  .transform((value) => new Date(value))
  .refine((date) => !Number.isNaN(date.getTime()));
const Opt = <T extends z.ZodType>(schema: T) =>
  schema.nullable().transform((value) => value ?? undefined);

const UserRecord = z
  .object({
    id: z.uuid(),
    phone_e164: Opt(z.string()),
    pending_bsuid: Opt(z.string()),
    first_name: Opt(z.string()),
    language: z.enum(["en", "fr"]),
    status: z.enum(["pending", "active", "suspended", "closed"]),
    onboarding_step: z.enum([
      "NEW",
      "LANGUAGE",
      "NAME",
      "ADDRESS",
      "SETUP_LINK_SENT",
      "VERIFIED",
      "WALLET_OFFERED",
      "ACTIVE",
    ]),
    onboarding_data: z.object({
      language: z.enum(["en", "fr"]).optional(),
      firstName: z.string().optional(),
      addressId: z.uuid().optional(),
    }),
    onboarding_updated_at: Time,
    reminder_sent_at: Opt(Time),
    fulfilment_default: Opt(z.enum(["delivery", "pickup"])),
    phone_verified_at: Opt(Time),
    pin_set_at: Opt(Time),
    email_saved_at: Opt(Time),
    verified_at: Opt(Time),
    frozen_count: z.int(),
    closed_at: Opt(Time),
    close_mode: Opt(z.enum(["delete", "anonymise"])),
    created_at: Time,
  })
  .transform((r): UserRow => ({
    id: r.id,
    phoneE164: r.phone_e164,
    pendingBsuid: r.pending_bsuid,
    firstName: r.first_name,
    language: r.language,
    status: r.status,
    onboardingStep: r.onboarding_step,
    onboardingData: r.onboarding_data,
    onboardingUpdatedAt: r.onboarding_updated_at,
    reminderSentAt: r.reminder_sent_at,
    fulfilmentDefault: r.fulfilment_default,
    phoneVerifiedAt: r.phone_verified_at,
    pinSetAt: r.pin_set_at,
    emailSavedAt: r.email_saved_at,
    verifiedAt: r.verified_at,
    frozenCount: r.frozen_count,
    closedAt: r.closed_at,
    closeMode: r.close_mode,
    createdAt: r.created_at,
  }));

const AddressRecord = z
  .object({
    id: z.uuid(),
    user_id: z.uuid(),
    label: Opt(z.string()),
    line1: z.string(),
    line2: Opt(z.string()),
    city: z.string(),
    province: z.string(),
    postal_code: z.string(),
    lat: z.number(),
    lng: z.number(),
    provider_place_id: Opt(z.string()),
    delivery_notes: Opt(z.string()),
    is_default: z.boolean(),
    created_at: Time,
  })
  .transform((r): AddressRow => ({
    id: r.id,
    userId: r.user_id,
    label: r.label,
    line1: r.line1,
    line2: r.line2,
    city: r.city,
    province: r.province,
    postalCode: r.postal_code,
    lat: r.lat,
    lng: r.lng,
    providerPlaceId: r.provider_place_id,
    deliveryNotes: r.delivery_notes,
    isDefault: r.is_default,
    createdAt: r.created_at,
  }));

const ConsentRecord = z
  .object({
    id: z.uuid(),
    user_id: z.uuid(),
    kind: z.enum(["terms", "privacy", "marketing_casl"]),
    version: z.string(),
    granted: z.boolean(),
    method: z.enum(["chat", "web"]),
    source: Opt(z.string()),
    at: Time,
  })
  .transform((r) => ({
    id: r.id,
    userId: r.user_id,
    kind: r.kind,
    version: r.version,
    granted: r.granted,
    method: r.method,
    source: r.source,
    at: r.at,
  }));

const EmailRecord = z
  .object({
    id: z.uuid(),
    user_id: z.uuid(),
    email: z.string(),
    role: z.enum(["pending", "confirmed", "previous"]),
    created_at: Time,
    removed_at: Opt(Time),
  })
  .transform((r): EmailRow => ({
    id: r.id,
    userId: r.user_id,
    email: r.email,
    role: r.role,
    createdAt: r.created_at,
    removedAt: r.removed_at,
  }));

const RequestRecord = z
  .object({
    id: z.uuid(),
    user_id: z.uuid(),
    kind: z.enum(["access", "correct", "delete", "portability"]),
    status: z.enum(["open", "in_progress", "completed", "rejected"]),
    mode: Opt(z.enum(["delete", "anonymise"])),
    created_at: Time,
    due_at: Time,
    overdue_flagged_at: Opt(Time),
    completed_at: Opt(Time),
  })
  .transform((r): PrivacyRequestRow => ({
    id: r.id,
    userId: r.user_id,
    kind: r.kind,
    status: r.status,
    mode: r.mode,
    createdAt: r.created_at,
    dueAt: r.due_at,
    overdueFlaggedAt: r.overdue_flagged_at,
    completedAt: r.completed_at,
  }));

const ErasureTargetRecord = z
  .object({ phone_e164: z.string().nullable() })
  .transform((r) => (r.phone_e164 === null ? {} : { phoneE164: r.phone_e164 }));

const iso = (date: Date | undefined): string | null => date?.toISOString() ?? null;

const outbox = postgresOutbox("users");
const processed = postgresProcessed("users");

/** The transaction's statements over one connection. */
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
    user: (id, lock = false) => one(UserRecord, lock ? USER_LOCK_SQL : USER_SQL, [id]),
    userByPhone: (phone) => one(UserRecord, USER_BY_PHONE_SQL, [phone]),
    userByBsuid: (bsuid, pending) => one(UserRecord, USER_BY_BSUID_SQL, [bsuid, pending]),
    async insertUser(u) {
      await rows(USER_INSERT_SQL, [
        u.id,
        u.phoneE164 ?? null,
        u.pendingBsuid ?? null,
        u.language,
        u.onboardingStep,
        JSON.stringify(u.onboardingData),
        u.createdAt.toISOString(),
      ]);
    },
    async saveUser(u) {
      await rows(USER_SAVE_SQL, [
        u.id,
        u.phoneE164 ?? null,
        u.pendingBsuid ?? null,
        u.firstName ?? null,
        u.language,
        u.status,
        u.onboardingStep,
        JSON.stringify(u.onboardingData),
        u.onboardingUpdatedAt.toISOString(),
        iso(u.reminderSentAt),
        u.fulfilmentDefault ?? null,
        iso(u.phoneVerifiedAt),
        iso(u.pinSetAt),
        iso(u.verifiedAt),
        u.frozenCount,
        iso(u.closedAt),
        u.closeMode ?? null,
        iso(u.emailSavedAt),
      ]);
    },
    async linkBsuid(bsuid, userId, pinLinked = false) {
      await rows(BSUID_LINK_SQL, [bsuid, userId, pinLinked]);
    },
    async unlinkPinLinked(userId) {
      await rows(BSUID_UNLINK_PIN_SQL, [userId]);
    },
    bsuids: async (userId) =>
      (await rows(BSUIDS_SQL, [userId])).map((r) => z.object({ bsuid: z.string() }).parse(r).bsuid),

    addresses: async (userId, after, limit) =>
      (await rows(ADDRESSES_SQL, [userId, after ?? null, limit])).map((r) =>
        AddressRecord.parse(r),
      ),
    address: (userId, addressId) => one(AddressRecord, ADDRESS_SQL, [userId, addressId]),
    async insertAddress(a) {
      await rows(ADDRESS_INSERT_SQL, [
        a.id,
        a.userId,
        a.label ?? null,
        a.line1,
        a.line2 ?? null,
        a.city,
        a.province,
        a.postalCode,
        a.lng,
        a.lat,
        a.providerPlaceId ?? null,
        a.deliveryNotes ?? null,
        a.isDefault,
        a.createdAt.toISOString(),
      ]);
    },
    async setDefaultAddress(userId, addressId) {
      await rows(ADDRESS_CLEAR_DEFAULT_SQL, [userId, addressId]);
      await rows(ADDRESS_SET_DEFAULT_SQL, [userId, addressId]);
    },
    async addToWaitlist(userId, postalPrefix) {
      await rows(WAITLIST_SQL, [userId, postalPrefix]);
    },

    consents: async (userId) =>
      (await rows(CONSENTS_SQL, [userId])).map((r) => ConsentRecord.parse(r)),
    async insertConsent(c) {
      await rows(CONSENT_INSERT_SQL, [
        c.id,
        c.userId,
        c.kind,
        c.version,
        c.granted,
        c.method,
        c.source ?? null,
        c.at.toISOString(),
      ]);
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
    async putKeyed(method, key, userId, row) {
      const inserted = await rows(KEYED_INSERT_SQL, [
        method,
        key,
        userId ?? null,
        row.requestHash,
        JSON.stringify(row.response),
      ]);
      // Taken by a request this actor cannot see (another person's key).
      if (inserted.length !== 1) throw refuse("IDEMPOTENCY_KEY_REUSED");
    },

    writeEvent: (envelope) => outbox.insert(sql, envelope),
    recordEvent: (eventId) => processed.recordOnce(sql, eventId),

    emails: async (userId) => (await rows(EMAILS_SQL, [userId])).map((r) => EmailRecord.parse(r)),
    async insertEmail(e) {
      await rows(EMAIL_INSERT_SQL, [e.id, e.userId, e.email, e.role, e.createdAt.toISOString()]);
    },
    async saveEmail(e) {
      await rows(EMAIL_SAVE_SQL, [e.id, e.role, iso(e.removedAt)]);
    },
    async deleteEmail(id) {
      await rows(EMAIL_DELETE_SQL, [id]);
    },

    privacyRequests: async (userId) =>
      (await rows(REQUESTS_SQL, [userId])).map((r) => RequestRecord.parse(r)),
    async insertPrivacyRequest(r, phoneE164) {
      await rows(REQUEST_INSERT_SQL, [
        r.id,
        r.userId,
        r.kind,
        r.status,
        r.mode ?? null,
        r.createdAt.toISOString(),
        r.dueAt.toISOString(),
        phoneE164 ?? null,
      ]);
    },
    erasureTarget: (userId) => one(ErasureTargetRecord, ERASURE_TARGET_SQL, [userId]),
    async dropErasurePhone(requestId) {
      await rows(ERASURE_PHONE_DROP_SQL, [requestId]);
    },
    async savePrivacyRequest(r) {
      await rows(REQUEST_SAVE_SQL, [r.id, r.status, iso(r.completedAt)]);
    },
    async flagOverdue(requestId, at) {
      await rows(REQUEST_FLAG_SQL, [requestId, at.toISOString()]);
    },
    overdueRequests: async (before, now) =>
      (await rows(REQUESTS_OVERDUE_SQL, [before.toISOString(), now.toISOString()])).map((r) =>
        RequestRecord.parse(r),
      ),
    erasureAnswers: async (requestId) =>
      (await rows(ANSWERS_SQL, [requestId])).map(
        (r) => z.object({ service: z.string() }).parse(r).service,
      ),
    async addErasureAnswer(requestId, service) {
      await rows(ANSWER_INSERT_SQL, [requestId, service]);
    },
    closedNotErased: async (limit) =>
      (await rows(CLOSED_NOT_ERASED_SQL, [limit])).map(
        (r) => z.object({ id: z.uuid() }).parse(r).id,
      ),
    async eraseOwnPart(userId) {
      for (const text of [
        ERASE_BSUIDS_SQL,
        ERASE_ADDRESSES_SQL,
        ERASE_EMAILS_SQL,
        ERASE_WAITLIST_SQL,
        ERASE_KEYED_SQL,
      ]) {
        await rows(text, [userId]);
      }
    },
    async purgeDroppedEmails() {
      await rows(KEYED_EMAILS_PURGE_SQL, [new Date(Date.now() - 72 * 3_600_000).toISOString()]);
      return (await rows(EMAILS_PURGE_SQL, [])).length;
    },
  };
}

export function postgresStore(connect: Connect): Store {
  return {
    tx: (actor, work, access = "read") =>
      withActor(connect, actor, (db) => work(postgresTx(db)), access),
  };
}
