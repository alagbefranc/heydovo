import {
  BlockKind,
  E164,
  Locale,
  OrderRef,
  OtpPurpose,
  StaffApprovalAction,
  StaffRole,
  StoreName,
  VendorActionKind,
  VendorStaffRole,
  VendorStatus,
} from "@heydovo/contracts";
import { postgresOutbox } from "@heydovo/sdk";
import type { SqlTx } from "@heydovo/sdk";
import { Client } from "pg";
import { z } from "zod";

import { EMAIL_CODE_LOCK_HOURS, EMAIL_CODE_LOCK_WRONG } from "./email-store";
import type { EmailStore } from "./email-store";
import { uuidv7 } from "./lib/ids";
import type { OtpRow, PinRow, PinStore, PinTx, StaffApprovalRow } from "./pin-store";
import type { SetupEmailStore } from "./setup-email-store";
import type { AuthStore, BlockRow, LinkRow, StaffRoleRow, VendorStaffRow } from "./store";
import type { ActionRecordRow, VendorActionStore, VendorLinkRow, VendorTx } from "./vendor-store";
import { LIVE_CHALLENGES } from "./passkey-store";
import type { VendorSyncStore, VendorSyncTx } from "./vendor-sync";
import type { ChallengeOwner, PasskeyRow, PasskeyStore } from "./passkey-store";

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
  summary_hash: z
    .string()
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
export const LINK_SQL = `select id, user_id, purpose, ref_type, ref_id, amount_cents, summary_hash, expires_at,
  used_at, otp_required, otp_verified_at from authsec.secure_links where token_hash = $1`;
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
          summaryHash: row.summary_hash,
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

// Slice 2: the PIN (infra/db/migrations/0008; infra/db/tests/08_authsec_pins.sql runs each of these
// verbatim). Every parameter carries its type in the text, so the statements mean the same whatever
// types the driver sends.

export const PIN_COLUMNS = `user_id, pin_hash, pepper_version, set_at, failed_attempts, locked_at,
  reset_required_at, reset_at, last_verified_at, last_spend_at`;
export const PIN_SQL = `select ${PIN_COLUMNS} from authsec.pins where user_id = $1::uuid`;
/** The PIN row, locked for the transaction: one person's PIN tries take turns. */
export const PIN_FOR_UPDATE_SQL = `select ${PIN_COLUMNS} from authsec.pins where user_id = $1::uuid for update`;
export const PIN_INSERT_SQL = `insert into authsec.pins (user_id, pin_hash, pepper_version)
  values ($1::uuid, $2::text, $3::int)
  on conflict (user_id) do nothing returning user_id`;
/** One more wrong try; at $2 tries the PIN is LOCKED. A locked PIN is never counted again. */
export const PIN_FAILED_SQL = `update authsec.pins set failed_attempts = failed_attempts + 1,
  locked_at = case when failed_attempts + 1 >= $2::int then now() else null end
  where user_id = $1::uuid and locked_at is null
  returning failed_attempts, locked_at is not null as locked`;
/**
 * A right PIN: the count drops to the wrong tries kept on the user's live `vault` links (D-156
 * item 10: they stay until the link expires; 0 with none). At most 4: a fifth wrong try locks, so
 * the kept tries of a PIN that is not locked are never more (`least` only keeps the row valid).
 */
export const PIN_VERIFIED_SQL = `update authsec.pins set failed_attempts = least(4,
    (select coalesce(sum(l.wrong_pins), 0)::int from authsec.secure_links l
      where l.user_id = $1::uuid and l.purpose = 'vault' and l.expires_at > now())),
  last_verified_at = now(),
  last_spend_at = case when $2::boolean then now() else last_spend_at end
  where user_id = $1::uuid returning user_id`;
/** The pepper-rotation re-hash, only while the row still has the version it was verified with. */
export const PIN_REHASH_SQL = `update authsec.pins set pin_hash = $2::text, pepper_version = $3::int
  where user_id = $1::uuid and pepper_version = $4::int returning user_id`;
export const PIN_REPLACE_SQL = `update authsec.pins set pin_hash = $2::text, pepper_version = $3::int,
  reset_at = now(), failed_attempts = 0, locked_at = null, reset_required_at = null
  where user_id = $1::uuid returning user_id`;
/** Single use (CLAUDE.md "Rules for what comes next"): one atomic update, live and unused only. */
export const LINK_USE_SQL = `update authsec.secure_links set used_at = now()
  where id = $1::uuid and used_at is null and expires_at > now()
  returning id, user_id, ref_type, ref_id, amount_cents, summary_hash`;
/** $7 the card amount, $10 the points (0 to 3), $11 the saved card or null (D-156). */
export const APPROVAL_INSERT_SQL = `insert into authsec.pin_approvals (id, approval_hash, link_id,
  user_id, ref_type, ref_id, amount_cents, summary_hash, expires_at, points_used, saved_card_id)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::int, $11::uuid)
  returning expires_at`;
/**
 * At redeem time the user ($2) still has a usable PIN (not LOCKED, not RESET_REQUIRED) and no
 * active freeze: a lock, an exposure or a "that wasn't me" between the PIN and the hold stops it.
 */
export const REDEEMABLE_USER = `not exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and (p.locked_at is not null or p.reset_required_at is not null))
    and not exists (select 1 from authsec.blocks b where b.subject_type = 'user'
      and b.subject_id = $2::text and b.kind = 'frozen' and b.lifted_at is null
      and (b.until is null or b.until > now()))`;
/**
 * Redeem once (§8): $1 the approval id's hash, $2 to $5 the bound fields, $6 the idempotency key,
 * $7 the points and $8 the saved card (null: none), both bound exactly, both ways (D-156).
 * Redeems a live, unredeemed, unvoided approval whose bound fields all match, for a user who may
 * still spend (REDEEMABLE_USER; the retry checks the same). When it returns no row,
 * APPROVAL_RETRY_SQL answers a retry: the same key and the same bound fields as the redemption
 * already made. Both run in one transaction; a concurrent redemption waits on the row lock, finds
 * it redeemed, and the retry statement (a new snapshot) then sees the committed key.
 */
export const APPROVAL_REDEEM_SQL = `update authsec.pin_approvals set redeemed_at = now(), redeem_key = $6::text
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and ${REDEEMABLE_USER}
  returning id`;
export const APPROVAL_RETRY_SQL = `select id from authsec.pin_approvals
  where approval_hash = $1::text and user_id = $2::uuid and ref_type = $3::text
    and ref_id = $4::uuid and amount_cents = $5::int and redeem_key = $6::text
    and points_used = $7::int and saved_card_id is not distinct from $8::uuid
    and voided_at is null and ${REDEEMABLE_USER}`;
/** What the post-reset cap counts since $2: approvals redeemed, or still live. */
export const APPROVAL_SPENT_SQL = `select coalesce(sum(amount_cents), 0)::int as spent
  from authsec.pin_approvals
  where user_id = $1::uuid and created_at >= $2::timestamptz
    and voided_at is null and (redeemed_at is not null or expires_at > now())`;
/**
 * The user's ACTIVE blocks of these kinds (not lifted, `until` not passed), for every read that
 * decides access; never "the newest N of any state", so old rows cannot hide an active one.
 */
export const ACTIVE_BLOCKS_SQL = `select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks
  where subject_type = 'user' and subject_id = $1::text and kind = any($2::text[])
    and lifted_at is null and (until is null or until > now())
  order by set_at desc, id desc`;
/** A reset voids the user's open approvals: one made with the old PIN never outlives it. */
export const APPROVALS_VOID_SQL = `update authsec.pin_approvals set voided_at = now()
  where user_id = $1::uuid and redeemed_at is null and voided_at is null
  returning id`;

// The Vault (D-156; infra/db/migrations/0036; infra/db/tests/36_authsec_vault.sql runs each
// verbatim).

/** One more wrong try typed on a `vault` link, kept until it expires (D-156 item 10). */
export const VAULT_WRONG_PIN_SQL = `update authsec.secure_links set wrong_pins = least(wrong_pins + 1, 5)
  where id = $1::uuid and purpose = 'vault' returning id`;
/** A PIN reset clears the tries kept on the user's `vault` links (D-156 item 13). */
export const VAULT_WRONG_PINS_CLEAR_SQL = `update authsec.secure_links set wrong_pins = 0
  where user_id = $1::uuid and purpose = 'vault' and wrong_pins > 0 returning id`;
export const VAULT_PASS_INSERT_SQL = `insert into authsec.vault_passes (id, pass_hash, link_id,
  user_id, action, card_id, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::uuid,
    now() + make_interval(mins => $7::int))
  returning expires_at`;
/**
 * A PIN reset voids the user's Vault passes still within their 5 minutes (D-156 item 11): unredeemed
 * ones, and redeemed ones too, so their same-key retry answers no once the PIN was reset since.
 */
export const VAULT_PASSES_VOID_SQL = `update authsec.vault_passes set voided_at = now()
  where user_id = $1::uuid and voided_at is null and expires_at > now()
  returning id`;
/**
 * At redeem time the user ($2) has a PIN that is neither LOCKED nor RESET_REQUIRED (D-156 item 6),
 * no active SIM-change block or `inactive_reset` closes the Vault (D-156 item 15, any action), and
 * for a change ($3 not `open`) the Vault is not read-only: no active freeze or post-reset cap either
 * (D-089 readings, D-156 item 14; src/vault.ts `READ_ONLY`, `VAULT_CLOSED_KINDS`). The blocks are
 * matched on the uuid's own text (`($2::uuid)::text`, lower-case), as they are stored, so the case
 * of the id given never matters.
 */
export const VAULT_REDEEMABLE = `exists (select 1 from authsec.pins p where p.user_id = $2::uuid
      and p.locked_at is null and p.reset_required_at is null)
    and not exists (select 1 from authsec.blocks b
      where b.subject_type = 'user' and b.subject_id = ($2::uuid)::text
      and (b.kind in ('sim_change', 'inactive_reset')
        or ($3::text <> 'open' and b.kind in ('frozen', 'post_reset_cap')))
      and b.lifted_at is null and (b.until is null or b.until > now()))`;
/**
 * Redeem a Vault pass once: $1 the pass's hash, $2 the user, $3 the action, $4 the card (null for
 * `open` and `add_card`), $5 the wallet's key. When it returns no row, VAULT_PASS_RETRY_SQL answers
 * the wallet's retry with the same key, only within the pass's 5 minutes. Both run in one
 * transaction, as the approval's pair.
 */
export const VAULT_PASS_REDEEM_SQL = `update authsec.vault_passes set redeemed_at = now(), redeem_key = $5::text
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid
    and redeemed_at is null and voided_at is null and expires_at > now()
    and ${VAULT_REDEEMABLE}
  returning id`;
export const VAULT_PASS_RETRY_SQL = `select id from authsec.vault_passes
  where pass_hash = $1::text and user_id = $2::uuid and action = $3::text
    and card_id is not distinct from $4::uuid and redeem_key = $5::text
    and voided_at is null and expires_at > now()
    and ${VAULT_REDEEMABLE}`;

export const BLOCK_INSERT_SQL = `insert into authsec.blocks (id, subject_type, subject_id, kind, until)
  values ($1::uuid, 'user', $2::text, $3::text, $4::timestamptz) returning id`;
export const BLOCKS_LIFT_SQL = `update authsec.blocks set lifted_at = now()
  where subject_type = 'user' and subject_id = $1::text and kind = any($2::text[])
    and lifted_at is null and (until is null or until > now())
  returning kind`;

// Slice 3 (infra/db/migrations/0009; infra/db/tests/09_authsec_slice3.sql runs each verbatim):
// link creation, one-time codes, freezes and lifts.

/** Serialises one subject's counted requests (the link cap, the code sends) inside a transaction. */
export const SUBJECT_LOCK_SQL = `select true as locked from pg_advisory_xact_lock(hashtextextended($1::text, 0))`;
/** The link an issuer already created under this idempotency key, if any. */
export const LINK_ISSUED_SQL = `select id, user_id, purpose, ref_type, ref_id, amount_cents, summary_hash
  from authsec.secure_links where issued_by = $1::text and idempotency_key = $2::text`;
/** A retried create gets a new token for the same link, only while nobody has used or confirmed it. */
export const LINK_REKEY_SQL = `update authsec.secure_links set token_hash = $2::text
  where id = $1::uuid and used_at is null and otp_verified_at is null and expires_at > now()
  returning expires_at`;
/** The link cap (D-081 C13, D-082 3.11): links of these purposes an issuer created for the user lately. */
export const LINK_COUNT_SQL = `select count(*)::int as n from authsec.secure_links
  where user_id = $1::uuid and purpose = any($2::text[]) and issued_by = $3::text
    and created_at > now() - make_interval(mins => $4::int)`;
export const LINK_LIVE_SQL = `select exists (select 1 from authsec.secure_links
  where user_id = $1::uuid and purpose = $2::text and used_at is null and expires_at > now()) as live`;
export const LINK_INSERT_SQL = `insert into authsec.secure_links (id, token_hash, user_id, purpose,
  ref_type, ref_id, amount_cents, summary_hash, expires_at, issued_by, idempotency_key)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(mins => $9::int), $10::text, $11::text)
  on conflict (issued_by, idempotency_key) where idempotency_key is not null do nothing
  returning expires_at`;
/** Voiding is a use that nobody made: every single-use check already refuses it. $3 null = any issuer. */
export const LINKS_VOID_SQL = `update authsec.secure_links set used_at = now(), voided_at = now()
  where user_id = $1::uuid and purpose = any($2::text[]) and used_at is null and expires_at > now()
    and ($3::text is null or issued_by = $3::text)
  returning id`;
