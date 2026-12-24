import type { Envelope, VendorKind, VendorStaffRole, VendorStatus } from "@heydovo/contracts";
import type { VendorDocumentKind, VendorDocumentStatus } from "@heydovo/contracts";
import type { z } from "zod";

/**
 * What the methods need from the database, one transaction at a time (src/db.ts is the Postgres
 * implementation; test/memory-store.ts the in-memory one). The rules live in the callers; these
 * are plain reads and writes. Two statements are rules in SQL and have no in-memory twin:
 * `candidates` (PostGIS) and `holdSlot`'s compare-and-set; infra/db/tests/25_vendors.sql tests them.
 */

type Kind = z.infer<typeof VendorKind>;
type Status = z.infer<typeof VendorStatus>;
type Role = z.infer<typeof VendorStaffRole>;
export type DocKind = z.infer<typeof VendorDocumentKind>;
type DocStatus = z.infer<typeof VendorDocumentStatus>;

/**
 * Who a transaction acts for (docs/RLS_POLICIES.md): a vendor's person (its vendor, role and the
 * vendor's status), Hey Dovo staff (their role), or the service's own work (`system`, set only by
 * src/system.ts).
 */
export type Actor =
  | { kind: "vendor"; vendorId: string; role: Role; status: Status }
  | { kind: "staff"; staffRole: "owner" | "support" | "finance" | "ops" }
  | { kind: "system" };

export interface Point {
  lat: number;
  lng: number;
}

export interface VendorRow {
  id: string;
  kind: Kind;
  legalName: string;
  displayName: string;
  /** The store's public contact phone (D-128 item 1); never a staff member's verified number. */
  publicPhoneE164?: string | undefined;
  businessNumber?: string | undefined;
  gstHstNumber?: string | undefined;
  status: Status;
  statusReason?: string | undefined;
  commissionBpsOverride?: number | undefined;
  stripeConnectAccountId?: string | undefined;
  ratingAvg?: number | undefined;
  ratingCount: number;
  acceptRate?: number | undefined;
  onTimeRate?: number | undefined;
  legalHold: boolean;
  closedAt?: Date | undefined;
  createdAt: Date;
}

export interface CategoryRow {
  vendorId: string;
  category: string;
  pausedAt?: Date | undefined;
}

export interface RequiredDocument {
  vendorKind: Kind;
  /** Undefined: every category of that kind. */
  category?: string | undefined;
  docKind: DocKind;
}

export interface LocationRow {
  id: string;
  vendorId: string;
  line1: string;
  line2?: string | undefined;
  city: string;
  province: string;
  postalCode: string;
  point?: Point | undefined;
  timezone: string;
  pickupEnabled: boolean;
  deliveryEnabled: boolean;
  selfDeliveryEnabled: boolean;
  deliveryRadiusM: number;
  /** Polygons, each a closed ring of points. */
  serviceArea?: Point[][] | undefined;
  pickupHoldMinutes: number;
  paused: boolean;
  pausedAt?: Date | undefined;
  createdAt: Date;
}

/** Get started step 2 on a location (D-191): its ways besides the hours. */
export interface SetupRow {
  locationId: string;
  vendorId: string;
  pickupEnabled: boolean;
  deliveryEnabled: boolean;
  servicePlaces: ("vendor_place" | "customer_place")[];
  prepMinutes?: number | undefined;
  travelRadiusM?: number | undefined;
}

export interface HoursRow {
  locationId: string;
  weekday: number;
  /** "HH:MM" in the location's timezone. */
  opens: string;
  closes: string;
}

export interface ClosureRow {
  id: string;
  locationId: string;
  startsAt: Date;
  endsAt: Date;
  reason?: string | undefined;
}

export interface DocumentRow {
  id: string;
  vendorId: string;
  kind: DocKind;
  r2Key: string;
  contentType: string;
  sizeBytes: number;
  /** "YYYY-MM-DD". */
  expiresAt?: string | undefined;
  status: DocStatus;
  reason?: string | undefined;
  reviewedBy?: string | undefined;
  reviewedAt?: Date | undefined;
  remindedDays?: number | undefined;
  createdAt: Date;
}

