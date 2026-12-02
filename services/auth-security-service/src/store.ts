import type {
  BlockKind,
  LinkPurpose,
  RefType,
  StaffRole,
  VendorStaffRole,
} from "@heydovo/contracts";

/**
 * What slice 1 reads from the `authsec` schema (infra/db/migrations/0006). The Postgres
 * implementation is src/db.ts; tests use an in-memory one. Rows are read only: slice 1 writes
 * nothing.
 */

export interface LinkRow {
  id: string;
  userId: string;
  /** As stored. A value outside the contract's purposes is refused as LINK_INVALID. */
  purpose: LinkPurpose | (string & {});
  refType: RefType | undefined;
  refId: string | undefined;
  amountCents: number | undefined;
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
}