/**
 * The booking pages (D-169 M2; infra/db/tests/40_authsec_booking_link_queries.sql runs it
 * verbatim): one user's live links of one purpose and ref end; voided as well when $5.
 */
export const LINKS_REF_END_SQL = `update authsec.secure_links set used_at = now(),
    voided_at = case when $5::boolean then now() else null end
  where user_id = $1::uuid and purpose = $2::text and ref_type = $3::text and ref_id = $4::uuid
    and used_at is null and expires_at > now()
  returning id`;
/** `consumeSecureLinks`' kept answer for (user, key) (migration 0042; D-172). */
export const CONSUMPTION_SQL = `select ref_id, consumed from authsec.link_consumptions
  where user_id = $1::uuid and idempotency_key = $2::text`;
/** A plain insert, never `on conflict`: a racing same-key call gets 23505 and rolls back (D-172 item 6). */
export const CONSUMPTION_INSERT_SQL = `insert into authsec.link_consumptions
    (user_id, idempotency_key, purpose, ref_type, ref_id, consumed)
  values ($1::uuid, $2::text, $3::text, $4::text, $5::uuid, $6::integer)`;

/** True for the 23505 a racing same-key consume gets on `link_consumptions_key`, nothing else. */
export function isConsumptionKeyTaken(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const { code, constraint } = error as { code?: unknown; constraint?: unknown };
  return code === "23505" && constraint === "link_consumptions_key";
}
export const FREEZE_INSERT_SQL = `insert into authsec.blocks (id, subject_type, subject_id, kind, cause)
  values ($1::uuid, 'user', $2::text, 'frozen', $3::text) returning id`;
export const FREEZES_ACTIVE_SQL = `select id, cause, set_at from authsec.blocks
  where subject_type = 'user' and subject_id = $1::text and kind = 'frozen'
    and lifted_at is null and (until is null or until > now())
  order by set_at, id for update`;
/**
 * SIM-change blocks staff have not lifted, set since $2 (the last reset; null = ever) and still
 * running at $3 (the freeze's set_at).
 */
export const SIM_UNLIFTED_SQL = `select count(*)::int as n from authsec.blocks
  where subject_type = 'user' and subject_id = $1::text and kind = 'sim_change'
    and lifted_by is null and ($2::timestamptz is null or set_at >= $2::timestamptz)
    and (until is null or until > $3::timestamptz)`;
/** The owner's own unfreeze lifts only their own "That wasn't me" freezes. */
export const FREEZES_LIFT_OWN_SQL = `update authsec.blocks set lifted_at = now()
  where subject_type = 'user' and subject_id = $1::text and kind = 'frozen' and cause = 'not_me'
    and lifted_at is null and (until is null or until > now())
  returning id`;
export const BLOCK_FOR_UPDATE_SQL = `select id, subject_type, subject_id, kind, set_at, until, lifted_at,
  lifted_by, cause, lift_key from authsec.blocks where id = $1::uuid for update`;
export const BLOCK_LIFT_SQL = `update authsec.blocks set lifted_at = now(), lifted_by = $2::uuid,
  reason = $3::text, lift_key = $4::text
  where id = $1::uuid and lifted_at is null and (until is null or until > now())
  returning id`;
export const SECURITY_EVENT_SQL = `insert into authsec.security_events (id, subject_type, subject_id, kind, detail)
  values ($1::uuid, $2::text, $3::text, $4::text, $5::jsonb) returning id`;
export const OTP_COLUMNS = `id, phone_e164, user_id, link_id, purpose, code_hash, created_at, expires_at,
  attempts, consumed_at`;
/** The send limit (§9): codes started for this number within the window. */
export const OTP_COUNT_SQL = `select count(*)::int as n from authsec.otp_challenges
  where phone_e164 = $1::text and created_at > now() - make_interval(mins => $2::int)`;
export const OTP_BY_KEY_SQL = `select ${OTP_COLUMNS} from authsec.otp_challenges
  where phone_e164 = $1::text and idempotency_key = $2::text`;
export const OTP_CANCEL_OPEN_SQL = `update authsec.otp_challenges set consumed_at = now()
  where phone_e164 = $1::text and purpose = $2::text and link_id is not distinct from $3::uuid
    and consumed_at is null and expires_at > now()
  returning id`;
export const OTP_INSERT_SQL = `insert into authsec.otp_challenges (id, phone_e164, user_id, link_id,
  purpose, code_hash, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::uuid, $5::text, $6::text, $7::text,
    now() + make_interval(mins => $8::int))
  returning expires_at`;
export const OTP_FOR_UPDATE_SQL = `select ${OTP_COLUMNS} from authsec.otp_challenges where id = $1::uuid for update`;
/** One more wrong try; at $2 tries the challenge is spent. A spent challenge is never counted again. */
/** D-106: wrong holder PINs on a number's codes over 24 hours (its own cap, never the PIN lock). */
export const HOLDER_PIN_FAILURES_SQL = `select coalesce(sum(holder_pin_failures), 0)::int as n
    from authsec.otp_challenges
    where phone_e164 = $1 and created_at > now() - interval '24 hours'`;
export const HOLDER_PIN_FAIL_SQL = `update authsec.otp_challenges
    set holder_pin_failures = holder_pin_failures + 1
    where id = $1::uuid and consumed_at is null
    returning id`;
export const OTP_FAIL_SQL = `update authsec.otp_challenges set attempts = attempts + 1,
  consumed_at = case when attempts + 1 >= $2::int then now() else null end
  where id = $1::uuid and consumed_at is null
  returning attempts, consumed_at is not null as spent`;
export const OTP_CONSUME_SQL = `update authsec.otp_challenges set consumed_at = now()
  where id = $1::uuid and consumed_at is null and expires_at > now() returning id`;
export const LINK_OTP_VERIFIED_SQL = `update authsec.secure_links set otp_verified_at = now()
  where id = $1::uuid and used_at is null and expires_at > now() returning id`;

// Slice 4 (infra/db/migrations/0010; infra/db/tests/10_authsec_staff_approvals.sql runs each
// verbatim): staff approvals (docs/ALGORITHMS.md §20).

/** A staff approval, $9 hours; a second one under the same staff member's key adds nothing. */
export const STAFF_APPROVAL_INSERT_SQL = `insert into authsec.staff_approvals (id, approval_hash,
  staff_id, action, ref_type, ref_id, amount_cents, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(hours => $9::int))
  on conflict (staff_id, idempotency_key) do nothing
  returning expires_at`;
/** An approval with its approver's role now (none when their record is gone). */
export const STAFF_APPROVAL_COLUMNS = `a.id, a.approval_hash, a.staff_id, a.action, a.ref_type,
  a.ref_id, a.amount_cents, a.expires_at, a.redeemed_at, a.redeem_key, a.redeemed_with,
  a.voided_at, r.role as approver_role
  from authsec.staff_approvals a left join authsec.staff_roles r on r.auth_user_id = a.staff_id`;
export const STAFF_APPROVAL_BY_KEY_SQL = `select ${STAFF_APPROVAL_COLUMNS}
  where a.staff_id = $1::uuid and a.idempotency_key = $2::text`;
/**
 * The approvals of one redemption, locked (only the approvals, never the staff records), in id
 * order, so two overlapping redemptions take their locks in the same order (review fix 6).
 */
export const STAFF_APPROVALS_FOR_UPDATE_SQL = `select ${STAFF_APPROVAL_COLUMNS}
  where a.approval_hash = any($1::text[]) order by a.id for update of a`;
/** The ids (hashes) already redeemed under a key, the lift's ($2 true) or the wallet's (review fix 7). */
export const STAFF_APPROVALS_BY_REDEEM_KEY_SQL = `select approval_hash from authsec.staff_approvals
  where redeem_key = $1::text and (action = 'lift_block') = $2::boolean`;
/** A new incident on these blocks (a re-freeze) voids their open lift approvals (review fix 5). */
export const STAFF_LIFT_APPROVALS_VOID_SQL = `update authsec.staff_approvals set voided_at = now()
  where action = 'lift_block' and ref_id = any($1::uuid[]) and redeemed_at is null
    and voided_at is null
  returning id`;
/** Redeems live, unredeemed approvals together; the caller checks that every one was. */
export const STAFF_APPROVALS_REDEEM_SQL = `update authsec.staff_approvals set redeemed_at = now(),
  redeem_key = $2::text, redeemed_with = $3::int
  where id = any($1::uuid[]) and redeemed_at is null and voided_at is null
    and expires_at > now()
  returning id`;
/** D-026: the refunds a staff member approved alone (redeemed with one approval) in $2 hours. */
export const STAFF_SOLO_SQL = `select coalesce(sum(amount_cents), 0)::int as solo
  from authsec.staff_approvals
  where staff_id = $1::uuid and action = 'refund' and redeemed_with = 1
    and redeemed_at > now() - make_interval(hours => $2::int)`;

const CountRecord = z.object({ n: z.int().min(0) });
const LiveRecord = z.object({ live: z.boolean() });
const IdRecord = z.object({ id: Id });
const ConsumptionRecord = z.object({ ref_id: Id, consumed: z.int().nonnegative() });
const IssuedRecord = z.object({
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
  summary_hash: z
    .string()
    .nullable()
    .transform((value) => value ?? undefined),
});
const Optional = <T extends z.ZodType>(schema: T) =>
  schema.nullable().transform((value) => value ?? undefined);
const FreezeRecord = z.object({ id: Id, cause: Optional(z.string()), set_at: Time });
const LockedBlockRecord = BlockRecord.extend({
  lifted_by: Optional(Id),
  cause: Optional(z.string()),
  lift_key: Optional(z.string()),
});
const OtpRecord = z.object({
  id: Id,
  phone_e164: z.string(),
  user_id: Optional(Id),
  link_id: Optional(Id),
  purpose: OtpPurpose,
  code_hash: z.string(),
  created_at: Time,
  expires_at: Time,
  attempts: z.int().min(0),
  consumed_at: OptionalTime,
});
const OtpFailRecord = z.object({ attempts: z.int().min(0), spent: z.boolean() });
const StaffApprovalRecord = z.object({
  id: Id,
  approval_hash: z.string().regex(/^[0-9a-f]{64}$/),
  staff_id: Id,
  action: StaffApprovalAction,
  ref_type: z.enum(["order", "booking", "block", "chargeback", "user"]),
  ref_id: Id,
  amount_cents: Optional(z.int().min(0)),
  expires_at: Time,
  redeemed_at: OptionalTime,
  redeem_key: Optional(z.string()),
  redeemed_with: Optional(z.int().min(1).max(2)),
  voided_at: OptionalTime,
  approver_role: Optional(StaffRole),
});
const SoloRecord = z.object({ solo: z.int().min(0) });
const HashRecord = z.object({ approval_hash: z.string().regex(/^[0-9a-f]{64}$/) });

function staffApprovalOf(raw: unknown): StaffApprovalRow {
  const row = StaffApprovalRecord.parse(raw);
  return {
    id: row.id,
    approvalHash: row.approval_hash,
    staffId: row.staff_id,
    action: row.action,
    refType: row.ref_type,
    refId: row.ref_id,
    amountCents: row.amount_cents,
    expiresAt: row.expires_at,
    redeemedAt: row.redeemed_at,
    redeemKey: row.redeem_key,
    redeemedWith: row.redeemed_with,
    voidedAt: row.voided_at,
    approverRole: row.approver_role,
  };
}

function otpOf(raw: unknown): OtpRow {
  const row = OtpRecord.parse(raw);
  return {
    id: row.id,
    phoneE164: row.phone_e164,
    userId: row.user_id,
    linkId: row.link_id,
    purpose: row.purpose,
    codeHash: row.code_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    attempts: row.attempts,
    consumedAt: row.consumed_at,
  };
}

const PinRecord = z.object({
  user_id: Id,
  pin_hash: z.string(),
  pepper_version: z.int().min(1).max(9),
  set_at: Time,
  failed_attempts: z.int().min(0),
  locked_at: OptionalTime,
  reset_required_at: OptionalTime,
  reset_at: OptionalTime,
  last_verified_at: OptionalTime,
  last_spend_at: OptionalTime,
});
const UsedLinkRecord = z.object({
  id: Id,
  user_id: Id,
  ref_type: z
    .enum(["order", "booking"])
    .nullable()
    .transform((value) => value ?? undefined),
  ref_id: Id.nullable().transform((value) => value ?? undefined),
  amount_cents: z
    .int()
    .nullable()
    .transform((value) => value ?? undefined),
  summary_hash: z
    .string()
    .nullable()
    .transform((value) => value ?? undefined),
});
const FailedRecord = z.object({ failed_attempts: z.int(), locked: z.boolean() });
const SpentRecord = z.object({ spent: z.int().min(0) });
const ExpiresRecord = z.object({ expires_at: Time });
const KindRecord = z.object({ kind: BlockKind });

function pinOf(raw: unknown): PinRow {
  const row = PinRecord.parse(raw);
  return {
    userId: row.user_id,
    pinHash: row.pin_hash,
    pepperVersion: row.pepper_version,
    setAt: row.set_at,
    failedAttempts: row.failed_attempts,
    lockedAt: row.locked_at,
    resetRequiredAt: row.reset_required_at,
    resetAt: row.reset_at,
    lastVerifiedAt: row.last_verified_at,
    lastSpendAt: row.last_spend_at,
  };
}