/** A document whose file this service stored itself (D-194). */
export interface DocumentFileRow {
  id: string;
  vendorId: string;
  kind: DocKind;
  r2Key: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

export interface StaffRow {
  id: string;
  vendorId: string;
  authUserId: string;
  role: Role;
  locationIds: string[];
  phoneE164?: string | undefined;
  phoneVerifiedAt?: Date | undefined;
  pendingPhoneE164?: string | undefined;
  pendingChallengeId?: string | undefined;
  pendingExpiresAt?: Date | undefined;
  createdAt: Date;
}

export interface SlotRow {
  id: string;
  vendorId: string;
  startsAt: Date;
  endsAt: Date;
  status: "free" | "held" | "booked";
  bookingId?: string | undefined;
  holdExpiresAt?: Date | undefined;
}

export interface CandidateQuery {
  point: Point;
  kind: Kind;
  category?: string | undefined;
  fulfilment?: "delivery" | "pickup" | undefined;
  at: Date;
  pickupMaxM: number;
  /** The clock: a hold that expired before it frees its slot. */
  now: Date;
}

export interface Candidate {
  vendorId: string;
  locationId: string;
  distanceM: number;
}

export interface KeyedRow {
  requestHash: string;
  response: unknown;
}

export interface Tx {
  /** `lock`: `for update`, so one vendor's writes take turns. */
  vendor(id: string, lock?: boolean): Promise<VendorRow | undefined>;
  insertVendor(row: VendorRow): Promise<void>;
  /** Writes display name, public phone, status, reason and closing back. */
  saveVendor(row: VendorRow): Promise<void>;

  categories(vendorId: string): Promise<CategoryRow[]>;
  insertCategory(row: CategoryRow): Promise<void>;
  /** Sets or clears the pause on the named categories; returns those whose state changed. */
  setCategoriesPaused(
    vendorId: string,
    categories: string[],
    at: Date | undefined,
  ): Promise<string[]>;
  requiredDocuments(kind: Kind): Promise<RequiredDocument[]>;

  locations(vendorId: string): Promise<LocationRow[]>;
  location(id: string, lock?: boolean): Promise<LocationRow | undefined>;
  insertLocation(row: LocationRow): Promise<void>;
  /** Writes every mutable column back. */
  saveLocation(row: LocationRow): Promise<void>;
  /** The vendor's first location's step 2 answers (D-191), point or not. */
  setup(vendorId: string, lock?: boolean): Promise<SetupRow | undefined>;
  saveSetup(row: SetupRow): Promise<void>;
  hours(locationIds: string[]): Promise<HoursRow[]>;
  replaceHours(locationId: string, rows: HoursRow[]): Promise<void>;
  closures(locationIds: string[]): Promise<ClosureRow[]>;
  replaceClosures(locationId: string, rows: ClosureRow[]): Promise<void>;

  /** The newest 50. */
  documents(vendorId: string): Promise<DocumentRow[]>;
  /** Every approved document valid on `day` ("YYYY-MM-DD"), however many rows there are. */
  validDocuments(vendorId: string, day: string): Promise<DocumentRow[]>;
  /** Every document's R2 key (retention), however many rows there are. */
  documentKeys(vendorId: string): Promise<string[]>;
  document(id: string, lock?: boolean): Promise<DocumentRow | undefined>;
  insertDocument(row: DocumentRow): Promise<void>;
  /** A `pending` row for a file already stored through the R2 binding (D-194), with its SHA-256. */
  insertUpload(row: DocumentRow & { sha256: string }): Promise<void>;
  /** A document with a stored file (a SHA-256), as RLS lets the actor see it (D-194). */
  documentFile(id: string): Promise<DocumentFileRow | undefined>;
  /** Writes status, reason, review and reminder back. */
  saveDocument(row: DocumentRow): Promise<void>;
  /** Approved documents expiring on or before `until` ("YYYY-MM-DD"), oldest first, at most 200. */
  expiringDocuments(until: string): Promise<DocumentRow[]>;

