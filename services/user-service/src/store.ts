import type {
  ConsentKind,
  ConsentMethod,
  Envelope,
  Fulfilment,
  Locale,
  OnboardingStep,
  PrivacyRequestKind,
  PrivacyRequestStatus,
  SecurityEmailWhich,
  UserCloseMode,
  UserStatus,
} from "@heydovo/contracts";
import type { z } from "zod";

/**
 * What the methods need from the database, one transaction at a time (src/db.ts is the Postgres
 * implementation; test/memory-store.ts the in-memory one). The rules live in the callers; these
 * are plain reads and writes, so the two implementations cannot disagree on a rule.
 */

/**
 * The steps the table holds: the contract also names VAULT_OFFERED (D-156), which migration 0019's
 * check does not allow yet, so no row carries it until user-service's own PR moves the step and the
 * table together (D-156 item 5).
 */
type Step = Exclude<z.infer<typeof OnboardingStep>, "VAULT_OFFERED">;

/** The person a request acts for (RLS `user`), or the service's own work (RLS `system`). */
export type Actor = { kind: "user"; userId: string } | { kind: "system" };

export interface OnboardingData {
  language?: Locale | undefined;
  firstName?: string | undefined;
  addressId?: string | undefined;
}

export interface UserRow {
  id: string;
  phoneE164?: string | undefined;
  /** A WhatsApp BSUID waiting for the phone's one-time code before it is linked. */
  pendingBsuid?: string | undefined;
  firstName?: string | undefined;
  language: Locale;
  status: z.infer<typeof UserStatus>;
  onboardingStep: Step;
  onboardingData: OnboardingData;
  onboardingUpdatedAt: Date;
  reminderSentAt?: Date | undefined;
  fulfilmentDefault?: z.infer<typeof Fulfilment> | undefined;
  phoneVerifiedAt?: Date | undefined;
  pinSetAt?: Date | undefined;
  /**
   * Set while an address is held before verification (D-105: required to verify, confirmed or
   * not; cleared if every one is removed first), and kept once verified.
   */
  emailSavedAt?: Date | undefined;
  verifiedAt?: Date | undefined;
  /** Frozen blocks set minus those lifted; Frozen while above 0. */
  frozenCount: number;
  closedAt?: Date | undefined;
  closeMode?: z.infer<typeof UserCloseMode> | undefined;
  createdAt: Date;
}

export interface AddressRow {
  id: string;
  userId: string;
  label?: string | undefined;
  line1: string;
  line2?: string | undefined;
  city: string;
  province: string;
  postalCode: string;
  lat: number;
  lng: number;
  providerPlaceId?: string | undefined;
  deliveryNotes?: string | undefined;
  isDefault: boolean;
  createdAt: Date;
}

export interface ConsentRow {
  id: string;
  userId: string;
  kind: z.infer<typeof ConsentKind>;
  version: string;
  granted: boolean;
  method: z.infer<typeof ConsentMethod>;
  source?: string | undefined;
  at: Date;
}

export interface EmailRow {
  id: string;
  userId: string;
  email: string;
  role: Exclude<z.infer<typeof SecurityEmailWhich>, never>;
  createdAt: Date;
  removedAt?: Date | undefined;
}

export interface PrivacyRequestRow {
  id: string;
  userId: string;
  kind: z.infer<typeof PrivacyRequestKind>;
  status: z.infer<typeof PrivacyRequestStatus>;
  mode?: z.infer<typeof UserCloseMode> | undefined;
  createdAt: Date;
  dueAt: Date;
  overdueFlaggedAt?: Date | undefined;
  completedAt?: Date | undefined;
}

export interface KeyedRow {
  requestHash: string;
  response: unknown;
}