const authsecOutbox = postgresOutbox("authsec");
const sqlOf = (db: Queryable): SqlTx => ({
  query: async (text, params) =>
    (await db.query(text, params ?? [])).rows as readonly Record<string, unknown>[],
});

function pinTx(db: Queryable): PinTx {
  const sqlTx = sqlOf(db);
  return {
    async pinForUpdate(userId) {
      const { rows } = await db.query(PIN_FOR_UPDATE_SQL, [userId]);
      return rows[0] === undefined ? undefined : pinOf(rows[0]);
    },
    async activeBlocks(userId, kinds) {
      const { rows } = await db.query(ACTIVE_BLOCKS_SQL, [userId, [...kinds]]);
      return rows.map(blockOf);
    },
    async spentSince(userId, since) {
      const { rows } = await db.query(APPROVAL_SPENT_SQL, [userId, since.toISOString()]);
      return SpentRecord.parse(rows[0]).spent;
    },
    async insertPin(userId, phc, pepperVersion) {
      const { rows } = await db.query(PIN_INSERT_SQL, [userId, phc, pepperVersion]);
      return rows.length === 1;
    },
    async recordFailure(userId, lockAt) {
      const { rows } = await db.query(PIN_FAILED_SQL, [userId, lockAt]);
      const row = FailedRecord.parse(rows[0]);
      return { failedAttempts: row.failed_attempts, locked: row.locked };
    },
    async recordSuccess(userId, spend) {
      await db.query(PIN_VERIFIED_SQL, [userId, spend]);
    },
    async rehash(userId, phc, pepperVersion, fromVersion) {
      await db.query(PIN_REHASH_SQL, [userId, phc, pepperVersion, fromVersion]);
    },
    async replacePin(userId, phc, pepperVersion) {
      await db.query(PIN_REPLACE_SQL, [userId, phc, pepperVersion]);
    },
    async useLink(linkId) {
      const { rows } = await db.query(LINK_USE_SQL, [linkId]);
      if (rows[0] === undefined) return undefined;
      const row = UsedLinkRecord.parse(rows[0]);
      return {
        id: row.id,
        userId: row.user_id,
        refType: row.ref_type,
        refId: row.ref_id,
        amountCents: row.amount_cents,
        summaryHash: row.summary_hash,
      };
    },
    async insertApproval(approval) {
      const { rows } = await db.query(APPROVAL_INSERT_SQL, [
        approval.id,
        approval.approvalHash,
        approval.linkId,
        approval.userId,
        approval.refType,
        approval.refId,
        approval.amountCents,
        approval.summaryHash,
        approval.validMinutes,
        approval.pointsUsed,
        approval.savedCardId ?? null,
      ]);
      return { expiresAt: ExpiresRecord.parse(rows[0]).expires_at };
    },
    async voidApprovals(userId) {
      const { rows } = await db.query(APPROVALS_VOID_SQL, [userId]);
      return rows.length;
    },
    async countVaultWrongPin(linkId) {
      const { rows } = await db.query(VAULT_WRONG_PIN_SQL, [linkId]);
      if (rows.length !== 1) throw new Error("authsec: no vault link to count on");
    },
    async insertVaultPass(pass) {
      const { rows } = await db.query(VAULT_PASS_INSERT_SQL, [
        pass.id,
        pass.passHash,
        pass.linkId,
        pass.userId,
        pass.action,
        pass.cardId ?? null,
        pass.validMinutes,
      ]);
      return { expiresAt: ExpiresRecord.parse(rows[0]).expires_at };
    },
    async voidVaultPasses(userId) {
      const { rows } = await db.query(VAULT_PASSES_VOID_SQL, [userId]);
      return rows.length;
    },
    async clearVaultWrongPins(userId) {
      const { rows } = await db.query(VAULT_WRONG_PINS_CLEAR_SQL, [userId]);
      return rows.length;
    },
    async insertBlock(userId, kind, until) {
      await db.query(BLOCK_INSERT_SQL, [uuidv7(), userId, kind, until?.toISOString() ?? null]);
    },
    async liftBlocks(userId, kinds) {
      const { rows } = await db.query(BLOCKS_LIFT_SQL, [userId, [...kinds]]);
      return rows.map((raw) => KindRecord.parse(raw).kind);
    },
    async writeEvent(envelope) {
      await authsecOutbox.insert(sqlTx, envelope);
    },
    async lockSubject(key) {
      await db.query(SUBJECT_LOCK_SQL, [key]);
    },
    async findIssuedLink(issuedBy, idempotencyKey) {
      const { rows } = await db.query(LINK_ISSUED_SQL, [issuedBy, idempotencyKey]);
      if (rows[0] === undefined) return undefined;
      const row = IssuedRecord.parse(rows[0]);
      return {
        id: row.id,
        userId: row.user_id,
        purpose: row.purpose,
        refType: row.ref_type,
        refId: row.ref_id,
        amountCents: row.amount_cents,
        summaryHash: row.summary_hash,
      };
    },
    async rekeyLink(linkId, tokenHash) {
      const { rows } = await db.query(LINK_REKEY_SQL, [linkId, tokenHash]);
      return rows[0] === undefined
        ? undefined
        : { expiresAt: ExpiresRecord.parse(rows[0]).expires_at };
    },
    async countLinks(userId, purposes, issuedBy, sinceMinutes) {
      const { rows } = await db.query(LINK_COUNT_SQL, [
        userId,
        [...purposes],
        issuedBy,
        sinceMinutes,
      ]);
      return CountRecord.parse(rows[0]).n;
    },
    async liveLinkExists(userId, purpose) {
      const { rows } = await db.query(LINK_LIVE_SQL, [userId, purpose]);
      return LiveRecord.parse(rows[0]).live;
    },
    async insertLink(link) {
      const { rows } = await db.query(LINK_INSERT_SQL, [
        link.id,
        link.tokenHash,
        link.userId,
        link.purpose,
        link.refType ?? null,
        link.refId ?? null,
        link.amountCents ?? null,
        link.summaryHash ?? null,
        link.validMinutes,
        link.issuedBy,
        link.idempotencyKey,
      ]);
      return rows[0] === undefined
        ? undefined
        : { expiresAt: ExpiresRecord.parse(rows[0]).expires_at };
    },
    async voidLinks(userId, purposes, issuedBy) {
      const { rows } = await db.query(LINKS_VOID_SQL, [userId, [...purposes], issuedBy ?? null]);
      return rows.length;
    },
    async endRefLinks(userId, purpose, refType, refId, voided) {
      const values = [userId, purpose, refType, refId, voided];
      return (await db.query(LINKS_REF_END_SQL, values)).rows.length;
    },
    async findConsumption(userId, idempotencyKey) {
      const { rows } = await db.query(CONSUMPTION_SQL, [userId, idempotencyKey]);
      if (rows[0] === undefined) return undefined;
      const row = ConsumptionRecord.parse(rows[0]);
      return { refId: row.ref_id, consumed: row.consumed };
    },
    async insertConsumption(row) {
      await db.query(CONSUMPTION_INSERT_SQL, [
        row.userId,
        row.idempotencyKey,
        row.purpose,
        row.refType,
        row.refId,
        row.consumed,
      ]);
    },
    async insertFreeze(userId, cause) {
      const { rows } = await db.query(FREEZE_INSERT_SQL, [uuidv7(), userId, cause]);
      return IdRecord.parse(rows[0]).id;
    },
    async activeFreezes(userId) {
      const { rows } = await db.query(FREEZES_ACTIVE_SQL, [userId]);
      return rows.map((raw) => {
        const row = FreezeRecord.parse(raw);
        return { id: row.id, cause: row.cause, setAt: row.set_at };
      });
    },
    async unliftedSimChanges(userId, since, runningAt) {
      const { rows } = await db.query(SIM_UNLIFTED_SQL, [
        userId,
        since?.toISOString() ?? null,
        runningAt.toISOString(),
      ]);
      return CountRecord.parse(rows[0]).n;
    },
    async liftOwnFreezes(userId) {
      const { rows } = await db.query(FREEZES_LIFT_OWN_SQL, [userId]);
      return rows.map((raw) => IdRecord.parse(raw).id);
    },
    async blockForUpdate(blockId) {
      const { rows } = await db.query(BLOCK_FOR_UPDATE_SQL, [blockId]);
      if (rows[0] === undefined) return undefined;
      const row = LockedBlockRecord.parse(rows[0]);
      return {
        ...blockOf(rows[0]),
        liftedBy: row.lifted_by,
        cause: row.cause,
        liftKey: row.lift_key,
      };
    },
    async liftBlock(blockId, staffId, reason, liftKey) {
      const { rows } = await db.query(BLOCK_LIFT_SQL, [blockId, staffId, reason, liftKey]);
      return rows.length === 1;
    },
    async insertSecurityEvent(event) {
      await db.query(SECURITY_EVENT_SQL, [
        uuidv7(),
        event.subjectType,
        event.subjectId,
        event.kind,
        JSON.stringify(event.detail),
      ]);
    },
    async voidPasskeyTickets(userId) {
      return (await db.query(PASSKEY_TICKETS_VOID_SQL, [userId])).rows.length;
    },
    async cancelPendingFactors(userId, by) {
      await db.query(FACTOR_CANCEL_PENDING_SQL, [userId, by]);
      await db.query(EMAIL_CANCELLED_REMOVE_SQL, [userId]);
      return (await db.query(EMAILS_DROPPABLE_SQL, [userId])).rows.map(
        (row) => IdRecord.parse(row).id,
      );
    },
    async removeFactors(userId, factor) {
      if (factor === "passkey") return (await db.query(PASSKEYS_REMOVE_SQL, [userId])).rows.length;
      const removed = (await db.query(EMAILS_REMOVE_SQL, [userId])).rows.map((row) =>
        RemovedEmailRecord.parse(row),
      );
      for (const row of removed) {
        if (row.confirm_link_id !== null) {
          await db.query(EMAIL_CONFIRM_LINK_VOID_SQL, [row.confirm_link_id]);
        }
        await db.query(EMAIL_REMOVED_CANCEL_SQL, [row.id]);
      }
      return removed.length;
    },
    async factorPagesLimited(userId) {
      const { rows } = await db.query(FACTOR_PAGES_LIMITED_SQL, [userId]);
      return z.object({ limited: z.boolean() }).parse(rows[0]).limited;
    },
    async voidEmailCodes(userId) {
      return (await db.query(EMAIL_CODES_VOID_SQL, [userId])).rows.length;
    },
    async otpCountSince(phoneE164, sinceMinutes) {
      const { rows } = await db.query(OTP_COUNT_SQL, [phoneE164, sinceMinutes]);
      return CountRecord.parse(rows[0]).n;
    },
    async otpByKey(phoneE164, idempotencyKey) {
      const { rows } = await db.query(OTP_BY_KEY_SQL, [phoneE164, idempotencyKey]);
      return rows[0] === undefined ? undefined : otpOf(rows[0]);
    },
    async otpCancelOpen(phoneE164, purpose, linkId) {
      const { rows } = await db.query(OTP_CANCEL_OPEN_SQL, [phoneE164, purpose, linkId ?? null]);
      return rows.length;
    },
    async otpInsert(otp) {
      const { rows } = await db.query(OTP_INSERT_SQL, [
        otp.id,
        otp.phoneE164,
        otp.userId ?? null,
        otp.linkId ?? null,
        otp.purpose,
        otp.codeHash,
        otp.idempotencyKey,
        otp.validMinutes,
      ]);
      return { expiresAt: ExpiresRecord.parse(rows[0]).expires_at };
    },
    async otpForUpdate(challengeId) {
      const { rows } = await db.query(OTP_FOR_UPDATE_SQL, [challengeId]);
      return rows[0] === undefined ? undefined : otpOf(rows[0]);
    },
    async holderPinFailures(phoneE164) {
      const { rows } = await db.query(HOLDER_PIN_FAILURES_SQL, [phoneE164]);
      return (rows[0] as { n: number } | undefined)?.n ?? 0;
    },
    async holderPinFail(challengeId, phoneE164) {
      const counted = await db.query(HOLDER_PIN_FAIL_SQL, [challengeId]);
      if (counted.rows.length !== 1) throw new Error("no challenge to count");
      const { rows } = await db.query(HOLDER_PIN_FAILURES_SQL, [phoneE164]);
      return (rows[0] as { n: number } | undefined)?.n ?? 0;
    },
    async otpFail(challengeId, maxAttempts) {
      const { rows } = await db.query(OTP_FAIL_SQL, [challengeId, maxAttempts]);
      return OtpFailRecord.parse(rows[0]);
    },
    async otpConsume(challengeId) {
      const { rows } = await db.query(OTP_CONSUME_SQL, [challengeId]);
      return rows.length === 1;
    },
    async linkOtpVerified(linkId) {
      const { rows } = await db.query(LINK_OTP_VERIFIED_SQL, [linkId]);
      return rows.length === 1;
    },
    async insertStaffApproval(approval) {
      const { rows } = await db.query(STAFF_APPROVAL_INSERT_SQL, [
        approval.id,
        approval.approvalHash,
        approval.staffId,
        approval.action,
        approval.refType,
        approval.refId,
        approval.amountCents ?? null,
        approval.idempotencyKey,
        approval.validHours,
      ]);
      return rows[0] === undefined
        ? undefined
        : { expiresAt: ExpiresRecord.parse(rows[0]).expires_at };
    },
    async staffApprovalByKey(staffId, idempotencyKey) {
      const { rows } = await db.query(STAFF_APPROVAL_BY_KEY_SQL, [staffId, idempotencyKey]);
      return rows[0] === undefined ? undefined : staffApprovalOf(rows[0]);
    },
    async staffApprovalsForUpdate(approvalHashes) {
      const { rows } = await db.query(STAFF_APPROVALS_FOR_UPDATE_SQL, [[...approvalHashes]]);
      return rows.map(staffApprovalOf);
    },
    async staffApprovalHashesByRedeemKey(redeemKey, lift) {
      const { rows } = await db.query(STAFF_APPROVALS_BY_REDEEM_KEY_SQL, [redeemKey, lift]);
      return rows.map((raw) => HashRecord.parse(raw).approval_hash);
    },
    async voidLiftApprovals(blockIds) {
      const { rows } = await db.query(STAFF_LIFT_APPROVALS_VOID_SQL, [[...blockIds]]);
      return rows.length;
    },
    async redeemStaffApprovals(ids, redeemKey, redeemedWith) {
      const { rows } = await db.query(STAFF_APPROVALS_REDEEM_SQL, [
        [...ids],
        redeemKey,
        redeemedWith,
      ]);
      return rows.length;
    },
    async staffSoloRefundsSince(staffId, hours) {
      const { rows } = await db.query(STAFF_SOLO_SQL, [staffId, hours]);
      return SoloRecord.parse(rows[0]).solo;
    },
  };
}

