import { authSecurityMethods, SessionJwt, VendorStaffRole } from "@heydovo/contracts";
import { z } from "zod";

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
 */

const JwtInput = z.strictObject({ jwt: SessionJwt });

const Membership = z.object({
  vendor_ids: z.array(z.uuid()).max(50).optional(),
  vendor_role: VendorStaffRole.optional(),
});

const Email = z.email().max(320);

export interface SessionDeps {
  verifier: SessionVerifier;
  store: AuthStore;
  vendorStatuses: VendorStatusSource;
  now: () => number;
}

interface Verified {
  claims: SessionClaims;
  authUserId: string;
  twoFactorAt: string;
  /** Membership as `app_metadata` claims it; undefined fields are absent. */
  vendorIds: readonly string[];
  vendorRole: VendorStaffRole | undefined;
  /** Something about vendor membership is in `app_metadata`, well-formed or not. */
  membershipClaimed: boolean;
}

async function verifySession(deps: SessionDeps, input: unknown): Promise<Verified> {
  const parsed = JwtInput.safeParse(input);
  if (!parsed.success) throw refuse("SESSION_INVALID");
  const claims = await deps.verifier.verify(parsed.data.jwt);

  if (claims.aal !== "aal2") throw refuse("TWO_FACTOR_REQUIRED");
  const totpTimes = (claims.amr ?? [])
    .filter((entry) => entry.method === "totp")
    .map((entry) => entry.timestamp)
    .filter((seconds) => Number.isFinite(seconds) && seconds > 0);
  if (totpTimes.length === 0) throw refuse("TWO_FACTOR_REQUIRED");
  const newest = Math.max(...totpTimes);
  if (newest - CLOCK_SKEW_S > deps.now() / 1000) throw refuse("SESSION_INVALID");

  const appMetadata = claims.app_metadata ?? {};
  // Anything non-empty in either field claims membership, well-formed or not (fail closed); an
  // empty list or an empty role is no membership (an applicant, D-023).
  const membershipClaimed =
    nonEmpty(appMetadata["vendor_ids"]) || nonEmpty(appMetadata["vendor_role"]);
  const membership = Membership.safeParse(appMetadata);
  return {
    claims,
    authUserId: claims.sub,
    twoFactorAt: new Date(newest * 1000).toISOString(),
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

/** Hey Dovo staff (D-080): role and email from `authsec.staff_roles`, never from a claim. */
export async function verifyStaffSession(deps: SessionDeps, input: unknown) {
  const session = await verifySession(deps, input);
  const staff = await deps.store.findStaffRole(session.authUserId);
  if (staff === undefined) throw refuse("FORBIDDEN");
  // The record the owner's invite wrote must hold an address the contract (and the gateway's
  // Access match) accepts; one that does not is our data's fault, so refuse and say so.
  if (!Email.safeParse(staff.email).success) {
    throw invariant("FORBIDDEN", "staff record email fails the contract");
  }
  if (session.membershipClaimed) throw refuse("FORBIDDEN");
  if ((await deps.store.findVendorStaff(session.authUserId)).length > 0) throw refuse("FORBIDDEN");
  return checked(authSecurityMethods.verifyStaffSession.output, {
    twoFactorAt: session.twoFactorAt,
    staffId: session.authUserId,
    role: staff.role,
    email: staff.email,
  });
}

/**
 * A vendor's staff member (D-023): membership from `app_metadata.vendor_ids` / `vendor_role` AND a
 * matching `authsec.vendor_staff_index` row (same vendor, same role), the staff id and locations
 * from that row, and the vendor's status from vendor-service, never the token. One vendor per
 * session: `app_metadata` holds one `vendor_role`, and the contract returns one vendor, so a
 * sign-in listing several vendors is refused [CONFIRM: staff at two vendors, D-059].
 */
export async function verifyVendorSession(
  deps: SessionDeps,
  input: unknown,
  correlationId: string,
) {
  const session = await verifySession(deps, input);
  if ((await deps.store.findStaffRole(session.authUserId)) !== undefined) {
    throw refuse("FORBIDDEN");
  }
  const [vendorId, ...others] = session.vendorIds;
  if (vendorId === undefined || others.length > 0 || session.vendorRole === undefined) {
    throw refuse("FORBIDDEN");
  }
  const rows = await deps.store.findVendorStaff(session.authUserId);
  const row = rows.find((candidate) => candidate.vendorId === vendorId);
  if (row?.role !== session.vendorRole) throw refuse("FORBIDDEN");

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
 * An applicant (D-023, D-080): AAL2, an email, and no vendor membership or staff record at all; a
 * session with any of those is FORBIDDEN here. The email is the token's own `email` claim, which
 * Supabase sets from the account (not `user_metadata`); that it is verified rests on the project
 * requiring email confirmation before a password sign-in [CONFIRM the staging Auth setting].
 */
export async function verifyApplicantSession(deps: SessionDeps, input: unknown) {
  const session = await verifySession(deps, input);
  if (session.membershipClaimed) throw refuse("FORBIDDEN");
  if ((await deps.store.findStaffRole(session.authUserId)) !== undefined) {
    throw refuse("FORBIDDEN");
  }
  if ((await deps.store.findVendorStaff(session.authUserId)).length > 0) throw refuse("FORBIDDEN");
  const email = Email.safeParse(session.claims.email);
  if (!email.success) throw refuse("FORBIDDEN");
  return checked(authSecurityMethods.verifyApplicantSession.output, {
    authUserId: session.authUserId,
    email: email.data,
    twoFactorAt: session.twoFactorAt,
  });
}