export interface Tx {
  /** `lock`: `for update`, so one person's writes take turns. */
  user(id: string, lock?: boolean): Promise<UserRow | undefined>;
  userByPhone(phoneE164: string): Promise<UserRow | undefined>;
  /** A linked BSUID's user; with `pending`, also a user whose BSUID is not linked yet. */
  userByBsuid(bsuid: string, pending: boolean): Promise<UserRow | undefined>;
  insertUser(row: UserRow): Promise<void>;
  /** Writes every mutable column of the row back. */
  saveUser(row: UserRow): Promise<void>;
  /** `pinLinked`: linked to an account that already held the number, with its PIN (D-106). */
  linkBsuid(bsuid: string, userId: string, pinLinked?: boolean): Promise<void>;
  /** Removes the person's PIN-linked BSUIDs ("That wasn't me", D-106). */
  unlinkPinLinked(userId: string): Promise<void>;
  bsuids(userId: string): Promise<string[]>;

  /** Oldest first; `after` is the previous page's last id. */
  addresses(userId: string, after: string | undefined, limit: number): Promise<AddressRow[]>;
  address(userId: string, addressId: string): Promise<AddressRow | undefined>;
  insertAddress(row: AddressRow): Promise<void>;
  /** Makes it the only default. */
  setDefaultAddress(userId: string, addressId: string): Promise<void>;
  addToWaitlist(userId: string, postalPrefix: string): Promise<void>;

  consents(userId: string): Promise<ConsentRow[]>;
  insertConsent(row: ConsentRow): Promise<void>;

  /** Serialises writes under one key (an advisory lock for the transaction). */
  lockKey(method: string, key: string): Promise<void>;
  keyed(method: string, key: string): Promise<KeyedRow | undefined>;
  /** Refuses IDEMPOTENCY_KEY_REUSED when the key is already taken (another person's included). */
  putKeyed(method: string, key: string, userId: string | undefined, row: KeyedRow): Promise<void>;

  writeEvent(envelope: Envelope): Promise<void>;
  /** True the first time this event id is seen (packages/sdk processOnce). */
  recordEvent(eventId: string): Promise<boolean>;

  /** The person's addresses, dropped ones included while still readable (72 hours). */
  emails(userId: string): Promise<EmailRow[]>;
  insertEmail(row: EmailRow): Promise<void>;
  /** Writes the role and removal back. */
  saveEmail(row: EmailRow): Promise<void>;
  deleteEmail(id: string): Promise<void>;

  privacyRequests(userId: string): Promise<PrivacyRequestRow[]>;
  /**
   * `phoneE164`: the closed account's number, held with its open delete request for
   * messaging-gateway alone (D-119). Never on `PrivacyRequestRow`, so no other read carries it.
   */
  insertPrivacyRequest(row: PrivacyRequestRow, phoneE164?: string): Promise<void>;
  /** The number the user's open delete request holds; undefined with no open delete request. */
  erasureTarget(userId: string): Promise<{ phoneE164?: string } | undefined>;
  /** Nulls the number a delete request holds. */
  dropErasurePhone(requestId: string): Promise<void>;
  /** Writes the status and the completion back (never the overdue flag). */
  savePrivacyRequest(row: PrivacyRequestRow): Promise<void>;
  /** Sets the overdue flag alone, once. */
  flagOverdue(requestId: string, at: Date): Promise<void>;
  /**
   * Open requests not flagged overdue yet (100 at most): delete requests opened before `before`
   * with no open legal hold, and access or portability requests due before `now`.
   */
  overdueRequests(before: Date, now: Date): Promise<PrivacyRequestRow[]>;
  erasureAnswers(requestId: string): Promise<string[]>;
  /** Records a service's answer once. */
  addErasureAnswer(requestId: string, service: string): Promise<void>;
  /** Closed users whose own part (user-service's) is not erased yet. */
  closedNotErased(limit: number): Promise<string[]>;
  /** Erases user-service's own part beyond the users row (§22): links, addresses, and the rest. */
  eraseOwnPart(userId: string): Promise<void>;
  /**
   * Erases security addresses dropped more than 72 hours ago, and saveEmailAddress's keyed answers
   * older than 72 hours (their request hash is an unkeyed hash of the address).
   */
  purgeDroppedEmails(): Promise<number>;
}

export interface Store {
  tx<T>(actor: Actor, work: (tx: Tx) => Promise<T>, access?: "read" | "write"): Promise<T>;
}