const RemovedEmailRecord = z.object({ id: Id, confirm_link_id: Id.nullable() });

export function postgresPinStore(connect: Connect): PinStore {
  return {
    findPin: (userId) =>
      withSystemActor(connect, async (db) => {
        const { rows } = await db.query(PIN_SQL, [userId]);
        return rows[0] === undefined ? undefined : pinOf(rows[0]);
      }),
    transaction: (work, access = "write") =>
      withSystemActor(connect, (db) => work(pinTx(db)), access),
    redeemApproval: (approvalHash, bound, redeemKey) =>
      withSystemActor(
        connect,
        async (db) => {
          const values = [
            approvalHash,
            bound.userId,
            bound.refType,
            bound.refId,
            bound.amountCents,
            redeemKey,
            bound.pointsUsed,
            bound.savedCardId ?? null,
          ];
          if ((await db.query(APPROVAL_REDEEM_SQL, values)).rows.length === 1) return true;
          return (await db.query(APPROVAL_RETRY_SQL, values)).rows.length === 1;
        },
        "write",
      ),
    redeemVaultPass: (passHash, bound, redeemKey) =>
      withSystemActor(
        connect,
        async (db) => {
          const values = [passHash, bound.userId, bound.action, bound.cardId ?? null, redeemKey];
          if ((await db.query(VAULT_PASS_REDEEM_SQL, values)).rows.length === 1) return true;
          return (await db.query(VAULT_PASS_RETRY_SQL, values)).rows.length === 1;
        },
        "write",
      ),
  };
}

// Slice 5 (infra/db/migrations/0011; infra/db/tests/11_authsec_vendor_actions.sql runs each
// verbatim): vendor action links, action records and the step-up hour (§8, §14, §17, §18).

/** The phone's active step-up hour or staff-phone freeze: every vendor action is refused. */
export const PHONE_BLOCKS_SQL = `select id, subject_type, subject_id, kind, set_at, until, lifted_at
  from authsec.blocks
  where subject_type = 'staff_phone' and subject_id = $1::text
    and kind in ('step_up', 'staff_phone_frozen')
    and lifted_at is null and (until is null or until > now())
  order by set_at desc, id desc`;
export const VENDOR_STAFF_ONE_SQL = `select auth_user_id, vendor_id, staff_id, role, location_ids
  from authsec.vendor_staff_index where vendor_id = $1::uuid and staff_id = $2::uuid`;
export const VENDOR_LINK_COLUMNS = `id, action, staff_id, vendor_id, location_id, phone_e164, order_id,
  order_ref, store_name, locale, issued_by, created_at, expires_at, used_at, voided_at`;
export const VENDOR_LINK_BY_KEY_SQL = `select ${VENDOR_LINK_COLUMNS} from authsec.vendor_action_links
  where issued_by = $1::text and idempotency_key = $2::text`;
/** A retried create gets a new token for the same link, only while it is open. */
export const VENDOR_LINK_REKEY_SQL = `update authsec.vendor_action_links set token_hash = $2::text
  where id = $1::uuid and used_at is null and expires_at > now()
  returning expires_at`;
/** §17's re-prompt: a fresh link voids the phone's open links for the same action and target. */
export const VENDOR_LINKS_VOID_FOR_SQL = `update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and used_at is null and expires_at > now()
  returning id`;
/** The hourly cap: the phone's links for this action and target, whatever became of them. */
export const VENDOR_LINKS_RECENT_SQL = `select count(*)::int as n from authsec.vendor_action_links
  where phone_e164 = $1::text and action = $2::text
    and ((action = 'ready' and order_id = $3::uuid) or (action = 'pause' and location_id = $4::uuid))
    and created_at > now() - make_interval(mins => $5::int)`;
export const VENDOR_LINK_INSERT_SQL = `insert into authsec.vendor_action_links (id, token_hash, action,
  staff_id, vendor_id, location_id, phone_e164, order_id, order_ref, store_name, locale, issued_by,
  idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::uuid, $6::uuid, $7::text, $8::uuid, $9::text,
    $10::text, $11::text, $12::text, $13::text, now() + make_interval(mins => $14::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at`;
export const VENDOR_LINK_FIND_SQL = `select ${VENDOR_LINK_COLUMNS} from authsec.vendor_action_links
  where token_hash = $1::text`;
export const VENDOR_LINK_FOR_UPDATE_SQL = `select ${VENDOR_LINK_COLUMNS} from authsec.vendor_action_links
  where token_hash = $1::text for update`;
export const VENDOR_LINK_USE_SQL = `update authsec.vendor_action_links set used_at = now()
  where id = $1::uuid and used_at is null and expires_at > now()
  returning id`;
export const ACTION_RECORD_COLUMNS = `id, phone_e164, staff_id, actions, ref_type, ref_id, issued_by,
  created_at, expires_at, used_at, voided_at`;
export const ACTION_RECORD_BY_KEY_SQL = `select ${ACTION_RECORD_COLUMNS} from authsec.action_records
  where issued_by = $1::text and idempotency_key = $2::text`;
export const ACTION_RECORD_REKEY_SQL = `update authsec.action_records set button_token_hash = $2::text
  where id = $1::uuid and used_at is null and expires_at > now()
  returning expires_at`;
export const ACTION_RECORD_INSERT_SQL = `insert into authsec.action_records (id, button_token_hash,
  phone_e164, staff_id, actions, ref_type, ref_id, issued_by, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::text, $4::uuid, $5::text[], $6::text, $7::uuid, $8::text, $9::text,
    now() + make_interval(mins => $10::int))
  on conflict (issued_by, idempotency_key) do nothing
  returning expires_at`;
export const ACTION_RECORD_FOR_UPDATE_SQL = `select ${ACTION_RECORD_COLUMNS} from authsec.action_records
  where button_token_hash = $1::text for update`;
export const ACTION_RECORD_USE_SQL = `update authsec.action_records set used_at = now()
  where id = $1::uuid and used_at is null and expires_at > now()
  returning id`;
/** A retried signal (same phone and key) adds nothing. */
export const SIGNAL_INSERT_SQL = `insert into authsec.command_signals (id, phone_e164, kind, idempotency_key)
  values ($1::uuid, $2::text, $3::text, $4::text)
  on conflict (phone_e164, idempotency_key) do nothing
  returning id`;
/**
 * Signals within the window, and only after the end of the phone's latest step-up hour (lifted
 * early, or run out): nothing from before or during an hour starts the next one. Declines count
 * only after the phone's latest accept (D-090: "three declines in a row").
 */
export const SIGNAL_COUNT_SQL = `select count(*)::int as n from authsec.command_signals s
  where s.phone_e164 = $1::text and s.kind = $2::text
    and s.at > now() - make_interval(mins => $3::int)
    and s.at > coalesce((select max(coalesce(b.lifted_at, b.until, b.set_at)) from authsec.blocks b
      where b.subject_type = 'staff_phone' and b.subject_id = $1::text and b.kind = 'step_up'),
      '-infinity'::timestamptz)
    and ($2::text <> 'plain_decline' or s.at > coalesce((select max(a.at) from authsec.command_signals a
      where a.phone_e164 = $1::text and a.kind = 'accept'), '-infinity'::timestamptz))`;
/** Retention: signals older than the longest window, oldest first, in batches (0011's policy). */
export const SIGNAL_RETENTION_SQL = `delete from authsec.command_signals
  where id in (select id from authsec.command_signals
    where at < now() - make_interval(mins => $1::int)
    order by at limit $2::int)
  returning id`;
export const STEP_UP_INSERT_SQL = `insert into authsec.blocks (id, subject_type, subject_id, kind, until)
  values ($1::uuid, 'staff_phone', $2::text, 'step_up', now() + make_interval(mins => $3::int))
  returning id, until`;
/** A step-up hour starting voids what was texted to that number before it (D-081 C11, D-082 3.9). */
export const PHONE_LINKS_VOID_SQL = `update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where phone_e164 = $1::text and used_at is null and expires_at > now()
  returning id`;
export const PHONE_RECORDS_VOID_SQL = `update authsec.action_records set used_at = now(), voided_at = now()
  where phone_e164 = $1::text and used_at is null and expires_at > now()
  returning id`;
/** §17: a step ended by any door voids that ref's open links and records issued at or before it. */
export const REF_LINKS_VOID_SQL = `update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where $1::text = 'order' and order_id = $2::uuid and created_at <= $3::timestamptz
    and used_at is null and expires_at > now()
  returning id`;
export const REF_RECORDS_VOID_SQL = `update authsec.action_records set used_at = now(), voided_at = now()
  where ref_type = $1::text and ref_id = $2::uuid and created_at <= $3::timestamptz
    and used_at is null and expires_at > now()
  returning id`;
/** §17: any staff change for a member voids their open links and action records at once. */
export const STAFF_LINKS_VOID_SQL = `update authsec.vendor_action_links set used_at = now(), voided_at = now()
  where vendor_id = $1::uuid and staff_id = $2::uuid and used_at is null and expires_at > now()
  returning id`;
export const STAFF_RECORDS_VOID_SQL = `update authsec.action_records set used_at = now(), voided_at = now()
  where staff_id = $1::uuid and used_at is null and expires_at > now()
  returning id`;

const VendorLinkRecord = z.object({
  id: Id,
  action: z.enum(["ready", "pause"]),
  staff_id: Id,
  vendor_id: Id,
  location_id: Id,
  phone_e164: E164,
  order_id: Id.nullable().transform((value) => value ?? undefined),
  order_ref: OrderRef.nullable().transform((value) => value ?? undefined),
  store_name: StoreName,
  locale: Locale,
  issued_by: z.enum(["order-booking-service", "vendor-service"]),
  created_at: Time,
  expires_at: Time,
  used_at: OptionalTime,
  voided_at: OptionalTime,
});
const ActionRecordRecord = z.object({
  id: Id,
  phone_e164: E164,
  staff_id: Id,
  actions: z.array(VendorActionKind).min(1).max(2),
  ref_type: z
    .enum(["order", "booking", "location"])
    .nullable()
    .transform((value) => value ?? undefined),
  ref_id: Id.nullable().transform((value) => value ?? undefined),
  issued_by: z.enum(["agent-orchestrator", "notification-service"]),
  created_at: Time,
  expires_at: Time,
  used_at: OptionalTime,
  voided_at: OptionalTime,
});
const StepUpRecord = z.object({ id: Id, until: Time });

function vendorLinkOf(raw: unknown): VendorLinkRow {
  const row = VendorLinkRecord.parse(raw);
  return {
    id: row.id,
    action: row.action,
    staffId: row.staff_id,
    vendorId: row.vendor_id,
    locationId: row.location_id,
    phoneE164: row.phone_e164,
    orderId: row.order_id,
    orderRef: row.order_ref,
    storeName: row.store_name,
    locale: row.locale,
    issuedBy: row.issued_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    voidedAt: row.voided_at,
  };
}

function actionRecordOf(raw: unknown): ActionRecordRow {
  const row = ActionRecordRecord.parse(raw);
  return {
    id: row.id,
    phoneE164: row.phone_e164,
    staffId: row.staff_id,
    actions: row.actions,
    refType: row.ref_type,
    refId: row.ref_id,
    issuedBy: row.issued_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    voidedAt: row.voided_at,
  };
}

const expiresOf = (rows: readonly unknown[]): { expiresAt: Date } | undefined =>
  rows[0] === undefined ? undefined : { expiresAt: ExpiresRecord.parse(rows[0]).expires_at };

