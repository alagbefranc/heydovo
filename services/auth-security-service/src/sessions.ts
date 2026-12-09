import { authSecurityMethods, SessionJwt, VendorStaffRole } from "@heydovo/contracts";
import { z } from "zod";

import type { Logger } from "./lib/logger";
import type { LiveSessionCheck } from "./live-session";
import { invariant, refuse } from "./refuse";
import type { VendorStatusSource } from "./sources";
import type { AuthStore } from "./store";
import { CLOCK_SKEW_S } from "./supabase-jwt";
import type { SessionClaims, SessionVerifier } from "./supabase-jwt";

/**
 * The three session checks api-gateway asks for (docs/AUTH.md §3, §4, §8; D-023, D-080). Each
 * verifies the Supabase JWT (src/supabase-jwt.ts), then:
 * - AAL2 is required (`aal` == "aal2", else TWO_FACTOR_REQUIRED), and `twoFactorAt` is the time of
 *   the newest `amr` entry whose method is "totp" (Supabase writes `amr` as `[{ method, timestamp }]`
 *   with the timestamp in Unix seconds; TOTP is the 2FA every vendor and staff account enrols,
 *   AUTH.md §1). An AAL2 session with no TOTP entry is TWO_FACTOR_REQUIRED too.
 * - Roles and membership come from `app_metadata` (written server-side) and this service's own
 *   tables, never from `user_metadata` (users can edit it), which is not even parsed.
 * - The three kinds never stand in for one another: a sign-in with a staff record is only ever a
 *   staff session; one with any vendor membership (in `app_metadata` or `vendor_staff_index`) is
 *   only ever a vendor session; an applicant has neither. Anything that is both is refused.
 * - The token must carry a `session_id` (a UUID), and only once every local check above has passed
 *   is Supabase asked whether that session is still live (src/live-session.ts; D-083 item 3, D-084
 *   item 1): not live is SESSION_INVALID, no answer is UNAVAILABLE.
 */

/** The staff idle limit (D-084 item 3; docs/AUTH.md §4). No platform setting holds it. */
export const STAFF_IDLE_MINUTES = 30;
/** How many idle staff sessions one retention pass removes per statement, and at most how many statements. */
export const STAFF_RETENTION_BATCH = 1_000;
export const STAFF_RETENTION_MAX_BATCHES = 20;

const JwtInput = z.strictObject({ jwt: SessionJwt });
const VendorInput = authSecurityMethods.verifyVendorSession.input;
const SessionId = z.uuid();

const Membership = z.object({
  vendor_ids: z.array(z.uuid()).max(50).optional(),
  vendor_role: VendorStaffRole.optional(),
});

const Email = z.email().max(320);

export interface SessionDeps {
  verifier: SessionVerifier;
  liveSessions: LiveSessionCheck;
  store: AuthStore;
  vendorStatuses: VendorStatusSource;
  now: () => number;
  logger: (correlationId: string) => Logger;
}

interface Verified {
  claims: SessionClaims;
  authUserId: string;
  /** The Supabase session (`session_id`), confirmed live. */
  sessionId: string;
  twoFactorAt: string;
  /** The newest TOTP time: when this session reached AAL2. */
  signedInAt: Date;
  /** Membership as `app_metadata` claims it; undefined fields are absent. */
  vendorIds: readonly string[];
  vendorRole: VendorStaffRole | undefined;
  /** Something about vendor membership is in `app_metadata`, well-formed or not. */
  membershipClaimed: boolean;
}

