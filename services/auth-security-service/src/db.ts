import { BlockKind, StaffRole, VendorStaffRole, VendorStatus } from "@heydovo/contracts";
import { Client } from "pg";
import { z } from "zod";

import type { AuthStore, BlockRow, LinkRow, StaffRoleRow, VendorStaffRow } from "./store";

/**
 * The one data module of auth-security (docs/SECURITY.md, Platform): every query goes through
 * `withSystemActor`. `authsec.*` is "system only" (docs/RLS_POLICIES.md, table summary): only this
 * service's runtime role reads or writes it, always as actor kind `system`, and every row is
 * reached through a token hash or a session this service has verified itself.
 * - One short transaction per call, read only unless it writes (the staff idle limit and its
 *   retention), with the context set transaction-locally (`set_config(..., true)`), so a pooled
 *   Hyperdrive connection never carries it over.
 * - Parameterised single statements only (D-059); no value is ever put into SQL text.
 * - Rows are checked with zod before they are used.
 */

export interface Queryable {
  query(text: string, values: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
}

export interface Connection extends Queryable {
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

const BEGIN = {
  read: "begin transaction read only",
  write: "begin transaction read write",
} as const;

export async function withSystemActor<T>(
  connect: Connect,
  work: (db: Queryable) => Promise<T>,
  access: keyof typeof BEGIN = "read",
): Promise<T> {
  const connection = await connect();
  try {
    await connection.query(BEGIN[access], []);
    try {
      await connection.query("select set_config('app.actor_kind', $1, true)", ["system"]);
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
      // Client-side, so it holds whatever Hyperdrive passes on to Postgres.
      query_timeout: 5_000,
    });
    await client.connect();
    return {
      query: async (text, values) => client.query(text, [...values]),
      end: () => client.end(),
    };
  };
}

const Time = z
  .union([z.date(), z.string()])
  .transform((value) => new Date(value))
  .refine((date) => !Number.isNaN(date.getTime()));
const OptionalTime = Time.nullable().transform((value) => value ?? undefined);
const Id = z.uuid();

const LinkRecord = z.object({
  id: Id,
  user_id: Id,
  purpose: z.string(),
  ref_type: z
    .enum(["order", "booking"])
    .nullable()
    .transform((value) => value ?? undefined),
  ref_id: Id.nullable().transform((value) => value ?? undefined),
  amount_cents: z
    .int()
    .nullable()
    .transform((value) => value ?? undefined),
  expires_at: Time,
  used_at: OptionalTime,
  otp_required: z.boolean(),
  otp_verified_at: OptionalTime,
});

const BlockRecord = z.object({
  id: Id,
  subject_type: z.enum(["user", "staff_phone"]),
  subject_id: z.string(),
  kind: BlockKind,
  set_at: Time,
  until: OptionalTime,
  lifted_at: OptionalTime,
});

const StaffRecord = z.object({ auth_user_id: Id, role: StaffRole, email: z.string() });

const VendorStaffRecord = z.object({
  auth_user_id: Id,
  vendor_id: Id,
  staff_id: Id,
  role: VendorStaffRole,
  location_ids: z.array(Id).max(50),
});

/** Every statement this module sends; infra/db/tests/06_authsec_queries.sql runs each verbatim. */
export const LINK_SQL = `select id, user_id, purpose, ref_type, ref_id, amount_cents, expires_at, used_at,
  otp_required, otp_verified_at from authsec.secure_links where token_hash = $1`;
export const BLOCKS_SQL = `select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks where subject_type = $1 and subject_id = $2
  order by set_at desc, id desc limit $3`;
export const BLOCKS_OF_KINDS_SQL = `select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks where subject_type = $1 and subject_id = $2 and kind = any($3::text[])
  order by set_at desc, id desc limit $4`;
export const STAFF_SQL = `select auth_user_id, role, email from authsec.staff_roles where auth_user_id = $1`;
export const VENDOR_STAFF_SQL = `select auth_user_id, vendor_id, staff_id, role,
  array_to_json(location_ids) as location_ids
  from authsec.vendor_staff_index where auth_user_id = $1 order by vendor_id`;

/**
 * The staff idle limit (D-084 item 3), in one atomic statement: $1 session id, $2 the sign-in, $3
 * the session's newest 2FA time (TOTP in `amr`), $4 the limit in minutes. The session's last
 * activity is the later of its stored last_seen_at and its 2FA time: a 2FA newer than the stored
 * time is a re-authentication, which counts as activity. The session passes, and is recorded as
 * seen now, when that last activity is within $4 minutes; otherwise nothing is returned (refused)
 * and nothing is written. A row of another sign-in is refused too.
 * The outcome depends only on max(last_seen_at, 2FA time), and the retention function removes only
 * rows whose last_seen_at is already past the limit, so removing a row never changes an outcome.
 */
export const STAFF_SEEN_SQL = `insert into authsec.staff_session_seen as seen (session_id, auth_user_id, last_seen_at)
  select $1::uuid, $2::uuid, now()
  where greatest($3::timestamptz, (select fresh.last_seen_at from authsec.staff_session_seen fresh
      where fresh.session_id = $1::uuid)) >= now() - make_interval(mins => $4::int)
  on conflict (session_id) do update set last_seen_at = excluded.last_seen_at
    where seen.auth_user_id = excluded.auth_user_id
      and greatest(seen.last_seen_at, $3::timestamptz) >= excluded.last_seen_at - make_interval(mins => $4::int)
  returning session_id`;
/** The retention function: removes up to $2 sessions idle more than $1 minutes, oldest first. */
export const STAFF_SEEN_RETENTION_SQL = `delete from authsec.staff_session_seen
  where session_id in (select session_id from authsec.staff_session_seen
    where last_seen_at < now() - make_interval(mins => $1::int)
    order by last_seen_at limit $2::int)
  returning session_id`;
export const VENDOR_STATUS_SQL = `select status from authsec.vendor_status_cache where vendor_id = $1`;

const SeenRecord = z.object({ session_id: Id });
const VendorStatusRecord = z.object({ status: VendorStatus });

function blockOf(raw: unknown): BlockRow {
  const row = BlockRecord.parse(raw);
  return {
    id: row.id,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    kind: row.kind,
    setAt: row.set_at,
    until: row.until,
    liftedAt: row.lifted_at,
  };
}

export function postgresStore(connect: Connect): AuthStore {
  return {
    findLinkByTokenHash: (tokenHash) =>
      withSystemActor(connect, async (db): Promise<LinkRow | undefined> => {
        const { rows } = await db.query(LINK_SQL, [tokenHash]);
        if (rows[0] === undefined) return undefined;
        const row = LinkRecord.parse(rows[0]);
        return {
          id: row.id,
          userId: row.user_id,
          purpose: row.purpose,
          refType: row.ref_type,
          refId: row.ref_id,
          amountCents: row.amount_cents,
          expiresAt: row.expires_at,
          usedAt: row.used_at,
          otpRequired: row.otp_required,
          otpVerifiedAt: row.otp_verified_at,
        };
      }),

    listBlocks: (subjectType, subjectId, limit) =>
      withSystemActor(connect, async (db): Promise<BlockRow[]> => {
        const { rows } = await db.query(BLOCKS_SQL, [subjectType, subjectId, limit]);
        return rows.map(blockOf);
      }),

    listBlocksOfKinds: (subjectType, subjectId, kinds, limit) =>
      withSystemActor(connect, async (db): Promise<BlockRow[]> => {
        const { rows } = await db.query(BLOCKS_OF_KINDS_SQL, [
          subjectType,
          subjectId,
          [...kinds],
          limit,
        ]);
        return rows.map(blockOf);
      }),

    findStaffRole: (authUserId) =>
      withSystemActor(connect, async (db): Promise<StaffRoleRow | undefined> => {
        const { rows } = await db.query(STAFF_SQL, [authUserId]);
        if (rows[0] === undefined) return undefined;
        const row = StaffRecord.parse(rows[0]);
        return { authUserId: row.auth_user_id, role: row.role, email: row.email };
      }),

    findVendorStaff: (authUserId) =>
      withSystemActor(connect, async (db): Promise<VendorStaffRow[]> => {
        const { rows } = await db.query(VENDOR_STAFF_SQL, [authUserId]);
        return rows.map((raw) => {
          const row = VendorStaffRecord.parse(raw);
          return {
            authUserId: row.auth_user_id,
            vendorId: row.vendor_id,
            staffId: row.staff_id,
            role: row.role,
            locationIds: row.location_ids,
          };
        });
      }),

    findVendorStatus: (vendorId) =>
      withSystemActor(connect, async (db): Promise<VendorStatus | undefined> => {
        const { rows } = await db.query(VENDOR_STATUS_SQL, [vendorId]);
        if (rows[0] === undefined) return undefined;
        return VendorStatusRecord.parse(rows[0]).status;
      }),

    touchStaffSession: (sessionId, authUserId, signedInAt, idleMinutes) =>
      withSystemActor(
        connect,
        async (db): Promise<boolean> => {
          const { rows } = await db.query(STAFF_SEEN_SQL, [
            sessionId,
            authUserId,
            signedInAt.toISOString(),
            idleMinutes,
          ]);
          if (rows[0] === undefined) return false;
          return SeenRecord.parse(rows[0]).session_id === sessionId;
        },
        "write",
      ),

    deleteIdleStaffSessions: (idleMinutes, limit) =>
      withSystemActor(
        connect,
        async (db): Promise<number> => {
          const { rows } = await db.query(STAFF_SEEN_RETENTION_SQL, [idleMinutes, limit]);
          return rows.length;
        },
        "write",
      ),
  };
}