function vendorTx(db: Queryable): VendorTx {
  const sqlTx = sqlOf(db);
  return {
    async lockSubject(key) {
      await db.query(SUBJECT_LOCK_SQL, [key]);
    },
    async activePhoneBlocks(phone) {
      return (await db.query(PHONE_BLOCKS_SQL, [phone])).rows.map(blockOf);
    },
    async vendorStaff(vendorId, staffId) {
      const { rows } = await db.query(VENDOR_STAFF_ONE_SQL, [vendorId, staffId]);
      if (rows[0] === undefined) return undefined;
      const row = VendorStaffRecord.parse(rows[0]);
      return {
        authUserId: row.auth_user_id,
        vendorId: row.vendor_id,
        staffId: row.staff_id,
        role: row.role,
        locationIds: row.location_ids,
      };
    },
    async vendorStatus(vendorId) {
      const { rows } = await db.query(VENDOR_STATUS_SQL, [vendorId]);
      return rows[0] === undefined ? undefined : VendorStatusRecord.parse(rows[0]).status;
    },
    async vendorLinkByKey(issuedBy, key) {
      const { rows } = await db.query(VENDOR_LINK_BY_KEY_SQL, [issuedBy, key]);
      return rows[0] === undefined ? undefined : vendorLinkOf(rows[0]);
    },
    async rekeyVendorLink(id, tokenHash) {
      return expiresOf((await db.query(VENDOR_LINK_REKEY_SQL, [id, tokenHash])).rows);
    },
    async voidVendorLinksFor(phone, action, orderId, locationId) {
      const values = [phone, action, orderId ?? null, locationId];
      return (await db.query(VENDOR_LINKS_VOID_FOR_SQL, values)).rows.length;
    },
    async countRecentVendorLinks(phone, action, orderId, locationId, windowMinutes) {
      const values = [phone, action, orderId ?? null, locationId, windowMinutes];
      return CountRecord.parse((await db.query(VENDOR_LINKS_RECENT_SQL, values)).rows[0]).n;
    },
    async insertVendorLink(link) {
      const { rows } = await db.query(VENDOR_LINK_INSERT_SQL, [
        link.id,
        link.tokenHash,
        link.action,
        link.staffId,
        link.vendorId,
        link.locationId,
        link.phoneE164,
        link.orderId ?? null,
        link.orderRef ?? null,
        link.storeName,
        link.locale,
        link.issuedBy,
        link.idempotencyKey,
        link.validMinutes,
      ]);
      return expiresOf(rows);
    },
    async vendorLinkByHashForUpdate(tokenHash) {
      const { rows } = await db.query(VENDOR_LINK_FOR_UPDATE_SQL, [tokenHash]);
      return rows[0] === undefined ? undefined : vendorLinkOf(rows[0]);
    },
    async useVendorLink(id) {
      return (await db.query(VENDOR_LINK_USE_SQL, [id])).rows.length === 1;
    },
    async actionRecordByKey(issuedBy, key) {
      const { rows } = await db.query(ACTION_RECORD_BY_KEY_SQL, [issuedBy, key]);
      return rows[0] === undefined ? undefined : actionRecordOf(rows[0]);
    },
    async rekeyActionRecord(id, tokenHash) {
      return expiresOf((await db.query(ACTION_RECORD_REKEY_SQL, [id, tokenHash])).rows);
    },
    async insertActionRecord(record) {
      const { rows } = await db.query(ACTION_RECORD_INSERT_SQL, [
        record.id,
        record.buttonTokenHash,
        record.phoneE164,
        record.staffId,
        [...record.actions],
        record.refType ?? null,
        record.refId ?? null,
        record.issuedBy,
        record.idempotencyKey,
        record.validMinutes,
      ]);
      return expiresOf(rows);
    },
    async actionRecordByHashForUpdate(tokenHash) {
      const { rows } = await db.query(ACTION_RECORD_FOR_UPDATE_SQL, [tokenHash]);
      return rows[0] === undefined ? undefined : actionRecordOf(rows[0]);
    },
    async useActionRecord(id) {
      return (await db.query(ACTION_RECORD_USE_SQL, [id])).rows.length === 1;
    },
    async insertSignal(phone, kind, key) {
      return (await db.query(SIGNAL_INSERT_SQL, [uuidv7(), phone, kind, key])).rows.length === 1;
    },
    async countSignals(phone, kind, windowMinutes) {
      const { rows } = await db.query(SIGNAL_COUNT_SQL, [phone, kind, windowMinutes]);
      return CountRecord.parse(rows[0]).n;
    },
    async insertStepUp(phone, minutes) {
      const { rows } = await db.query(STEP_UP_INSERT_SQL, [uuidv7(), phone, minutes]);
      return StepUpRecord.parse(rows[0]);
    },
    async voidPhoneActions(phone) {
      const links = (await db.query(PHONE_LINKS_VOID_SQL, [phone])).rows.length;
      const records = (await db.query(PHONE_RECORDS_VOID_SQL, [phone])).rows.length;
      return { links, records };
    },
    async voidRefActions(refType, refId, at) {
      const values = [refType, refId, at.toISOString()];
      const links = (await db.query(REF_LINKS_VOID_SQL, values)).rows.length;
      const records = (await db.query(REF_RECORDS_VOID_SQL, values)).rows.length;
      return { links, records };
    },
    async voidStaffActions(vendorId, staffId) {
      const links = (await db.query(STAFF_LINKS_VOID_SQL, [vendorId, staffId])).rows.length;
      const records = (await db.query(STAFF_RECORDS_VOID_SQL, [staffId])).rows.length;
      return { links, records };
    },
    async writeEvent(envelope) {
      await authsecOutbox.insert(sqlTx, envelope);
    },
  };
}

export function postgresVendorStore(connect: Connect): VendorActionStore {
  return {
    transaction: (work, access = "write") =>
      withSystemActor(connect, (db) => work(vendorTx(db)), access),
    findVendorLinkByHash: (tokenHash) =>
      withSystemActor(connect, async (db) => {
        const { rows } = await db.query(VENDOR_LINK_FIND_SQL, [tokenHash]);
        return rows[0] === undefined ? undefined : vendorLinkOf(rows[0]);
      }),
    deleteOldSignals: (olderThanMinutes, limit) =>
      withSystemActor(
        connect,
        async (db): Promise<number> =>
          (await db.query(SIGNAL_RETENTION_SQL, [olderThanMinutes, limit])).rows.length,
        "write",
      ),
  };
}

// --- Passkeys (step 6 slice 6; D-092, D-093; migration 0013; pgTAP infra/db/tests/13_authsec_passkeys.sql) ---

/**
 * A factor that counts now: from its `counts_from`, or, added later (`waits_from`), once 72 hours
 * have passed outside a SIM-change block or PIN lock (D-079, D-096 item 5; a freeze cancels it
 * instead). While the PIN is reset-required, only one whose 72 hours had passed when that was set
 * counts: a waiting one is held back, and one that counted keeps counting, so a replaced factor
 * never comes back (D-099 items 1 and 2). shortcut: overlapping blocks pause twice, so the wait
 * only grows; upgrade if that ever matters. shortcut: reset-required is a column with no history
 * (`pins.reset_required_at`), so it holds a waiting factor back while set rather than pausing the
 * clock; time spent reset-required still counts toward the 72 hours once the PIN is reset.
 */
const FACTOR_COUNTS = `f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
      or (f.waits_from is not null and now() - f.waits_from - (
        select coalesce(sum(greatest(least(b.lifted_at, b.until, now())
          - greatest(b.set_at, f.waits_from), interval '0')), interval '0')
        from authsec.blocks b where b.subject_type = 'user' and b.subject_id = f.user_id::text
          and b.kind in ('sim_change', 'locked', 'reset_required')) >= interval '72 hours'
        and not exists (select 1 from authsec.pins p
          where p.user_id = f.user_id and p.reset_required_at is not null
            and p.reset_required_at - f.waits_from - (
            select coalesce(sum(greatest(least(b.lifted_at, b.until, p.reset_required_at)
              - greatest(b.set_at, f.waits_from), interval '0')), interval '0')
            from authsec.blocks b where b.subject_type = 'user' and b.subject_id = f.user_id::text
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))`;

/** `FACTOR_COUNTS` for a newer factor (`nf`), inside a counting statement's own rule. */
const NEWER_FACTOR_COUNTS = FACTOR_COUNTS.replaceAll("f.", "nf.");

/** A newer confirmed email of the person counts: the email `e` is superseded (D-099 item 1). */
const EMAIL_SUPERSEDED = `exists (select 1 from authsec.email_factors ne
        join authsec.factor_state nf on nf.email_factor_id = ne.id
        where ne.user_id = e.user_id and (ne.created_at, ne.id) > (e.created_at, e.id)
          and ne.confirmed_at is not null and ne.removed_at is null and nf.user_id = ne.user_id
          and ${NEWER_FACTOR_COUNTS})`;

/**
 * A passkey that counts: this relying party, not revoked or flagged, its factor counting, and not
 * superseded: a replaced passkey counts until a newer one does (D-099 items 1 and 2, no gap).
 */
const PASSKEY_COUNTS = `p.revoked_at is null and p.flagged_at is null
      and f.user_id = p.user_id and ${FACTOR_COUNTS}
      and not exists (select 1 from authsec.passkeys np
        join authsec.factor_state nf on nf.passkey_id = np.id
        where np.user_id = p.user_id and np.rp_id = p.rp_id and (np.created_at, np.id) > (p.created_at, p.id)
          and np.revoked_at is null and np.flagged_at is null and nf.user_id = np.user_id
          and ${NEWER_FACTOR_COUNTS})`;

/** The person's passkeys that count now for this relying party. No cap (D-093 review). */
export const PASSKEYS_COUNTING_SQL = `select p.id, p.user_id, p.credential_id, p.public_key, p.sign_count::text as sign_count,
      p.rp_id, p.transports
    from authsec.passkeys p
    join authsec.factor_state f on f.passkey_id = p.id
    where p.user_id = $1::uuid and p.rp_id = $2::text and ${PASSKEY_COUNTS}
    order by p.created_at, p.id`;

export const WEBAUTHN_CHALLENGE_INSERT_SQL = `insert into authsec.webauthn_challenges
      (id, user_id, link_id, ticket_id, ceremony, challenge_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, $6::text, $7::timestamptz)`;

/** Ends the owner's unused challenges beyond the newest `$4` (a new start ends the oldest). */
export const WEBAUTHN_CHALLENGES_TRIM_SQL = `update authsec.webauthn_challenges set used_at = now()
    where id in (
      select id from authsec.webauthn_challenges
      where link_id is not distinct from $1::uuid and ticket_id is not distinct from $2::uuid
        and ceremony = $3::text and used_at is null
      order by created_at desc, id desc
      offset $4::int)`;

/** The owner's unused, unexpired challenges: reading uses nothing. */
export const WEBAUTHN_CHALLENGES_LIVE_SQL = `select id, user_id, challenge_hash from authsec.webauthn_challenges
    where link_id is not distinct from $1::uuid and ticket_id is not distinct from $2::uuid
      and ceremony = $3::text and used_at is null and expires_at > now()
    order by created_at, id`;

/** Uses a live check challenge and records its pass in one statement: no row, lost the race. */
export const WEBAUTHN_PASS_SQL = `update authsec.webauthn_challenges
    set used_at = now(), passed_at = now(), passkey_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ceremony = 'assert' and used_at is null and expires_at > now()
    returning id`;

/** Keeps a sign count only when it moved forward (the trigger refuses one that goes back). */
export const PASSKEY_SIGN_COUNT_SQL = `update authsec.passkeys set sign_count = $2::bigint
    where id = $1::uuid and $2::bigint > sign_count`;

/** A live pass: its link, person and hash; unused, unexpired; its passkey still counting. */
const PASS_LIVE = `c.link_id = $1::uuid and c.user_id = $2::uuid and c.ceremony = 'assert'
      and c.pass_hash = $3::text and c.pass_used_at is null and c.pass_expires_at > now()
      and p.user_id = c.user_id and p.rp_id = $4::text and ${PASSKEY_COUNTS}`;

export const WEBAUTHN_PASS_VALID_SQL = `select exists (
      select 1 from authsec.webauthn_challenges c
      join authsec.passkeys p on p.id = c.passkey_id
      join authsec.factor_state f on f.passkey_id = p.id
      where ${PASS_LIVE}
    ) as valid`;

export const WEBAUTHN_PASS_USE_SQL = `update authsec.webauthn_challenges c set pass_used_at = now()
    from authsec.passkeys p, authsec.factor_state f
    where p.id = c.passkey_id and f.passkey_id = p.id and ${PASS_LIVE}
    returning c.id`;

/** The stored sign count, locked for the comparison after the claim (D-093 review L-c). */
export const PASSKEY_SIGN_COUNT_READ_SQL = `select sign_count::text as sign_count from authsec.passkeys
    where id = $1::uuid
    for update`;

/** A flagged passkey whose factor counts: it still decides unfreezing (D-093 review L-a). */
export const PASSKEYS_FLAGGED_SQL = `select exists (
      select 1 from authsec.passkeys p
      join authsec.factor_state f on f.passkey_id = p.id
      where p.user_id = $1::uuid and p.rp_id = $2::text and p.revoked_at is null
        and p.flagged_at is not null and f.user_id = p.user_id and ${FACTOR_COUNTS}
    ) as flagged`;

/**
 * A freeze voids the person's live registration tickets (D-093 review M-b): both uses, the passkey
 * and the email (D-096 item 2), whichever is still open.
 */
export const PASSKEY_TICKETS_VOID_SQL = `update authsec.passkey_tickets
    set used_at = coalesce(used_at, now()), email_used_at = coalesce(email_used_at, now())
    where user_id = $1::uuid and (used_at is null or email_used_at is null) and expires_at > now()
    returning id`;

export const PASSKEY_OWNER_SQL = `select user_id from authsec.passkeys where id = $1::uuid`;

/** A sign count that went back: the passkey stops counting (it is never unflagged). */
export const PASSKEY_FLAG_SQL = `update authsec.passkeys set flagged_at = now()
    where id = $1::uuid and user_id = $2::uuid and flagged_at is null`;

export const PASSKEY_TICKET_INSERT_SQL = `insert into authsec.passkey_tickets
      (id, user_id, setup_link_id, token_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)`;

