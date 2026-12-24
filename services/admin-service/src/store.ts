import type { Actor as OpenedBy, Envelope, ReviewItemKind, StaffRole } from "@heydovo/contracts";

import type { FlagRules } from "./flags";

/**
 * What this service keeps (schema `admin`, migration 0048) and the one interface the logic uses to
 * reach it. The Postgres implementation is src/db.ts; every `tx` is one transaction, as the actor
 * given.
 */

/** Who a transaction runs as (docs/RLS_POLICIES.md): a signed-in staff member, or our own work. */
export type Actor = { kind: "staff"; id: string; role: StaffRole } | { kind: "system" };

export type SubjectType =
  "user" | "staff_phone" | "vendor" | "order" | "booking" | "chargeback_case";
export type ItemStatus = "open" | "in_review" | "resolved";

export interface ItemRow {
  id: string;
  kind: ReviewItemKind;
  subjectType: SubjectType;
  subjectId: string;
  openedBy: OpenedBy;
  reason: string;
  status: ItemStatus;
  assigneeId: string | undefined;
  slaDueAt: Date;
  resolution: string | undefined;
  resolvedBy: string | undefined;
  createdAt: Date;
  resolvedAt: Date | undefined;
}

type Subject = Pick<ItemRow, "kind" | "subjectType" | "subjectId">;
export type NewItem = Pick<
  ItemRow,
  "id" | "kind" | "subjectType" | "subjectId" | "openedBy" | "reason" | "slaDueAt" | "createdAt"
> & {
  /** What set it off: the same alarm about the same subject is one unresolved item. */
  alarm: string;
  /** Stripe's deadline, for a chargeback alone. */
  evidenceDueAt?: Date | undefined;
};

/** Something an event said has ended: a handoff, a chargeback case, or a block (by its kind). */
export interface Ending {
  topic: string;
  subjectId: string;
  endedAt: Date;
  outcome: string;
}

export interface ItemsQuery {
  kinds: readonly ReviewItemKind[];
  status: ItemStatus | undefined;
  assignee: "me" | "none" | "anyone";
  staffId: string;
  after: { slaDueAt: Date; id: string } | undefined;
  limit: number;
}

/** One line of the append-only audit log: who did what to what. Never a phone number or free text. */
export interface AuditEntry {
  actor: { kind: OpenedBy["kind"]; id?: string | undefined };
  action: string;
  targetType: string;
  targetId: string;
  before?: unknown;
  after?: unknown;
  correlationId: string;
  at: Date;
}

/** A setting (one leaf of the contract's `Settings`) that was changed from its default. */
export interface SettingRow {
  key: string;
  value: unknown;
  version: number;
  updatedBy: string;
  updatedAt: Date;
}

export interface FlagRow {
  key: string;
  enabled: boolean;
  rules: FlagRules;
  version: number;
  updatedBy: string;
  updatedAt: Date;
}

export interface KeyedAnswer {
  requestHash: string;
  response: unknown;
}

export interface Tx {
  /** Takes a transaction lock on `scope:key` (held until the transaction ends). */
  lock(scope: string, key: string): Promise<void>;

  insertItem(item: NewItem): Promise<void>;
  /** An unresolved item of the same kind, subject and alarm. */
  unresolvedItem(item: Subject & { alarm: string }): Promise<string | undefined>;
  /** Puts `note` before the reason of the subject's unresolved items (of one alarm); their ids. */
  noteItems(items: Subject & { alarm?: string | undefined }, note: string): Promise<string[]>;
  /** The newest item of a chargeback case. */
  chargebackItem(caseId: string): Promise<(ItemRow & { evidenceDueAt: Date }) | undefined>;
  moveDeadline(
    id: string,
    to: { slaDueAt: Date; evidenceDueAt: Date; reason: string },
  ): Promise<void>;
  /** Closes a chargeback's item as its case closes, in nobody's name. */
  closeChargeback(id: string, outcome: { resolution: string; at: Date }): Promise<ItemRow>;
  /** The item, locked until the transaction ends; undefined when it does not exist or is not this role's to see. */
  itemForUpdate(id: string): Promise<ItemRow | undefined>;
  items(query: ItemsQuery): Promise<ItemRow[]>;
  assignItem(id: string, assigneeId: string): Promise<ItemRow>;
  resolveItem(
    id: string,
    outcome: { resolution: string; resolvedBy: string; resolvedAt: Date },
  ): Promise<ItemRow>;
  /**
   * Unresolved items past their deadline that were not reported in the last 24 hours, or, on the
   * day of Stripe's deadline (Toronto), not yet that day; marked as reported at `now`.
   */
  takeOverdue(
    now: Date,
    limit: number,
  ): Promise<{ id: string; kind: string; evidenceDue: boolean }[]>;

  /** Remembers an ending (30 days), so what it ends can still arrive after it. */
  rememberEnding(ending: Ending): Promise<void>;
  /** The first ending of this after `since`. */
  endingAfter(topic: string, subjectId: string, since: Date): Promise<Ending | undefined>;
  purgeEndings(before: Date): Promise<number>;

  /** Asked again under the same id: one session, from the later moment on and open again. */
  insertSession(session: {
    id: string;
    conversationId: string;
    userId: string;
    reason: string;
    requestedAt: Date;
  }): Promise<void>;
  /** Ends the conversation's sessions asked for before `at`; the number ended. */
  endSessions(conversationId: string, at: Date, reason: string): Promise<number>;

  settings(): Promise<SettingRow[]>;
  saveSetting(setting: Omit<SettingRow, "version">): Promise<number>;
  flags(): Promise<FlagRow[]>;
  saveFlag(flag: Omit<FlagRow, "version">): Promise<number>;

  audit(entry: AuditEntry): Promise<void>;

  /** The answer this staff member's key got before. */
  keyed(staffId: string, method: string, key: string): Promise<KeyedAnswer | undefined>;
  putKeyed(staffId: string, method: string, key: string, answer: KeyedAnswer): Promise<void>;
  purgeKeyed(before: Date): Promise<number>;

  writeEvent(envelope: Envelope): Promise<void>;
  /** Records an event id; false when it was recorded before (a duplicate). */
  recordEvent(eventId: string): Promise<boolean>;
  pruneEvents(olderThanMs: number): Promise<number>;
}

export interface Store {
  tx<T>(actor: Actor, work: (tx: Tx) => Promise<T>, access?: "read" | "write"): Promise<T>;
}