async function verifySession(
  deps: SessionDeps,
  jwt: string,
  correlationId: string,
): Promise<Verified> {
  const claims = await deps.verifier.verify(jwt);

  if (claims.aal !== "aal2") throw refuse("TWO_FACTOR_REQUIRED");
  const totpTimes = (claims.amr ?? [])
    .filter((entry) => entry.method === "totp")
    .map((entry) => entry.timestamp)
    .filter((seconds) => Number.isFinite(seconds) && seconds > 0);
  if (totpTimes.length === 0) throw refuse("TWO_FACTOR_REQUIRED");
  const newest = Math.max(...totpTimes);
  if (newest - CLOCK_SKEW_S > deps.now() / 1000) throw refuse("SESSION_INVALID");
  const sessionId = SessionId.safeParse(claims["session_id"]);
  if (!sessionId.success) throw refuse("SESSION_INVALID");

  const appMetadata = claims.app_metadata ?? {};
  // Anything non-empty in either field claims membership, well-formed or not (fail closed); an
  // empty list or an empty role is no membership (an applicant, D-023).
  const membershipClaimed =
    nonEmpty(appMetadata["vendor_ids"]) || nonEmpty(appMetadata["vendor_role"]);
  const membership = Membership.safeParse(appMetadata);

  // Last: one short call to Supabase, only for a token every local check accepts.
  await deps.liveSessions.check(
    { jwt, sub: claims.sub, sessionId: sessionId.data, exp: claims.exp },
    deps.logger(correlationId),
  );
  return {
    claims,
    authUserId: claims.sub,
    sessionId: sessionId.data,
    twoFactorAt: new Date(newest * 1000).toISOString(),
    signedInAt: new Date(newest * 1000),
    vendorIds: membership.success ? (membership.data.vendor_ids ?? []) : [],
    vendorRole: membership.success ? membership.data.vendor_role : undefined,
    membershipClaimed,
  };
}

function checked<Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> {
  const output = schema.safeParse(value);
  if (!output.success) throw invariant("INTERNAL_ERROR", "output fails the contract");
  return output.data;
}

/** A vendor_ids or vendor_role that is absent, null, empty or an empty list claims nothing. */
const nonEmpty = (value: unknown): boolean =>
  value !== undefined &&
  value !== null &&
  value !== "" &&
  !(Array.isArray(value) && value.length === 0);

function jwtOf(input: unknown): string {
  const parsed = JwtInput.safeParse(input);
  if (!parsed.success) throw refuse("SESSION_INVALID");
  return parsed.data.jwt;
}

/**
 * Hey Dovo staff (D-080): role and email from `authsec.staff_roles`, never from a claim. Last, the
 * idle limit (D-084 item 3): a session whose last activity (the later of its last successful check
 * and its newest 2FA, a re-authentication) is more than 30 minutes ago is SESSION_INVALID;
 * otherwise it is recorded as seen now. Only a check that passed everything else is recorded.
 */
export async function verifyStaffSession(deps: SessionDeps, input: unknown, correlationId: string) {
  const session = await verifySession(deps, jwtOf(input), correlationId);
  const staff = await deps.store.findStaffRole(session.authUserId);
  if (staff === undefined) throw refuse("FORBIDDEN");
  // The record the owner's invite wrote must hold an address the contract (and the gateway's
  // Access match) accepts; one that does not is our data's fault, so refuse and say so.
  if (!Email.safeParse(staff.email).success) {
    throw invariant("FORBIDDEN", "staff record email fails the contract");
  }
  if (session.membershipClaimed) throw refuse("FORBIDDEN");
  if ((await deps.store.findVendorStaff(session.authUserId)).length > 0) throw refuse("FORBIDDEN");
  const live = await deps.store.touchStaffSession(
    session.sessionId,
    session.authUserId,
    session.signedInAt,
    STAFF_IDLE_MINUTES,
  );
  if (!live) throw refuse("SESSION_INVALID");
  return checked(authSecurityMethods.verifyStaffSession.output, {
    twoFactorAt: session.twoFactorAt,
    staffId: session.authUserId,
    role: staff.role,
    email: staff.email,
  });
}

/**
 * A vendor's staff member (D-023, D-083 item 2, D-084 item 2). Membership needs both sides:
 * `app_metadata` (written server-side) and this service's `vendor_staff_index`.
 * - With the vendor selector (`vendorId`): it must be in `app_metadata.vendor_ids`, a `vendor_role`
 *   must be claimed (any valid one: `app_metadata` holds one role, which cannot express a person who
 *   is owner at one vendor and staff at another), and the index must hold a row for this sign-in and
 *   that vendor, which gives the role, the staff id and the locations.
 * - Without it: exactly one vendor in `app_metadata.vendor_ids`, and its index row must have the
 *   claimed `vendor_role` (as slice 1).
 * The vendor's status comes from `authsec.vendor_status_cache` (through `VendorStatusSource`),
 * never the token; a vendor not in the cache is UNAVAILABLE, never defaulted (D-084 item 5).
 */