/** A resumed setup's ticket while a factor counts: no passkey, its email waits (D-147; 0034). */
export const PASSKEY_TICKET_INSERT_EMAIL_ONLY_SQL = `insert into authsec.passkey_tickets
      (id, user_id, setup_link_id, token_hash, expires_at, email_only)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz, true)`;

/**
 * `waits`: the ticket came from the factor page, or is a resumed setup's while a factor counted
 * (`email_only`, D-147), so what it adds waits (D-079).
 */
export const PASSKEY_TICKET_FIND_SQL = `select t.id, t.user_id, t.expires_at, t.used_at, t.email_used_at,
      l.purpose = 'factor' or t.email_only as waits, t.email_only
    from authsec.passkey_tickets t join authsec.secure_links l on l.id = t.setup_link_id
    where t.token_hash = $1::text`;

export const PASSKEY_TICKET_USE_SQL = `update authsec.passkey_tickets set used_at = now()
    where id = $1::uuid and used_at is null and expires_at > now()
    returning user_id`;

export const PASSKEY_INSERT_SQL = `insert into authsec.passkeys
      (id, user_id, credential_id, public_key, sign_count, rp_id, transports)
    values ($1::uuid, $2::uuid, $3::text, $4::bytea, $5::bigint, $6::text, $7::text[])
    on conflict (credential_id) do nothing
    returning id`;

/** A factor added at setup counts at once (D-079); one from the factor page waits ($4). */
export const FACTOR_INSERT_SQL = `insert into authsec.factor_state
      (id, user_id, kind, passkey_id, counts_from, waits_from)
    values ($1::uuid, $2::uuid, 'passkey', $3::uuid,
      case when $4::boolean then null else now() end, case when $4::boolean then now() end)`;

/** Uses the ticket's live registration challenge and names the passkey it registered. */
export const WEBAUTHN_REGISTERED_SQL = `update authsec.webauthn_challenges
    set used_at = now(), passed_at = now(), passkey_id = $3::uuid
    where id = $1::uuid and ticket_id = $2::uuid and ceremony = 'register' and used_at is null
      and expires_at > now()
    returning id`;

/**
 * A freeze cancels the person's factors that do not count yet; the factor-cancel link (`customer`)
 * only those added later (D-079, D-081 C19), never a setup email still waiting for its link.
 */
export const FACTOR_CANCEL_PENDING_SQL = `update authsec.factor_state f
    set cancelled_at = now(), cancelled_by = $2::text
    where f.user_id = $1::uuid and f.cancelled_at is null and not (${FACTOR_COUNTS})
      and ($2::text <> 'customer' or f.waits_from is not null)
    returning f.id`;
/**
 * A cancelled unconfirmed email is removed too, as a replaced one is, so it never blocks the next
 * `addEmail`; a confirmed one waits for user-service's drop (`EMAILS_DROPPABLE_SQL`, D-100 item 2).
 */
export const EMAIL_CANCELLED_REMOVE_SQL = `update authsec.email_factors e set removed_at = now()
    where e.user_id = $1::uuid and e.removed_at is null and e.confirmed_at is null
      and exists (select 1 from authsec.factor_state f
      where f.email_factor_id = e.id and f.cancelled_at is not null)
    returning e.id`;

/**
 * Removing a factor on the factor page (D-079). Passkeys: only those whose factor counts (or did,
 * now superseded), never one still waiting (D-099 item 2).
 */
export const PASSKEYS_REMOVE_SQL = `update authsec.passkeys p set revoked_at = now()
    where p.user_id = $1::uuid and p.revoked_at is null
      and exists (select 1 from authsec.factor_state f
        where f.passkey_id = p.id and f.user_id = p.user_id and ${FACTOR_COUNTS})
    returning p.id`;
/**
 * Emails: every one, with its loose ends (its confirm link voided, a waiting factor cancelled as
 * `replaced`, so a removal never counts toward D-081 C16's 3 pages per 7 days; D-100).
 */
export const EMAILS_REMOVE_SQL = `update authsec.email_factors set removed_at = now()
    where user_id = $1::uuid and removed_at is null
    returning id, confirm_link_id`;
export const EMAIL_REMOVED_CANCEL_SQL = `update authsec.factor_state f
    set cancelled_at = now(), cancelled_by = 'replaced'
    where f.email_factor_id = $1::uuid and f.cancelled_at is null and not (${FACTOR_COUNTS})
    returning f.id`;

/**
 * D-081 C16: after a cancel, 3 factor pages (registration tickets of a `factor` link, or a resumed
 * setup's email-only ticket, D-147) per 7 days.
 * A cancel is a factor added later cancelled by the customer, a freeze or staff; an email replaced
 * while unconfirmed (a typo, `replaced`) is not one.
 */
export const FACTOR_PAGES_LIMITED_SQL = `select exists (
      select 1 from authsec.factor_state
      where user_id = $1::uuid and waits_from is not null and cancelled_by <> 'replaced'
        and cancelled_at > now() - interval '7 days'
    ) and (
      select count(*) from authsec.passkey_tickets t
      join authsec.secure_links l on l.id = t.setup_link_id
      where t.user_id = $1::uuid and (l.purpose = 'factor' or t.email_only)
        and t.created_at > now() - interval '7 days'
    ) >= 3 as limited`;

