import type { Envelope, VendorStatus } from "@heydovo/contracts";
import type { z } from "zod";
import type { VendorActionKind as VendorActionKindSchema } from "@heydovo/contracts";

import type { BlockRow, VendorStaffRow } from "./store";

/**
 * What slice 5 uses of the `authsec` schema (infra/db/migrations/0011): vendor action links,
 * action records with their button tokens, and the command signals behind the step-up hour.
 * The Postgres implementation is src/db.ts (`postgresVendorStore`); tests use an in-memory one
 * (test/vendor-helpers.ts) with the same rules.
 */

export type VendorActionKind = z.infer<typeof VendorActionKindSchema>;
export type VendorLinkAction = "ready" | "pause";
export type VendorLinkIssuer = "order-booking-service" | "vendor-service";
export type ActionRecordIssuer = "agent-orchestrator" | "notification-service";
export type ActionRefType = "order" | "booking" | "location";
/** `accept` only resets the run of declines (D-090); it never starts an hour. */
export type CommandSignal = "plain_decline" | "unknown_ref" | "accept";

/** `vendor_action_links`: one one-tap link, bound to one staff member and phone, one action. */
export interface VendorLinkRow {
  id: string;
  action: VendorLinkAction;
  staffId: string;
  vendorId: string;
  locationId: string;
  phoneE164: string;
  /** The order of a ready link; none for a pause. */
  orderId: string | undefined;
  /** Display only, for the page (D-090): the order's short ref (ready), the store, the language. */
  orderRef: string | undefined;
  storeName: string;
  locale: "en" | "fr";
  issuedBy: VendorLinkIssuer;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | undefined;
  voidedAt: Date | undefined;
}

export interface NewVendorLink {
  id: string;
  tokenHash: string;
  action: VendorLinkAction;
  staffId: string;
  vendorId: string;
  locationId: string;
  phoneE164: string;
  orderId: string | undefined;
  orderRef: string | undefined;
  storeName: string;
  locale: "en" | "fr";
  issuedBy: VendorLinkIssuer;
  idempotencyKey: string;
  validMinutes: number;
}

/** `action_records`: one per recipient phone of a message that invites a vendor action (§17). */
export interface ActionRecordRow {
  id: string;
  phoneE164: string;
  /** The staff member it was sent to: any staff change for them voids it (§17). */
  staffId: string;
  actions: VendorActionKind[];
  refType: ActionRefType | undefined;
  refId: string | undefined;
  issuedBy: ActionRecordIssuer;
  createdAt: Date;
  expiresAt: Date;
  usedAt: Date | undefined;
  voidedAt: Date | undefined;
}

export interface NewActionRecord {
  id: string;
  buttonTokenHash: string;
  phoneE164: string;
  staffId: string;
  actions: VendorActionKind[];
  refType: ActionRefType | undefined;
  refId: string | undefined;
  issuedBy: ActionRecordIssuer;
  idempotencyKey: string;
  validMinutes: number;
}

export interface VendorTx {
  /** A transaction-scoped advisory lock (src/db.ts SUBJECT_LOCK_SQL). */
  lockSubject(key: string): Promise<void>;
  /** The phone's active `step_up` and `staff_phone_frozen` blocks (not lifted, not ended). */
  activePhoneBlocks(phoneE164: string): Promise<BlockRow[]>;
  /** The `vendor_staff_index` row of this staff member at this vendor, if synced. */
  vendorStaff(vendorId: string, staffId: string): Promise<VendorStaffRow | undefined>;
  vendorStatus(vendorId: string): Promise<VendorStatus | undefined>;

  vendorLinkByKey(issuedBy: VendorLinkIssuer, key: string): Promise<VendorLinkRow | undefined>;
  /** A new token for the same link, only while it is unused, unvoided and live. */
  rekeyVendorLink(id: string, tokenHash: string): Promise<{ expiresAt: Date } | undefined>;
  /** Voids the phone's open links for this action and target (a fresh link replaces them). */
  voidVendorLinksFor(
    phoneE164: string,
    action: VendorLinkAction,
    orderId: string | undefined,
    locationId: string,
  ): Promise<number>;
  /**
   * The phone's links for this action and target (the order of a ready link, the location of a
   * pause) created within the last `windowMinutes`, used, voided or not: the hourly cap.
   */
  countRecentVendorLinks(
    phoneE164: string,
    action: VendorLinkAction,
    orderId: string | undefined,
    locationId: string,
    windowMinutes: number,
  ): Promise<number>;
  /** Undefined when the issuer's key was taken meanwhile. */
  insertVendorLink(link: NewVendorLink): Promise<{ expiresAt: Date } | undefined>;
  vendorLinkByHashForUpdate(tokenHash: string): Promise<VendorLinkRow | undefined>;
  /** One use: true only for the call that used it. */
  useVendorLink(id: string): Promise<boolean>;

  actionRecordByKey(
    issuedBy: ActionRecordIssuer,
    key: string,
  ): Promise<ActionRecordRow | undefined>;
  rekeyActionRecord(id: string, tokenHash: string): Promise<{ expiresAt: Date } | undefined>;
  insertActionRecord(record: NewActionRecord): Promise<{ expiresAt: Date } | undefined>;
  actionRecordByHashForUpdate(tokenHash: string): Promise<ActionRecordRow | undefined>;
  useActionRecord(id: string): Promise<boolean>;

  /** False when this phone already sent a signal under this key (a retry). */
  insertSignal(phoneE164: string, kind: CommandSignal, key: string): Promise<boolean>;
  /**
   * The phone's signals of this kind within the last `windowMinutes`, counting only those after the
   * end of its latest step-up hour (lifted early, or run out): nothing from before or during an
   * hour starts the next one. Declines count only after the phone's latest accept (D-090: "in a
   * row").
   */
  countSignals(phoneE164: string, kind: CommandSignal, windowMinutes: number): Promise<number>;
  insertStepUp(phoneE164: string, minutes: number): Promise<{ id: string; until: Date }>;
  /** Voids every open link and action record of the phone (a step-up hour starting). */
  voidPhoneActions(phoneE164: string): Promise<{ links: number; records: number }>;
  /** Voids the open links and records for this order or booking issued at or before `at`. */
  voidRefActions(
    refType: "order" | "booking",
    refId: string,
    at: Date,
  ): Promise<{ links: number; records: number }>;
  /**
   * Voids the open links (of that vendor) and action records bound to a staff member: any staff
   * change for them (§17).
   */
  voidStaffActions(vendorId: string, staffId: string): Promise<{ links: number; records: number }>;

  writeEvent(envelope: Envelope): Promise<void>;
}

export interface VendorActionStore {
  transaction<T>(work: (tx: VendorTx) => Promise<T>, access?: "read" | "write"): Promise<T>;
  /** For `resolveLink`: the vendor action link whose token hashes to this. */
  findVendorLinkByHash(tokenHash: string): Promise<VendorLinkRow | undefined>;
  /**
   * Retention: removes up to `limit` signals older than `olderThanMinutes` (oldest first) and
   * returns how many went. The database allows nothing younger (0011's delete policy).
   */
  deleteOldSignals(olderThanMinutes: number, limit: number): Promise<number>;
}
