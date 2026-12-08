import type {
  BlockKind,
  LinkPurpose,
  RefType,
  StaffRole,
  VendorStaffRole,
  VendorStatus,
} from "@heydovo/contracts";

/**
 * What slices 1 and 1b use of the `authsec` schema (infra/db/migrations/0006, 0007). The
 * Postgres implementation is src/db.ts; tests use an in-memory one. The only writes are the staff
 * idle limit's last-seen time and its retention (D-084 item 3).
 */

export interface LinkRow {
  id: string;
  userId: string;
  /** As stored. A value outside the contract's purposes is refused as LINK_INVALID. */
  purpose: LinkPurpose | (string & {});
  refType: RefType | undefined;
  refId: string | undefined;
  amountCents: number | undefined;
  /** The bound summary hash (`pin_approve` and the booking pages); `LinkView` shows a `final_price` one. */
  summaryHash?: string | undefined;
  expiresAt: Date;
  usedAt: Date | undefined;
  /** Set when the link was created to need a one-time code (src/links.ts adds the rules). */
  otpRequired: boolean;
  otpVerifiedAt: Date | undefined;
}

export type BlockSubjectType = "user" | "staff_phone";

export interface BlockRow {
  id: string;
  subjectType: BlockSubjectType;
  /** A user id (UUID) or a staff phone (E.164). */
  subjectId: string;
  kind: BlockKind;
  setAt: Date;
  until: Date | undefined;
  liftedAt: Date | undefined;
}

export interface StaffRoleRow {
  authUserId: string;
  role: StaffRole;
  /** Written by the owner's invite (D-080): the address the Access sign-in must match. */
  email: string;
}

export interface VendorStaffRow {
  authUserId: string;
  vendorId: string;
  staffId: string;
  role: VendorStaffRole;
  locationIds: string[];
}

export interface AuthStore {
  /** The link whose token hashes to `tokenHash` (lowercase hex SHA-256). Never by the raw token. */
  findLinkByTokenHash(tokenHash: string): Promise<LinkRow | undefined>;
  /** The most recent blocks on a subject, lifted and ended ones included, newest first. */
  listBlocks(subjectType: BlockSubjectType, subjectId: string, limit: number): Promise<BlockRow[]>;
  /** The most recent blocks of these kinds on a subject, newest first (the first-spend rules). */
  listBlocksOfKinds(
    subjectType: BlockSubjectType,
    subjectId: string,
    kinds: readonly BlockKind[],
    limit: number,
  ): Promise<BlockRow[]>;
  findStaffRole(authUserId: string): Promise<StaffRoleRow | undefined>;
  /** Every vendor membership synced for this sign-in (one row per vendor). */
  findVendorStaff(authUserId: string): Promise<VendorStaffRow[]>;
  /** The vendor's status from `vendor_status_cache`; undefined when the vendor is not in it. */
  findVendorStatus(vendorId: string): Promise<VendorStatus | undefined>;
  /**
   * The staff idle limit (D-084 item 3): true, and the session recorded as seen now, when its last
   * activity, the later of its stored last-seen time and `signedInAt` (its newest 2FA), is within
   * `idleMinutes`; false otherwise, or when its record is another sign-in's.
   */
  touchStaffSession(
    sessionId: string,
    authUserId: string,
    signedInAt: Date,
    idleMinutes: number,
  ): Promise<boolean>;
  /** Retention: removes up to `limit` sessions idle more than `idleMinutes`; returns how many. */
  deleteIdleStaffSessions(idleMinutes: number, limit: number): Promise<number>;
}