export async function verifyVendorSession(
  deps: SessionDeps,
  input: unknown,
  correlationId: string,
) {
  const parsed = VendorInput.safeParse(input);
  if (!parsed.success) {
    // A bad or missing token is SESSION_INVALID, as for every session check; a good token shape
    // with a malformed selector or an unknown field is VALIDATION_FAILED (an any-service code).
    const jwt = (input as Record<string, unknown> | null | undefined)?.["jwt"];
    throw refuse(SessionJwt.safeParse(jwt).success ? "VALIDATION_FAILED" : "SESSION_INVALID");
  }
  const selected = parsed.data.vendorId;
  const session = await verifySession(deps, parsed.data.jwt, correlationId);
  if ((await deps.store.findStaffRole(session.authUserId)) !== undefined) {
    throw refuse("FORBIDDEN");
  }
  if (session.vendorRole === undefined) throw refuse("FORBIDDEN");
  let vendorId: string;
  if (selected === undefined) {
    const [only, ...others] = session.vendorIds;
    if (only === undefined || others.length > 0) throw refuse("FORBIDDEN");
    vendorId = only;
  } else {
    if (!session.vendorIds.includes(selected)) throw refuse("FORBIDDEN");
    vendorId = selected;
  }
  const rows = await deps.store.findVendorStaff(session.authUserId);
  const row = rows.find((candidate) => candidate.vendorId === vendorId);
  if (row === undefined) throw refuse("FORBIDDEN");
  if (selected === undefined && row.role !== session.vendorRole) throw refuse("FORBIDDEN");

  const vendorStatus = await deps.vendorStatuses.get(vendorId, correlationId);
  if (vendorStatus === undefined) throw refuse("UNAVAILABLE");
  return checked(authSecurityMethods.verifyVendorSession.output, {
    twoFactorAt: session.twoFactorAt,
    authUserId: session.authUserId,
    staffId: row.staffId,
    vendorId,
    role: row.role,
    vendorStatus,
    locationIds: row.locationIds,
  });
}

/**
 * An applicant (D-023, D-080): AAL2, an email, no membership claim, no staff record, and no index
 * row but its own pending application's owner row (D-197, below); anything else is FORBIDDEN here. The email is the token's own `email` claim, which
 * Supabase sets from the account (not `user_metadata`); that it is verified rests on the project
 * requiring email confirmation before a password sign-in [CONFIRM the staging Auth setting].
 */
export async function verifyApplicantSession(
  deps: SessionDeps,
  input: unknown,
  correlationId: string,
) {
  const session = await verifySession(deps, jwtOf(input), correlationId);
  if (session.membershipClaimed) throw refuse("FORBIDDEN");
  if ((await deps.store.findStaffRole(session.authUserId)) !== undefined) {
    throw refuse("FORBIDDEN");
  }
  // The one index row a sign-in without a membership claim may have is its own application's
  // owner row, from vendor-service's event, while that store is still `applied` or `under_review`:
  // the token predates the application and has not refreshed yet (D-197). Anything else (another
  // role, another store, a status that is not a pending application, or none known) refuses.
  for (const row of await deps.store.findVendorStaff(session.authUserId)) {
    if (row.role !== "owner") throw refuse("FORBIDDEN");
    const status = await deps.vendorStatuses.get(row.vendorId, correlationId);
    if (status !== "applied" && status !== "under_review") throw refuse("FORBIDDEN");
  }
  const email = Email.safeParse(session.claims.email);
  if (!email.success) throw refuse("FORBIDDEN");
  return checked(authSecurityMethods.verifyApplicantSession.output, {
    authUserId: session.authUserId,
    email: email.data,
    twoFactorAt: session.twoFactorAt,
  });
}

/**
 * The retention function for `authsec.staff_session_seen` (D-084 readings, item 3): removes the
 * sessions idle past the limit, in batches, and returns how many went. Safe at any time: the idle
 * rule depends only on the later of last_seen_at and the 2FA time, and a removed row's
 * last_seen_at was already past the limit, so removing it never changes an outcome (src/db.ts,
 * STAFF_SEEN_SQL). Not scheduled yet: a cron trigger or an admin job
 * calls it when one is wired (CLAUDE.md, "Not built yet").
 */
export async function removeIdleStaffSessions(store: AuthStore): Promise<number> {
  let removed = 0;
  for (let batch = 0; batch < STAFF_RETENTION_MAX_BATCHES; batch++) {
    const count = await store.deleteIdleStaffSessions(STAFF_IDLE_MINUTES, STAFF_RETENTION_BATCH);
    removed += count;
    if (count < STAFF_RETENTION_BATCH) break;
  }
  return removed;
}