const PasskeyRecord = z.object({
  id: Id,
  user_id: Id,
  credential_id: z.string().regex(/^[A-Za-z0-9_-]{16,1366}$/),
  public_key: z.instanceof(Uint8Array),
  sign_count: z.string().regex(/^(0|[1-9][0-9]{0,9})$/),
  rp_id: z.string().min(1).max(253),
  transports: z.array(z.enum(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"])),
});

const LiveChallengeRecord = z.object({
  id: Id,
  user_id: Id,
  challenge_hash: z.string().regex(/^[0-9a-f]{64}$/),
});

const TicketRecord = z.object({
  id: Id,
  user_id: Id,
  expires_at: z.date(),
  used_at: z.date().nullable(),
  email_used_at: z.date().nullable(),
  waits: z.boolean(),
  email_only: z.boolean(),
});

/** Rolls a pass back when the sign count went back. */
class CounterRegressed extends Error {}

/** Rolls a write back and names why (the outcome the store answers). */
class Refused<T extends string> extends Error {
  constructor(readonly outcome: T) {
    super(outcome);
  }
}

const ownerParams = (owner: ChallengeOwner): [string | null, string | null] =>
  "linkId" in owner ? [owner.linkId, null] : [null, owner.ticketId];

export function postgresPasskeyStore(connect: Connect): PasskeyStore {
  return {
    countingPasskeys: (userId, rpId) =>
      withSystemActor(connect, async (db): Promise<PasskeyRow[]> => {
        const { rows } = await db.query(PASSKEYS_COUNTING_SQL, [userId, rpId]);
        return rows.map((row) => {
          const r = PasskeyRecord.parse(row);
          return {
            id: r.id,
            userId: r.user_id,
            credentialId: r.credential_id,
            publicKey: new Uint8Array(r.public_key),
            signCount: Number(r.sign_count),
            rpId: r.rp_id,
            transports: r.transports,
          };
        });
      }),
    startChallenge: (challenge) =>
      withSystemActor(
        connect,
        async (db) => {
          const [linkId, ticketId] = ownerParams(challenge.owner);
          await db.query(WEBAUTHN_CHALLENGE_INSERT_SQL, [
            challenge.id,
            challenge.userId,
            linkId,
            ticketId,
            challenge.ceremony,
            challenge.challengeHash,
            challenge.expiresAt.toISOString(),
          ]);
          await db.query(WEBAUTHN_CHALLENGES_TRIM_SQL, [
            linkId,
            ticketId,
            challenge.ceremony,
            LIVE_CHALLENGES,
          ]);
        },
        "write",
      ),
    liveChallenges: (owner, ceremony) =>
      withSystemActor(connect, async (db) => {
        const { rows } = await db.query(WEBAUTHN_CHALLENGES_LIVE_SQL, [
          ...ownerParams(owner),
          ceremony,
        ]);
        return rows.map((row) => {
          const r = LiveChallengeRecord.parse(row);
          return { id: r.id, userId: r.user_id, challengeHash: r.challenge_hash };
        });
      }),
    recordPass: async (pass) => {
      try {
        return await withSystemActor(
          connect,
          async (db) => {
            // Claimed first: a second post of the same assertion stops here, flagging nothing.
            const claimed = await db.query(WEBAUTHN_PASS_SQL, [
              pass.challengeId,
              pass.passkeyId,
              pass.passHash,
              pass.passExpiresAt.toISOString(),
            ]);
            if (claimed.rows.length !== 1) return "lost" as const;
            const { rows } = await db.query(PASSKEY_SIGN_COUNT_READ_SQL, [pass.passkeyId]);
            const stored = Number(
              z.object({ sign_count: z.string().regex(/^(0|[1-9][0-9]{0,9})$/) }).parse(rows[0])
                .sign_count,
            );
            if ((pass.newSignCount > 0 || stored > 0) && pass.newSignCount <= stored) {
              throw new CounterRegressed();
            }
            await db.query(PASSKEY_SIGN_COUNT_SQL, [pass.passkeyId, String(pass.newSignCount)]);
            return "passed" as const;
          },
          "write",
        );
      } catch (error) {
        if (!(error instanceof CounterRegressed)) throw error;
      }
      // The claim rolled back; the flag and its event in their own transaction.
      await withSystemActor(
        connect,
        async (db) => {
          const owner = await db.query(PASSKEY_OWNER_SQL, [pass.passkeyId]);
          const userId = z.object({ user_id: Id }).parse(owner.rows[0]).user_id;
          await db.query(PASSKEY_FLAG_SQL, [pass.passkeyId, userId]);
          await db.query(SECURITY_EVENT_SQL, [
            uuidv7(),
            "user",
            userId,
            "passkey_counter_regressed",
            JSON.stringify({ passkeyId: pass.passkeyId }),
          ]);
        },
        "write",
      );
      return "regressed" as const;
    },
    hasFlagged: (userId, rpId) =>
      withSystemActor(connect, async (db) => {
        const { rows } = await db.query(PASSKEYS_FLAGGED_SQL, [userId, rpId]);
        return z.object({ flagged: z.boolean() }).parse(rows[0]).flagged;
      }),
    passValid: (use) =>
      withSystemActor(connect, async (db) => {
        const { rows } = await db.query(WEBAUTHN_PASS_VALID_SQL, [
          use.linkId,
          use.userId,
          use.passHash,
          use.rpId,
        ]);
        return z.object({ valid: z.boolean() }).parse(rows[0]).valid;
      }),
    usePass: (use) =>
      withSystemActor(
        connect,
        async (db) =>
          (await db.query(WEBAUTHN_PASS_USE_SQL, [use.linkId, use.userId, use.passHash, use.rpId]))
            .rows.length === 1,
        "write",
      ),
    issueTicket: (ticket) =>
      withSystemActor(
        connect,
        async (db) => {
          const insert =
            ticket.emailOnly === true
              ? PASSKEY_TICKET_INSERT_EMAIL_ONLY_SQL
              : PASSKEY_TICKET_INSERT_SQL;
          await db.query(insert, [
            ticket.id,
            ticket.userId,
            ticket.setupLinkId,
            ticket.tokenHash,
            ticket.expiresAt.toISOString(),
          ]);
        },
        "write",
      ),
    findTicketByHash: (tokenHash) =>
      withSystemActor(connect, async (db) => {
        const { rows } = await db.query(PASSKEY_TICKET_FIND_SQL, [tokenHash]);
        if (rows[0] === undefined) return undefined;
        const r = TicketRecord.parse(rows[0]);
        return {
          id: r.id,
          userId: r.user_id,
          expiresAt: r.expires_at,
          usedAt: r.used_at ?? undefined,
          emailUsedAt: r.email_used_at ?? undefined,
          waits: r.waits,
          emailOnly: r.email_only,
        };
      }),
    register: async (ticketId, challengeId, passkey, factorEvent) => {
      try {
        return await withSystemActor(
          connect,
          async (db) => {
            const used = await db.query(PASSKEY_TICKET_USE_SQL, [ticketId]);
            const owner = z.object({ user_id: Id }).safeParse(used.rows[0]);
            if (!owner.success || owner.data.user_id !== passkey.userId) {
              throw new Refused("used");
            }
            const added = await db.query(PASSKEY_INSERT_SQL, [
              passkey.id,
              passkey.userId,
              passkey.credentialId,
              passkey.publicKey,
              String(passkey.signCount),
              passkey.rpId,
              passkey.transports,
            ]);
            if (added.rows.length !== 1) throw new Refused("duplicate");
            const waits = factorEvent !== undefined;
            await db.query(FACTOR_INSERT_SQL, [uuidv7(), passkey.userId, passkey.id, waits]);
            if (factorEvent !== undefined) await authsecOutbox.insert(sqlOf(db), factorEvent);
            const challenge = await db.query(WEBAUTHN_REGISTERED_SQL, [
              challengeId,
              ticketId,
              passkey.id,
            ]);
            if (challenge.rows.length !== 1) throw new Refused("used");
            return "ok" as const;
          },
          "write",
        );
      } catch (error) {
        if (error instanceof Refused) return error.outcome as "used" | "duplicate";
        throw error;
      }
    },
  };
}

// --- The emailed code (step 6 slice 6 part 2; D-094; migration 0014; pgTAP infra/db/tests/14_authsec_email_codes.sql) ---

/**
 * An email that counts: confirmed, not removed, its factor counting and not cancelled, and not
 * superseded: a replaced email counts until a newer one does (D-099 item 1, no gap).
 */
const EMAIL_COUNTS = `e.confirmed_at is not null and e.removed_at is null
      and f.user_id = e.user_id and ${FACTOR_COUNTS}
      and not ${EMAIL_SUPERSEDED}`;

/**
 * Confirmed emails whose address user-service is to drop (D-100 item 2): superseded, or cancelled.
 * Removed here only once the drop succeeded (`EMAIL_DROPPED_SQL`), so a failed one is retried.
 */
export const EMAILS_DROPPABLE_SQL = `select e.id from authsec.email_factors e
    where e.user_id = $1::uuid and e.removed_at is null and e.confirmed_at is not null
      and (${EMAIL_SUPERSEDED} or exists (select 1 from authsec.factor_state f
        where f.email_factor_id = e.id and f.cancelled_at is not null))`;
export const EMAIL_DROPPED_SQL = `update authsec.email_factors set removed_at = now()
    where id = $1::uuid and removed_at is null
    returning id`;

/** The person's confirmed email that counts now (one at most: the others are superseded). */
export const EMAIL_COUNTING_SQL = `select e.id, e.address_hash, e.key_version from authsec.email_factors e
    join authsec.factor_state f on f.email_factor_id = e.id
    where e.user_id = $1::uuid and ${EMAIL_COUNTS}
    order by e.created_at desc, e.id desc
    limit 1`;

/**
 * Locked: some wrong code within the lock's hours was the `$2`th within the hours before it
 * (D-094 item 2: 10 within 24 hours lock it for 24 hours).
 */
export const EMAIL_LOCKED_SQL = `select exists (
      select 1 from authsec.email_code_failures f
      where f.user_id = $1::uuid and f.at > now() - make_interval(hours => $3::int)
        and (select count(*) from authsec.email_code_failures g
             where g.user_id = f.user_id and g.at > f.at - make_interval(hours => $3::int)
               and g.at <= f.at) >= $2::int
    ) as locked`;

/** Codes started for this person since `$2` (sends are counted whether or not one went out). */
export const EMAIL_SENDS_SQL = `select count(*)::int as n from authsec.email_challenges
    where user_id = $1::uuid and created_at > $2::timestamptz`;

/** A new code ends the link's live one. */
export const EMAIL_CHALLENGES_END_LINK_SQL = `update authsec.email_challenges set ended_at = now()
    where link_id = $1::uuid and ended_at is null`;

export const EMAIL_CHALLENGE_INSERT_SQL = `insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)`;

/**
 * A tap made before (D-251; migration 0056): the link's live code, whatever tap started it, if this
 * person's link has seen the key. No row: a new key, or no code is live on the link any more.
 */
export const EMAIL_CHALLENGE_REPEAT_SQL = `select c.id, c.expires_at from authsec.email_challenges c
    where c.link_id = $1::uuid and c.ended_at is null and c.expires_at > now()
      and exists (select 1 from authsec.email_challenges k
        where k.link_id = c.link_id and k.user_id = $2::uuid and k.idempotency_key = $3::text)
    order by c.created_at desc, c.id desc
    limit 1`;

/** A code started by a tap with a key (0056); one without a key keeps the statement above. */
export const EMAIL_CHALLENGE_INSERT_KEY_SQL = `insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at, idempotency_key)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz, $6::text)`;

/**
 * Takes a live code with a key to be handed over, counted, `$2` times at most (0056): the first at
 * once, each later one `$3` seconds further from the code's start, so taps at once take one.
 */
export const EMAIL_HANDOVER_CLAIM_SQL = `update authsec.email_challenges
    set handovers = handovers + 1
    where id = $1::uuid and idempotency_key is not null and handed_over_at is null
      and ended_at is null and expires_at > now() and handovers < $2::int
      and now() >= created_at + make_interval(secs => handovers * $3::int)
    returning code_hash, expires_at, handovers`;

/** Handed over, once; also when the code ended while it was being sent (never a voided one). */
export const EMAIL_HANDED_OVER_SQL = `update authsec.email_challenges set handed_over_at = now()
    where id = $1::uuid and handed_over_at is null and voided_at is null`;

/** A code that was not sent ends, so it can never pass. */
export const EMAIL_CHALLENGE_END_SQL = `update authsec.email_challenges set ended_at = now()
    where id = $1::uuid and ended_at is null`;

/** The link's live code, the newest. */
export const EMAIL_CHALLENGE_LIVE_SQL = `select id, user_id, link_id, code_hash, expires_at, attempts
    from authsec.email_challenges
    where link_id = $1::uuid and ended_at is null and expires_at > now()
    order by created_at desc, id desc
    limit 1`;

/** One wrong try on a live code; the `$3`th ends it. No row: it was no longer live. */
export const EMAIL_WRONG_SQL = `update authsec.email_challenges
    set attempts = attempts + 1,
      ended_at = case when attempts + 1 >= $3::int then now() else null end
    where id = $1::uuid and user_id = $2::uuid and ended_at is null and expires_at > now()
      and attempts < $3::int
    returning attempts, ended_at is not null as ended`;

export const EMAIL_FAILURE_INSERT_SQL = `insert into authsec.email_code_failures (user_id, challenge_id)
    values ($1::uuid, $2::uuid)`;

/** A right code ends its live challenge and records the pass in one statement. */
export const EMAIL_PASS_SQL = `update authsec.email_challenges
    set ended_at = now(), passed_at = now(), email_factor_id = $2::uuid, pass_hash = $3::text,
      pass_expires_at = $4::timestamptz
    where id = $1::uuid and ended_at is null and expires_at > now() and attempts < $5::int
    returning id`;

/** A live pass: its link, person and hash; unused, not voided, unexpired; its email counting. */
const EMAIL_PASS_LIVE = `c.link_id = $1::uuid and c.user_id = $2::uuid and c.pass_hash = $3::text
      and c.pass_used_at is null and c.voided_at is null and c.pass_expires_at > now()
      and exists (
        select 1 from authsec.email_factors e
        join authsec.factor_state f on f.email_factor_id = e.id
        where e.id = c.email_factor_id and e.user_id = c.user_id and ${EMAIL_COUNTS})`;

export const EMAIL_PASS_VALID_SQL = `select c.id from authsec.email_challenges c
    where ${EMAIL_PASS_LIVE}`;

export const EMAIL_PASS_USE_SQL = `update authsec.email_challenges c set pass_used_at = now()
    where ${EMAIL_PASS_LIVE}
    returning c.id`;

/** A freeze: the person's live codes end and unused passes are voided. */
export const EMAIL_CODES_VOID_SQL = `update authsec.email_challenges
    set ended_at = coalesce(ended_at, now()), voided_at = now()
    where user_id = $1::uuid and voided_at is null
      and ((ended_at is null and expires_at > now())
        or (pass_hash is not null and pass_used_at is null and pass_expires_at > now()))
    returning id`;

const EmailRecord = z.object({
  id: Id,
  address_hash: z.string().regex(/^[0-9a-f]{64}$/),
  key_version: z.number().int().min(1).max(9),
});
const LockedRecord = z.object({ locked: z.boolean() });
const EmailChallengeRecord = z.object({
  id: Id,
  user_id: Id,
  link_id: Id,
  code_hash: z.string().regex(/^[0-9a-f]{64}$/),
  expires_at: z.date(),
  attempts: z.int().min(0),
});
const RepeatRecord = z.object({ id: Id, expires_at: z.date() });
const HandoverRecord = z.object({
  code_hash: z.string().regex(/^[0-9a-f]{64}$/),
  expires_at: z.date(),
  handovers: z.int().min(1),
});
const WrongRecord = z.object({ attempts: z.int().min(0), ended: z.boolean() });

/** One person's emailed-code writes take turns under this advisory lock (SUBJECT_LOCK_SQL). */
const emailLockKey = (userId: string) => `authsec.email-codes:${userId}`;

async function emailLocked(db: Queryable, userId: string): Promise<boolean> {
  const { rows } = await db.query(EMAIL_LOCKED_SQL, [
    userId,
    EMAIL_CODE_LOCK_WRONG,
    EMAIL_CODE_LOCK_HOURS,
  ]);
  return LockedRecord.parse(rows[0]).locked;
}

export function postgresEmailStore(connect: Connect): EmailStore {
  return {
    countingEmail: (userId) =>
      withSystemActor(connect, async (db) => {
        const { rows } = await db.query(EMAIL_COUNTING_SQL, [userId]);
        if (rows[0] === undefined) return undefined;
        const r = EmailRecord.parse(rows[0]);
        return { id: r.id, addressHash: r.address_hash, keyVersion: r.key_version };
      }),
    droppable: (userId) =>
      withSystemActor(connect, async (db) =>
        (await db.query(EMAILS_DROPPABLE_SQL, [userId])).rows.map((row) => IdRecord.parse(row).id),
      ),
    removeDropped: (emailId) =>
      withSystemActor(connect, async (db) => {
        await db.query(EMAIL_DROPPED_SQL, [emailId]);
      }),
    locked: (userId) => withSystemActor(connect, (db) => emailLocked(db, userId)),
    startChallenge: (challenge, maxSends, since) =>
      withSystemActor(
        connect,
        async (db) => {
          // One person's starts take turns, so two cannot both fit under the limit.
          await db.query(SUBJECT_LOCK_SQL, [emailLockKey(challenge.userId)]);
          const key = challenge.idempotencyKey;
          if (key !== undefined) {
            const repeat = await db.query(EMAIL_CHALLENGE_REPEAT_SQL, [
              challenge.linkId,
              challenge.userId,
              key,
            ]);
            if (repeat.rows[0] !== undefined) {
              const live = RepeatRecord.parse(repeat.rows[0]);
              return { id: live.id, expiresAt: live.expires_at };
            }
          }
          const { rows } = await db.query(EMAIL_SENDS_SQL, [challenge.userId, since.toISOString()]);
          if (CountRecord.parse(rows[0]).n >= maxSends) return "limit" as const;
          await db.query(EMAIL_CHALLENGES_END_LINK_SQL, [challenge.linkId]);
          const row = [
            challenge.id,
            challenge.userId,
            challenge.linkId,
            challenge.codeHash,
            challenge.expiresAt.toISOString(),
          ];
          if (key === undefined) await db.query(EMAIL_CHALLENGE_INSERT_SQL, row);
          else await db.query(EMAIL_CHALLENGE_INSERT_KEY_SQL, [...row, key]);
          return "started" as const;
        },
        "write",
      ),
    claimHandover: (id, max, gapSeconds) =>
      withSystemActor(
        connect,
        async (db) => {
          const { rows } = await db.query(EMAIL_HANDOVER_CLAIM_SQL, [id, max, gapSeconds]);
          if (rows[0] === undefined) return undefined;
          const r = HandoverRecord.parse(rows[0]);
          return { codeHash: r.code_hash, expiresAt: r.expires_at, handovers: r.handovers };
        },
        "write",
      ),
    markHandedOver: (id) =>
      withSystemActor(
        connect,
        async (db) => {
          await db.query(EMAIL_HANDED_OVER_SQL, [id]);
        },
        "write",
      ),
    endChallenge: (id) =>
      withSystemActor(
        connect,
        async (db) => {
          await db.query(EMAIL_CHALLENGE_END_SQL, [id]);
        },
        "write",
      ),
    liveChallenge: (linkId) =>
      withSystemActor(connect, async (db) => {
        const { rows } = await db.query(EMAIL_CHALLENGE_LIVE_SQL, [linkId]);
        if (rows[0] === undefined) return undefined;
        const r = EmailChallengeRecord.parse(rows[0]);
        return {
          id: r.id,
          userId: r.user_id,
          linkId: r.link_id,
          codeHash: r.code_hash,
          expiresAt: r.expires_at,
          attempts: r.attempts,
        };
      }),
    recordWrong: (challengeId, userId, maxAttempts) =>
      withSystemActor(
        connect,
        async (db) => {
          // The person's tries take turns, and the lock is checked again here, so parallel wrong
          // codes never count past 10 (review item 3).
          await db.query(SUBJECT_LOCK_SQL, [emailLockKey(userId)]);
          if (await emailLocked(db, userId)) return "locked" as const;
          const { rows } = await db.query(EMAIL_WRONG_SQL, [challengeId, userId, maxAttempts]);
          if (rows[0] === undefined) return undefined;
          // Counted toward the lock in the same transaction as the try.
          await db.query(EMAIL_FAILURE_INSERT_SQL, [userId, challengeId]);
          return WrongRecord.parse(rows[0]);
        },
        "write",
      ),
    recordPass: (pass) =>
      withSystemActor(
        connect,
        async (db) => {
          await db.query(SUBJECT_LOCK_SQL, [emailLockKey(pass.userId)]);
          if (await emailLocked(db, pass.userId)) return "locked" as const;
          const { rows } = await db.query(EMAIL_PASS_SQL, [
            pass.challengeId,
            pass.emailFactorId,
            pass.passHash,
            pass.passExpiresAt.toISOString(),
            pass.maxAttempts,
          ]);
          return rows.length === 1 ? ("recorded" as const) : ("ended" as const);
        },
        "write",
      ),
    passValid: (use) =>
      withSystemActor(connect, async (db) => {
        const { rows } = await db.query(EMAIL_PASS_VALID_SQL, [
          use.linkId,
          use.userId,
          use.passHash,
        ]);
        return rows.length === 1;
      }),
    usePass: (use) =>
      withSystemActor(
        connect,
        async (db) => {
          const { rows } = await db.query(EMAIL_PASS_USE_SQL, [
            use.linkId,
            use.userId,
            use.passHash,
          ]);
          return rows.length === 1;
        },
        "write",
      ),
  };
}

// --- The email given on the setup page and its confirm link (slice 6 part 3b-1; D-096) ----------

/** The ticket's one email use (D-096 item 2): only while live and not used for an email yet. */
export const EMAIL_TICKET_USE_SQL = `update authsec.passkey_tickets set email_used_at = now()
    where id = $1::uuid and email_used_at is null and expires_at > now()
    returning user_id`;

/**
 * The person's emails not removed, locked for this transaction: at most one unconfirmed (0018),
 * and the confirmed ones a change keeps until its replacement counts (D-099 item 1).
 */
export const EMAIL_CURRENT_SQL = `select id, confirmed_at, confirm_link_id from authsec.email_factors
    where user_id = $1::uuid and removed_at is null
    for update`;

/**
 * A replacement still waiting its 72 hours, confirmed or not (D-104 item 7): an email from the
 * factor page that does not count yet, beside another confirmed email (the one it replaces). While
 * one is, no other email may be added (one change at a time), until it counts, or it is cancelled
 * and, if it was confirmed, user-service has dropped it (`EMAIL_DROPPED_SQL`): until that drop
 * lands, user-service still holds it as confirmed, and a new address confirmed there would drop
 * the previous one, which still counts. A first email added later, with no other, is not a
 * replacement: a mistyped one is still replaced.
 */
export const EMAIL_WAITING_SQL = `select e.id from authsec.email_factors e
    join authsec.factor_state f on f.email_factor_id = e.id and f.user_id = e.user_id
    where e.user_id = $1::uuid and e.removed_at is null and f.waits_from is not null
      and ((f.cancelled_at is null and not (${FACTOR_COUNTS}))
        or (f.cancelled_at is not null and e.confirmed_at is not null))
      and exists (select 1 from authsec.email_factors o where o.user_id = e.user_id
        and o.id <> e.id and o.removed_at is null and o.confirmed_at is not null)`;

/** An email never confirmed is replaced: removed, its factor cancelled, its confirm link voided. */
export const EMAIL_REMOVE_UNCONFIRMED_SQL = `update authsec.email_factors set removed_at = now()
    where id = $1::uuid and confirmed_at is null and removed_at is null
    returning id`;
export const EMAIL_FACTOR_CANCEL_SQL = `update authsec.factor_state
    set cancelled_at = now(), cancelled_by = 'replaced'
    where email_factor_id = $1::uuid and cancelled_at is null
    returning id`;
export const EMAIL_CONFIRM_LINK_VOID_SQL = `update authsec.secure_links set used_at = now(), voided_at = now()
    where id = $1::uuid and purpose = 'email_confirm' and used_at is null
    returning id`;

/** The confirm link: made here, no issuer or key, 24 hours (D-094 item 3). */
export const EMAIL_CONFIRM_LINK_INSERT_SQL = `insert into authsec.secure_links
      (id, token_hash, user_id, purpose, expires_at)
    values ($1::uuid, $2::text, $3::uuid, 'email_confirm', now() + make_interval(mins => $4::int))
    returning expires_at`;

export const EMAIL_FACTOR_INSERT_SQL = `insert into authsec.email_factors
      (id, user_id, address_hash, key_version, confirm_link_id)
    values ($1::uuid, $2::uuid, $3::text, $4::smallint, $5::uuid)`;

/** An email waits (counts_from null) until its link's button is used. */
export const EMAIL_FACTOR_STATE_INSERT_SQL = `insert into authsec.factor_state
      (id, user_id, kind, email_factor_id, counts_from, waits_from)
    values ($1::uuid, $2::uuid, 'email', $3::uuid, null, case when $4::boolean then now() end)`;

/** The confirm page's link, with the email it confirms and that email's state. */
export const EMAIL_CONFIRM_FIND_SQL = `select l.id as link_id, l.user_id, l.expires_at, l.used_at,
      e.id as factor_id, e.confirmed_at, e.removed_at, f.cancelled_at
    from authsec.secure_links l
    join authsec.email_factors e on e.confirm_link_id = l.id and e.user_id = l.user_id
    join authsec.factor_state f on f.email_factor_id = e.id and f.user_id = e.user_id
    where l.token_hash = $1::text and l.purpose = 'email_confirm'`;

/** The button: the link used once, while live. */
export const EMAIL_CONFIRM_LINK_USE_SQL = `update authsec.secure_links set used_at = now()
    where id = $1::uuid and purpose = 'email_confirm' and used_at is null and expires_at > now()
    returning user_id`;

/** Confirmed from that mailbox (0016's trigger: only once its link is used). */
export const EMAIL_CONFIRM_SQL = `update authsec.email_factors set confirmed_at = now()
    where id = $1::uuid and confirm_link_id = $2::uuid
      and confirmed_at is null and removed_at is null
    returning id`;

/**
 * An email given on the setup page counts once confirmed (D-081 C15: within its link's 24 hours).
 * shortcut: D-082 3.1's 72 hours after a review wipe are not applied; add them with the wipe flow.
 */
export const EMAIL_COUNTS_NOW_SQL = `update authsec.factor_state
    set counts_from = case when waits_from is null then now() end
    where email_factor_id = $1::uuid and cancelled_at is null and counts_from is null
    returning id`;

const CurrentEmailRecord = z.object({
  id: Id,
  confirmed_at: z.date().nullable(),
  confirm_link_id: Id.nullable(),
});

const ConfirmRecord = z.object({
  link_id: Id,
  user_id: Id,
  expires_at: z.date(),
  used_at: z.date().nullable(),
  factor_id: Id,
  confirmed_at: z.date().nullable(),
  removed_at: z.date().nullable(),
  cancelled_at: z.date().nullable(),
});

export function postgresSetupEmailStore(connect: Connect): SetupEmailStore {
  return {
    add: async (email) => {
      try {
        return await withSystemActor(
          connect,
          async (db) => {
            const used = await db.query(EMAIL_TICKET_USE_SQL, [email.ticketId]);
            if (used.rows[0] === undefined) throw new Refused("used");
            const current = (await db.query(EMAIL_CURRENT_SQL, [email.userId])).rows.map((row) =>
              CurrentEmailRecord.parse(row),
            );
            if ((await db.query(EMAIL_WAITING_SQL, [email.userId])).rows.length > 0) {
              throw new Refused("waiting");
            }
            for (const row of current) {
              // From the factor page the confirmed email keeps working until the new one is
              // confirmed (D-096 item 7); from setup it cannot be replaced.
              if (row.confirmed_at !== null) {
                if (email.added === undefined || email.keepConfirmed === true) {
                  throw new Refused("confirmed");
                }
                continue;
              }
              await db.query(EMAIL_REMOVE_UNCONFIRMED_SQL, [row.id]);
              await db.query(EMAIL_FACTOR_CANCEL_SQL, [row.id]);
              if (row.confirm_link_id !== null) {
                await db.query(EMAIL_CONFIRM_LINK_VOID_SQL, [row.confirm_link_id]);
              }
            }
            const link =
              email.link === undefined
                ? undefined
                : await db.query(EMAIL_CONFIRM_LINK_INSERT_SQL, [
                    email.link.id,
                    email.link.tokenHash,
                    email.userId,
                    email.link.minutes,
                  ]);
            await db.query(EMAIL_FACTOR_INSERT_SQL, [
              email.factorId,
              email.userId,
              email.addressHash,
              email.keyVersion,
              email.link?.id ?? null,
            ]);
            await db.query(EMAIL_FACTOR_STATE_INSERT_SQL, [
              email.factorStateId,
              email.userId,
              email.factorId,
              email.added !== undefined,
            ]);
            if (email.added !== undefined) await authsecOutbox.insert(sqlOf(db), email.added);
            return {
              expiresAt:
                link === undefined
                  ? undefined
                  : z.object({ expires_at: z.date() }).parse(link.rows[0]).expires_at,
            };
          },
          "write",
        );
      } catch (error) {
        if (error instanceof Refused) return error.outcome as "used" | "confirmed" | "waiting";
        throw error;
      }
    },
    findConfirm: (tokenHash) =>
      withSystemActor(connect, async (db) => {
        const { rows } = await db.query(EMAIL_CONFIRM_FIND_SQL, [tokenHash]);
        if (rows[0] === undefined) return undefined;
        const r = ConfirmRecord.parse(rows[0]);
        return {
          linkId: r.link_id,
          userId: r.user_id,
          expiresAt: r.expires_at,
          usedAt: r.used_at ?? undefined,
          factorId: r.factor_id,
          open: r.confirmed_at === null && r.removed_at === null && r.cancelled_at === null,
        };
      }),
    confirm: async (linkId, factorId) => {
      try {
        return await withSystemActor(
          connect,
          async (db) => {
            const used = await db.query(EMAIL_CONFIRM_LINK_USE_SQL, [linkId]);
            if (used.rows[0] === undefined) throw new Refused("used");
            const confirmed = await db.query(EMAIL_CONFIRM_SQL, [factorId, linkId]);
            if (confirmed.rows[0] === undefined) throw new Refused("gone");
            const counts = await db.query(EMAIL_COUNTS_NOW_SQL, [factorId]);
            if (counts.rows[0] === undefined) throw new Refused("gone");
            return "confirmed" as const;
          },
          "write",
        );
      } catch (error) {
        if (error instanceof Refused) return error.outcome as "used" | "gone";
        throw error;
      }
    },
  };
}

// --- vendor-service's events (D-197; src/vendor-sync.ts; pgTAP infra/db/tests/48_authsec_vendor_sync.sql) ---

/** Each consumed event once: nothing returned for an id recorded before. */
export const EVENT_RECORD_SQL = `insert into authsec.processed_events (event_id) values ($1::uuid)
  on conflict (event_id) do nothing returning event_id`;
export const VENDOR_STATUS_ROW_SQL = `select vendor_id, status, status_at, event_id
  from authsec.vendor_status_cache where vendor_id = $1::uuid`;
/** The row src/vendor-status.ts decided on, under the vendor's lock. */
export const VENDOR_STATUS_SAVE_SQL = `insert into authsec.vendor_status_cache (vendor_id, status, status_at, event_id)
  values ($1::uuid, $2::text, $3::timestamptz, $4::uuid)
  on conflict (vendor_id) do update set status = excluded.status, status_at = excluded.status_at,
    event_id = excluded.event_id`;
/**
 * A member's row from a newer event only (`synced_at` is the event's time). A new staff id for the
 * same sign-in and vendor starts with no locations; the locations are never taken from an event.
 */
export const VENDOR_STAFF_SYNC_SQL = `insert into authsec.vendor_staff_index as i
    (auth_user_id, vendor_id, staff_id, role, location_ids, synced_at)
  values ($1::uuid, $2::uuid, $3::uuid, $4::text, '{}', $5::timestamptz)
  on conflict (auth_user_id, vendor_id) do update set staff_id = excluded.staff_id,
    role = excluded.role, synced_at = excluded.synced_at,
    location_ids = case when i.staff_id = excluded.staff_id then i.location_ids else '{}' end
  where i.synced_at < excluded.synced_at`;
export const VENDOR_STAFF_DROP_SQL = `delete from authsec.vendor_staff_index
  where vendor_id = $1::uuid and staff_id = $2::uuid and synced_at <= $3::timestamptz`;
export const VENDOR_STAFF_CLEAR_SQL = `delete from authsec.vendor_staff_index where vendor_id = $1::uuid`;

const StatusRowRecord = z.object({
  vendor_id: Id,
  status: VendorStatus,
  status_at: Time,
  event_id: Id,
});

/** The consumer's transactions (src/vendor-sync.ts): the system actor, read-write. */
export function postgresVendorSync(connect: Connect): VendorSyncStore {
  return {
    transaction: (work) =>
      withSystemActor(
        connect,
        (db) => {
          const vendor = vendorTx(db);
          const tx: VendorSyncTx = {
            lockSubject: (key) => vendor.lockSubject(key),
            voidStaffActions: (vendorId, staffId) => vendor.voidStaffActions(vendorId, staffId),
            async recordEvent(eventId) {
              return (await db.query(EVENT_RECORD_SQL, [eventId])).rows.length === 1;
            },
            async vendorStatusRow(vendorId) {
              const { rows } = await db.query(VENDOR_STATUS_ROW_SQL, [vendorId]);
              if (rows[0] === undefined) return undefined;
              const row = StatusRowRecord.parse(rows[0]);
              return {
                vendorId: row.vendor_id,
                status: row.status,
                statusAt: row.status_at,
                eventId: row.event_id,
              };
            },
            async saveVendorStatus(row) {
              await db.query(VENDOR_STATUS_SAVE_SQL, [
                row.vendorId,
                row.status,
                row.statusAt.toISOString(),
                row.eventId,
              ]);
            },
            async syncVendorStaff(m) {
              await db.query(VENDOR_STAFF_SYNC_SQL, [
                m.authUserId,
                m.vendorId,
                m.staffId,
                m.role,
                m.at.toISOString(),
              ]);
            },
            async dropVendorStaff(vendorId, staffId, at) {
              await db.query(VENDOR_STAFF_DROP_SQL, [vendorId, staffId, at.toISOString()]);
            },
            async clearVendorStaff(vendorId) {
              await db.query(VENDOR_STAFF_CLEAR_SQL, [vendorId]);
            },
          };
          return work(tx);
        },
        "write",
      ),
  };
}