  staff(vendorId: string): Promise<StaffRow[]>;
  staffMember(id: string, lock?: boolean): Promise<StaffRow | undefined>;
  /** Every membership of one person (system). */
  staffByAuthUser(authUserId: string): Promise<StaffRow[]>;
  /** Memberships whose verified number is this one (system). */
  staffByPhone(phoneE164: string): Promise<StaffRow[]>;
  insertStaff(row: StaffRow): Promise<void>;
  /** Writes the phone and the pending challenge back. */
  saveStaff(row: StaffRow): Promise<void>;

  /** True when the number is the public phone of a vendor this person does not own (system). */
  publicPhoneTaken(phoneE164: string, authUserId: string): Promise<boolean>;
  /** The person a verified staff number belongs to (system). */
  phoneHolder(phoneE164: string): Promise<string | undefined>;
  /** Claims a number for a person; false when another person holds it or another's public phone. */
  claimPhone(phoneE164: string, authUserId: string): Promise<boolean>;
  /** Frees a number no membership of that person uses any more. */
  releasePhone(phoneE164: string, authUserId: string): Promise<void>;

  /** Free slots of the vendor that start in the range (an expired hold counts as free), at most 200. */
  freeSlots(vendorId: string, from: Date, to: Date, now: Date): Promise<SlotRow[]>;
  /**
   * Holds the vendor's slot with exactly that start and end, for the booking, until `until`, when
   * it is free or its hold has expired (one statement, so two holds cannot both win). `taken`: it
   * is held or booked; undefined: no such slot.
   */
  holdSlot(
    vendorId: string,
    startsAt: Date,
    endsAt: Date,
    bookingId: string,
    until: Date,
    now: Date,
  ): Promise<SlotRow | "taken" | undefined>;
  slot(id: string): Promise<SlotRow | undefined>;
  /** A held slot back to free; booked slots are left alone. */
  releaseSlot(id: string): Promise<void>;
  /** The slot back to free while that booking holds it or has it booked; false otherwise. */
  releaseBookingSlot(id: string, bookingId: string): Promise<boolean>;
  /**
   * The vendor's slot with exactly that start and end booked for the booking, while that booking
   * holds it (its hold lapsed or not) or has it booked; false when it names no such booking.
   */
  bookSlot(vendorId: string, startsAt: Date, endsAt: Date, bookingId: string): Promise<boolean>;
  /** Every slot the booking holds or has booked back to free. */
  freeBookingSlots(bookingId: string): Promise<void>;

  candidates(query: CandidateQuery): Promise<Candidate[]>;

  /** True when this review was not counted yet. */
  addRating(reviewId: string, vendorId: string, rating: number): Promise<boolean>;
  /** The vendor whose rating it was, when it was counted. */
  removeRating(reviewId: string): Promise<string | undefined>;
  /** Recomputes the vendor's rating from its counted reviews. */
  refreshRating(vendorId: string): Promise<void>;

  /** Closed vendors past `before`, without a legal hold, that still have documents or phones. */
  retentionDue(before: Date, limit: number): Promise<string[]>;
  /** Deletes the vendor's documents; returns their R2 keys. */
  deleteDocuments(vendorId: string): Promise<string[]>;
  /** Removes the vendor's staff phone numbers and frees them. */
  eraseStaffPhones(vendorId: string): Promise<void>;

  /**
   * From here to the end of the transaction, acts as this store's person: `apply` finds the
   * applicant as the system and then writes under the store's own rules (docs/RLS_POLICIES.md).
   */
  actAs(person: Extract<Actor, { kind: "vendor" }>): Promise<void>;
  /** Serialises writes under one key (an advisory lock for the transaction). */
  lockKey(method: string, key: string): Promise<void>;
  keyed(method: string, key: string): Promise<KeyedRow | undefined>;
  /** Refuses IDEMPOTENCY_KEY_REUSED when the key is already taken. */
  putKeyed(method: string, key: string, vendorId: string | undefined, row: KeyedRow): Promise<void>;

  writeEvent(envelope: Envelope): Promise<void>;
  /** True the first time this event id is seen. */
  recordEvent(eventId: string): Promise<boolean>;
}

export interface Store {
  tx<T>(actor: Actor, work: (tx: Tx) => Promise<T>, access?: "read" | "write"): Promise<T>;
}
