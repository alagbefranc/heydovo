import { cancelPendingEmails, voidEmailCodes } from "./email-helpers";
import type { MemoryEmailStore } from "./email-helpers";
import type { BlockKind, Envelope } from "@heydovo/contracts";

import { uuidv7 } from "../src/lib/ids";
import type { PinHasher } from "../src/pin-hash";
import type {
  LinkConsumption,
  NewApproval,
  NewStaffApproval,
  NewVaultPass,
  OtpRow,
  PinRow,
  PinStore,
  PinTx,
  SecurityEvent,
  StaffApprovalRow,
} from "../src/pin-store";
import type { BlockRow } from "../src/store";
import type { MemoryStore } from "./helpers";
import { NOW } from "./helpers";
import { cancelPending, factorCounts, voidTickets } from "./passkey-helpers";
import type { MemoryPasskeyStore } from "./passkey-helpers";

/**
 * An in-memory `pins`, `pin_approvals` and `outbox`, sharing the links and blocks of a
 * `MemoryStore`, with the same rules as the statements in src/db.ts (which pgTAP runs against
 * Postgres, infra/db/tests/08_authsec_pins.sql). A transaction that throws leaves nothing behind.
 */

export interface StoredApproval extends Omit<NewApproval, "validMinutes"> {
  createdAt: Date;
  expiresAt: Date;
  redeemedAt: Date | undefined;
  redeemKey: string | undefined;
  voidedAt: Date | undefined;
}

/** `vault_passes` (D-156; infra/db/migrations/0036): the row as it is stored. */
export interface StoredVaultPass extends Omit<NewVaultPass, "validMinutes"> {
  createdAt: Date;
  expiresAt: Date;
  redeemedAt: Date | undefined;
  redeemKey: string | undefined;
  voidedAt: Date | undefined;
}

/** What `secure_links` holds beyond `LinkRow` (slice 3). */
export interface LinkMeta {
  issuedBy: string | undefined;
  idempotencyKey: string | undefined;
  createdAt: Date;
  voidedAt: Date | undefined;
}

export interface StoredOtp extends OtpRow {
  idempotencyKey: string;
  holderPinFailures?: number;
}

/** `staff_approvals` (slice 4): the row as 0010 stores it. */
export interface StoredStaffApproval extends Omit<NewStaffApproval, "validHours"> {
  createdAt: Date;
  expiresAt: Date;
  redeemedAt: Date | undefined;
  redeemKey: string | undefined;
  redeemedWith: number | undefined;
  voidedAt: Date | undefined;
}

export interface MemoryPinStore extends PinStore {
  pins: Map<string, PinRow>;
  linkMeta: Map<string, LinkMeta>;
  /** blocks.cause, lifted_by, lift_key and reason, by block id. */
  blockMeta: Map<string, { cause?: string; liftedBy?: string; liftKey?: string; reason?: string }>;
  securityEvents: SecurityEvent[];
  otps: StoredOtp[];
  /** Every advisory lock key taken. */
  locks: string[];
  approvals: StoredApproval[];
  staffApprovals: StoredStaffApproval[];
  vaultPasses: StoredVaultPass[];
  /** `secure_links.wrong_pins`: the wrong tries typed on each `vault` link (D-156 item 10). */
  vaultWrongPins: Map<string, number>;
  outbox: Envelope[];
  /** The summary hash each pin_approve link is bound to (LinkRow does not carry it). */
  summaryHashes: Map<string, string>;
  transactions: number;
  failNext: boolean;
  /** `authsec.link_consumptions` (0042; D-172). */
  consumptions: LinkConsumption[];
  /**
   * The next `findConsumption` sees no row, as a same-key call racing the first does while the
   * first's insert is uncommitted; its own insert then meets the row (23505).
   */
  missConsumptionOnce: boolean;
  /** Thrown by the next `insertConsumption` instead of inserting (another constraint's 23505). */
  consumptionInsertError: Error | undefined;
}

export const SUMMARY_HASH = "ab".repeat(32);

const clone = <T>(value: T): T => structuredClone(value);

export function memoryPinStore(
  store: MemoryStore,
  now: () => number = () => NOW,
  passkeys?: MemoryPasskeyStore,
  emails?: MemoryEmailStore,
): MemoryPinStore {
  const isLive = (block: BlockRow): boolean =>
    block.liftedAt === undefined && (block.until === undefined || block.until.getTime() > now());

  const staffRow = (a: StoredStaffApproval): StaffApprovalRow => ({
    id: a.id,
    approvalHash: a.approvalHash,
    staffId: a.staffId,
    action: a.action,
    refType: a.refType,
    refId: a.refId,
    amountCents: a.amountCents,
    expiresAt: a.expiresAt,
    redeemedAt: a.redeemedAt,
    redeemKey: a.redeemKey,
    redeemedWith: a.redeemedWith,
    voidedAt: a.voidedAt,
    approverRole: store.staff.find((row) => row.authUserId === a.staffId)?.role,
  });

  const tx: PinTx = {
    pinForUpdate: (userId) => Promise.resolve(clone(pins.pins.get(userId))),
    activeBlocks: (userId, kinds) =>
      Promise.resolve(
        store.blocks
          .filter(
            (b) =>
              b.subjectType === "user" &&
              b.subjectId === userId &&
              kinds.includes(b.kind) &&
              isLive(b),
          )
          .sort((a, b) => b.setAt.getTime() - a.setAt.getTime()),
      ),
    spentSince: (userId, since) =>
      Promise.resolve(
        pins.approvals
          .filter(
            (a) =>
              a.userId === userId &&
              a.createdAt.getTime() >= since.getTime() &&
              a.voidedAt === undefined &&
              (a.redeemedAt !== undefined || a.expiresAt.getTime() > now()),
          )
          .reduce((sum, a) => sum + a.amountCents, 0),
      ),
    insertPin(userId, phc, pepperVersion) {
      if (pins.pins.has(userId)) return Promise.resolve(false);
      pins.pins.set(userId, {
        userId,
        pinHash: phc,
        pepperVersion,
        setAt: new Date(now()),
        failedAttempts: 0,
        lockedAt: undefined,
        resetRequiredAt: undefined,
        resetAt: undefined,
        lastVerifiedAt: undefined,
        lastSpendAt: undefined,
      });
      return Promise.resolve(true);
    },
    recordFailure(userId, lockAt) {
      const row = pins.pins.get(userId);
      if (row === undefined || row.lockedAt !== undefined) {
        return Promise.reject(new Error("no row to count"));
      }
      row.failedAttempts += 1;
      if (row.failedAttempts >= lockAt) row.lockedAt = new Date(now());
      return Promise.resolve({
        failedAttempts: row.failedAttempts,
        locked: row.lockedAt !== undefined,
      });
    },
    recordSuccess(userId, spend) {
      const row = pins.pins.get(userId);
      if (row !== undefined) {
        // As PIN_VERIFIED_SQL: the tries kept on the user's live vault links stay (D-156 item 10).
        const kept = store.links
          .filter(
            (l) => l.userId === userId && l.purpose === "vault" && l.expiresAt.getTime() > now(),
          )
          .reduce((n, l) => n + (pins.vaultWrongPins.get(l.id) ?? 0), 0);
        row.failedAttempts = Math.min(kept, 4);
        row.lastVerifiedAt = new Date(now());
        if (spend) row.lastSpendAt = new Date(now());
      }
      return Promise.resolve();
    },
    rehash(userId, phc, pepperVersion, fromVersion) {
      const row = pins.pins.get(userId);
      if (row?.pepperVersion === fromVersion) {
        row.pinHash = phc;
        row.pepperVersion = pepperVersion;
      }
      return Promise.resolve();
    },
    replacePin(userId, phc, pepperVersion) {
      const row = pins.pins.get(userId);
      if (row !== undefined) {
        Object.assign(row, {
          pinHash: phc,
          pepperVersion,
          resetAt: new Date(now()),
          failedAttempts: 0,
          lockedAt: undefined,
          resetRequiredAt: undefined,
        });
      }
      return Promise.resolve();
    },
    useLink(linkId) {
      const link = store.links.find((row) => row.id === linkId);
      if (link === undefined || link.usedAt !== undefined || link.expiresAt.getTime() <= now()) {
        return Promise.resolve(undefined);
      }
      link.usedAt = new Date(now());
      return Promise.resolve({
        id: link.id,
        userId: link.userId,
        refType: link.refType,
        refId: link.refId,
        amountCents: link.amountCents,
        summaryHash:
          pins.summaryHashes.get(link.id) ??
          link.summaryHash ??
          (link.purpose === "pin_approve" ? SUMMARY_HASH : undefined),
      });
    },
    insertApproval(approval) {
      const { validMinutes, ...rest } = approval;
      const expiresAt = new Date(now() + validMinutes * 60_000);
      pins.approvals.push({
        ...rest,
        createdAt: new Date(now()),
        expiresAt,
        redeemedAt: undefined,
        redeemKey: undefined,
        voidedAt: undefined,
      });
      return Promise.resolve({ expiresAt });
    },
    voidApprovals(userId) {
      let count = 0;
      for (const a of pins.approvals) {
        if (a.userId === userId && a.redeemedAt === undefined && a.voidedAt === undefined) {
          a.voidedAt = new Date(now());
          count += 1;
        }
      }
      return Promise.resolve(count);
    },
    countVaultWrongPin(linkId) {
      const link = store.links.find((l) => l.id === linkId);
      if (link?.purpose !== "vault") return Promise.reject(new Error("not a vault link"));
      pins.vaultWrongPins.set(linkId, Math.min((pins.vaultWrongPins.get(linkId) ?? 0) + 1, 5));
      return Promise.resolve();
    },
    insertVaultPass(pass) {
      const { validMinutes, ...rest } = pass;
      const expiresAt = new Date(now() + validMinutes * 60_000);
      pins.vaultPasses.push({
        ...rest,
        createdAt: new Date(now()),
        expiresAt,
        redeemedAt: undefined,
        redeemKey: undefined,
        voidedAt: undefined,
      });
      return Promise.resolve({ expiresAt });
    },
    voidVaultPasses(userId) {
      let count = 0;
      for (const p of pins.vaultPasses) {
        if (p.userId === userId && p.voidedAt === undefined && p.expiresAt.getTime() > now()) {
          p.voidedAt = new Date(now());
          count += 1;
        }
      }
      return Promise.resolve(count);
    },
    clearVaultWrongPins(userId) {
      let count = 0;
      for (const link of store.links) {
        if (
          link.userId === userId &&
          link.purpose === "vault" &&
          (pins.vaultWrongPins.get(link.id) ?? 0) > 0
        ) {
          pins.vaultWrongPins.set(link.id, 0);
          count += 1;
        }
      }
      return Promise.resolve(count);
    },
    insertBlock(userId, kind, until) {
      store.blocks.push({
        id: uuidv7(now()),
        subjectType: "user",
        subjectId: userId,
        kind,
        setAt: new Date(now()),
        until,
        liftedAt: undefined,
      });
      return Promise.resolve();
    },
    liftBlocks(userId, kinds) {
      const lifted: BlockKind[] = [];
      for (const block of store.blocks) {
        if (
          block.subjectType === "user" &&
          block.subjectId === userId &&
          kinds.includes(block.kind) &&
          isLive(block)
        ) {
          block.liftedAt = new Date(now());
          lifted.push(block.kind);
        }
      }
      return Promise.resolve(lifted);
    },
    writeEvent(envelope) {
      pins.outbox.push(envelope);
      return Promise.resolve();
    },
    lockSubject(key) {
      pins.locks.push(key);
      return Promise.resolve();
    },
    findIssuedLink(issuedBy, idempotencyKey) {
      const link = store.links.find((row) => {
        const meta = pins.linkMeta.get(row.id);
        return meta?.issuedBy === issuedBy && meta.idempotencyKey === idempotencyKey;
      });
      if (link === undefined) return Promise.resolve(undefined);
      return Promise.resolve({
        id: link.id,
        userId: link.userId,
        purpose: link.purpose,
        refType: link.refType,
        refId: link.refId,
        amountCents: link.amountCents,
        summaryHash: pins.summaryHashes.get(link.id),
      });
    },
    rekeyLink(linkId, tokenHash) {
      const link = store.links.find((row) => row.id === linkId);
      if (
        link === undefined ||
        link.usedAt !== undefined ||
        link.otpVerifiedAt !== undefined ||
        link.expiresAt.getTime() <= now()
      ) {
        return Promise.resolve(undefined);
      }
      store.linkHashes.set(linkId, tokenHash);
      return Promise.resolve({ expiresAt: link.expiresAt });
    },
    countLinks(userId, purposes, issuedBy, sinceMinutes) {
      const since = now() - sinceMinutes * 60_000;
      return Promise.resolve(
        store.links.filter((row) => {
          const meta = pins.linkMeta.get(row.id);
          return (
            row.userId === userId &&
            purposes.includes(row.purpose as never) &&
            meta?.issuedBy === issuedBy &&
            meta.createdAt.getTime() > since
          );
        }).length,
      );
    },
    liveLinkExists(userId, purpose) {
      return Promise.resolve(
        store.links.some(
          (row) =>
            row.userId === userId &&
            row.purpose === purpose &&
            row.usedAt === undefined &&
            row.expiresAt.getTime() > now(),
        ),
      );
    },
    insertLink(link) {
      // As 0009's unique index on (issued_by, idempotency_key): a second row is refused.
      const taken = [...pins.linkMeta.values()].some(
        (meta) => meta.issuedBy === link.issuedBy && meta.idempotencyKey === link.idempotencyKey,
      );
      // LINK_INSERT_SQL's `on conflict ... do nothing`: no row, nothing written.
      if (taken) return Promise.resolve(undefined);
      const expiresAt = new Date(now() + link.validMinutes * 60_000);
      store.links.push({
        id: link.id,
        userId: link.userId,
        purpose: link.purpose,
        refType: link.refType,
        refId: link.refId,
        amountCents: link.amountCents,
        summaryHash: link.summaryHash,
        expiresAt,
        usedAt: undefined,
        otpRequired: false,
        otpVerifiedAt: undefined,
      });
      store.linkHashes.set(link.id, link.tokenHash);
      if (link.summaryHash !== undefined) pins.summaryHashes.set(link.id, link.summaryHash);
      pins.linkMeta.set(link.id, {
        issuedBy: link.issuedBy,
        idempotencyKey: link.idempotencyKey,
        createdAt: new Date(now()),
        voidedAt: undefined,
      });
      return Promise.resolve({ expiresAt });
    },
    voidLinks(userId, purposes, issuedBy) {
      let count = 0;
      for (const row of store.links) {
        const meta = pins.linkMeta.get(row.id);
        if (
          row.userId === userId &&
          purposes.includes(row.purpose as never) &&
          row.usedAt === undefined &&
          row.expiresAt.getTime() > now() &&
          (issuedBy === undefined || meta?.issuedBy === issuedBy)
        ) {
          row.usedAt = new Date(now());
          pins.linkMeta.set(row.id, {
            issuedBy: meta?.issuedBy,
            idempotencyKey: meta?.idempotencyKey,
            createdAt: meta?.createdAt ?? new Date(now()),
            voidedAt: new Date(now()),
          });
          count += 1;
        }
      }
      return Promise.resolve(count);
    },
    findConsumption(userId, idempotencyKey) {
      // As CONSUMPTION_SQL.
      if (pins.missConsumptionOnce) {
        pins.missConsumptionOnce = false;
        return Promise.resolve(undefined);
      }
      const row = pins.consumptions.find(
        (c) => c.userId === userId && c.idempotencyKey === idempotencyKey,
      );
      return Promise.resolve(row && { refId: row.refId, consumed: row.consumed });
    },
    insertConsumption(row) {
      // As CONSUMPTION_INSERT_SQL: a plain insert; a taken key is 23505 on the primary key.
      const error = pins.consumptionInsertError;
      if (error !== undefined) {
        pins.consumptionInsertError = undefined;
        return Promise.reject(error);
      }
      if (
        pins.consumptions.some(
          (c) => c.userId === row.userId && c.idempotencyKey === row.idempotencyKey,
        )
      ) {
        return Promise.reject(
          Object.assign(new Error("duplicate key"), {
            code: "23505",
            constraint: "link_consumptions_key",
          }),
        );
      }
      pins.consumptions.push({ ...row });
      return Promise.resolve();
    },
    endRefLinks(userId, purpose, refType, refId, voided) {
      // As LINKS_REF_END_SQL: live, unused links of that user, purpose and ref.
      let count = 0;
      for (const row of store.links) {
        if (
          row.userId === userId &&
          row.purpose === purpose &&
          row.refType === refType &&
          row.refId === refId &&
          row.usedAt === undefined &&
          row.expiresAt.getTime() > now()
        ) {
          row.usedAt = new Date(now());
          const meta = pins.linkMeta.get(row.id);
          pins.linkMeta.set(row.id, {
            issuedBy: meta?.issuedBy,
            idempotencyKey: meta?.idempotencyKey,
            createdAt: meta?.createdAt ?? new Date(now()),
            voidedAt: voided ? new Date(now()) : undefined,
          });
          count += 1;
        }
      }
      return Promise.resolve(count);
    },
    insertFreeze(userId, cause) {
      const id = uuidv7(now());
      store.blocks.push({
        id,
        subjectType: "user",
        subjectId: userId,
        kind: "frozen",
        setAt: new Date(now()),
        until: undefined,
        liftedAt: undefined,
      });
      pins.blockMeta.set(id, { cause });
      return Promise.resolve(id);
    },
    activeFreezes(userId) {
      return Promise.resolve(
        store.blocks
          .filter(
            (b) =>
              b.subjectType === "user" &&
              b.subjectId === userId &&
              b.kind === "frozen" &&
              isLive(b),
          )
          .sort((a, b) => a.setAt.getTime() - b.setAt.getTime())
          .map((b) => ({ id: b.id, cause: pins.blockMeta.get(b.id)?.cause, setAt: b.setAt })),
      );
    },
    unliftedSimChanges(userId, since, runningAt) {
      return Promise.resolve(
        store.blocks.filter(
          (b) =>
            b.subjectType === "user" &&
            b.subjectId === userId &&
            b.kind === "sim_change" &&
            pins.blockMeta.get(b.id)?.liftedBy === undefined &&
            (since === undefined || b.setAt.getTime() >= since.getTime()) &&
            (b.until === undefined || b.until.getTime() > runningAt.getTime()),
        ).length,
      );
    },
    liftOwnFreezes(userId) {
      const ids: string[] = [];
      for (const b of store.blocks) {
        if (
          b.subjectType === "user" &&
          b.subjectId === userId &&
          b.kind === "frozen" &&
          pins.blockMeta.get(b.id)?.cause === "not_me" &&
          isLive(b)
        ) {
          b.liftedAt = new Date(now());
          ids.push(b.id);
        }
      }
      return Promise.resolve(ids);
    },
    blockForUpdate(blockId) {
      const b = store.blocks.find((row) => row.id === blockId);
      if (b === undefined) return Promise.resolve(undefined);
      const meta = pins.blockMeta.get(blockId);
      return Promise.resolve({
        ...clone(b),
        liftedBy: meta?.liftedBy,
        cause: meta?.cause,
        liftKey: meta?.liftKey,
      });
    },
    liftBlock(blockId, staffId, reason, liftKey) {
      const b = store.blocks.find((row) => row.id === blockId);
      if (b === undefined || !isLive(b)) return Promise.resolve(false);
      b.liftedAt = new Date(now());
      pins.blockMeta.set(blockId, {
        ...pins.blockMeta.get(blockId),
        liftedBy: staffId,
        liftKey,
        reason,
      });
      return Promise.resolve(true);
    },
    insertSecurityEvent(event) {
      pins.securityEvents.push(clone(event));
      return Promise.resolve();
    },
    voidPasskeyTickets: (userId) =>
      Promise.resolve(passkeys === undefined ? 0 : voidTickets(passkeys, userId, now())),
    // factor_state holds both kinds: one statement cancels a waiting passkey and a waiting email.
    cancelPendingFactors: (userId, by) => {
      if (passkeys !== undefined) cancelPending(passkeys, userId, now(), by);
      if (emails === undefined) return Promise.resolve([]);
      cancelPendingEmails(emails, userId, now(), by);
      return emails.droppable(userId);
    },
    removeFactors(userId, factor) {
      let n = 0;
      const at = new Date(now());
      if (factor === "passkey") {
        // Only passkeys whose factor counts (or did, superseded), never one still waiting.
        for (const row of passkeys?.passkeys ?? []) {
          if (row.userId !== userId || row.revokedAt !== undefined) continue;
          if (!factorCounts(row, now())) continue;
          row.revokedAt = at;
          n += 1;
        }
      } else {
        // Every email, with its loose ends: the confirm link voided, a waiting factor cancelled.
        for (const row of emails?.emails ?? []) {
          if (row.userId !== userId || row.removedAt !== undefined) continue;
          row.removedAt = at;
          const link = store.links.find((l) => l.id === row.confirmLinkId);
          if (link !== undefined && link.usedAt === undefined) link.usedAt = at;
          if (row.cancelledAt === undefined && !factorCounts(row, now())) {
            row.cancelledAt = at;
            row.cancelledBy = "replaced";
          }
          n += 1;
        }
      }
      return Promise.resolve(n);
    },
    factorPagesLimited(userId) {
      const since = now() - 7 * 24 * 60 * 60_000;
      const cancelled = [...(passkeys?.passkeys ?? []), ...(emails?.emails ?? [])].some(
        (row) =>
          row.userId === userId &&
          row.waitsFrom !== undefined &&
          row.cancelledBy !== "replaced" &&
          (row.cancelledAt?.getTime() ?? 0) > since,
      );
      const pages = (passkeys?.tickets ?? []).filter(
        (t) => t.userId === userId && t.waits && t.createdAt.getTime() > since,
      ).length;
      return Promise.resolve(cancelled && pages >= 3);
    },
    voidEmailCodes: (userId) =>
      Promise.resolve(emails === undefined ? 0 : voidEmailCodes(emails, userId, now())),
    otpCountSince(phoneE164, sinceMinutes) {
      const since = now() - sinceMinutes * 60_000;
      return Promise.resolve(
        pins.otps.filter((o) => o.phoneE164 === phoneE164 && o.createdAt.getTime() > since).length,
      );
    },
    otpByKey(phoneE164, idempotencyKey) {
      const row = pins.otps.find(
        (o) => o.phoneE164 === phoneE164 && o.idempotencyKey === idempotencyKey,
      );
      return Promise.resolve(row === undefined ? undefined : clone(row));
    },
    otpCancelOpen(phoneE164, purpose, linkId) {
      let count = 0;
      for (const o of pins.otps) {
        if (
          o.phoneE164 === phoneE164 &&
          o.purpose === purpose &&
          o.linkId === linkId &&
          o.consumedAt === undefined &&
          o.expiresAt.getTime() > now()
        ) {
          o.consumedAt = new Date(now());
          count += 1;
        }
      }
      return Promise.resolve(count);
    },
    otpInsert(otp) {
      if (
        pins.otps.some(
          (o) => o.phoneE164 === otp.phoneE164 && o.idempotencyKey === otp.idempotencyKey,
        )
      ) {
        return Promise.reject(new Error("duplicate key"));
      }
      const expiresAt = new Date(now() + otp.validMinutes * 60_000);
      pins.otps.push({
        id: otp.id,
        phoneE164: otp.phoneE164,
        userId: otp.userId,
        linkId: otp.linkId,
        purpose: otp.purpose,
        codeHash: otp.codeHash,
        idempotencyKey: otp.idempotencyKey,
        createdAt: new Date(now()),
        expiresAt,
        attempts: 0,
        consumedAt: undefined,
      });
      return Promise.resolve({ expiresAt });
    },
    otpForUpdate(challengeId) {
      const row = pins.otps.find((o) => o.id === challengeId);
      return Promise.resolve(row === undefined ? undefined : clone(row));
    },
    holderPinFailures: (phoneE164) => Promise.resolve(holderFailures(phoneE164)),
    holderPinFail(challengeId, phoneE164) {
      const row = pins.otps.find((o) => o.id === challengeId);
      if (row === undefined || row.consumedAt !== undefined) {
        return Promise.reject(new Error("no challenge to count"));
      }
      row.holderPinFailures = (row.holderPinFailures ?? 0) + 1;
      return Promise.resolve(holderFailures(phoneE164));
    },
    otpFail(challengeId, maxAttempts) {
      const row = pins.otps.find((o) => o.id === challengeId);
      if (row === undefined || row.consumedAt !== undefined) {
        return Promise.reject(new Error("no challenge to count"));
      }
      row.attempts += 1;
      if (row.attempts >= maxAttempts) row.consumedAt = new Date(now());
      return Promise.resolve({ attempts: row.attempts, spent: row.consumedAt !== undefined });
    },
    otpConsume(challengeId) {
      const row = pins.otps.find((o) => o.id === challengeId);
      if (row === undefined || row.consumedAt !== undefined || row.expiresAt.getTime() <= now()) {
        return Promise.resolve(false);
      }
      row.consumedAt = new Date(now());
      return Promise.resolve(true);
    },
    linkOtpVerified(linkId) {
      const link = store.links.find((row) => row.id === linkId);
      if (link === undefined || link.usedAt !== undefined || link.expiresAt.getTime() <= now()) {
        return Promise.resolve(false);
      }
      link.otpVerifiedAt = new Date(now());
      return Promise.resolve(true);
    },
    // The same rules as src/db.ts's STAFF_APPROVAL_* statements (pgTAP 10 runs them).
    insertStaffApproval(approval) {
      const taken = pins.staffApprovals.some(
        (a) => a.staffId === approval.staffId && a.idempotencyKey === approval.idempotencyKey,
      );
      if (taken) return Promise.resolve(undefined);
      const { validHours, ...rest } = approval;
      const expiresAt = new Date(now() + validHours * 60 * 60_000);
      pins.staffApprovals.push({
        ...rest,
        createdAt: new Date(now()),
        expiresAt,
        redeemedAt: undefined,
        redeemKey: undefined,
        redeemedWith: undefined,
        voidedAt: undefined,
      });
      return Promise.resolve({ expiresAt });
    },
    staffApprovalByKey(staffId, idempotencyKey) {
      const row = pins.staffApprovals.find(
        (a) => a.staffId === staffId && a.idempotencyKey === idempotencyKey,
      );
      return Promise.resolve(row === undefined ? undefined : staffRow(row));
    },
    staffApprovalsForUpdate(approvalHashes) {
      return Promise.resolve(
        pins.staffApprovals
          .filter((a) => approvalHashes.includes(a.approvalHash))
          .sort((x, y) => (x.id < y.id ? -1 : 1))
          .map(staffRow),
      );
    },
    staffApprovalHashesByRedeemKey(redeemKey, lift) {
      return Promise.resolve(
        pins.staffApprovals
          .filter((a) => a.redeemKey === redeemKey && (a.action === "lift_block") === lift)
          .map((a) => a.approvalHash),
      );
    },
    voidLiftApprovals(blockIds) {
      let count = 0;
      for (const a of pins.staffApprovals) {
        if (
          a.action === "lift_block" &&
          blockIds.includes(a.refId) &&
          a.redeemedAt === undefined &&
          a.voidedAt === undefined
        ) {
          a.voidedAt = new Date(now());
          count += 1;
        }
      }
      return Promise.resolve(count);
    },
    redeemStaffApprovals(ids, redeemKey, redeemedWith) {
      let count = 0;
      for (const a of pins.staffApprovals) {
        if (
          ids.includes(a.id) &&
          a.redeemedAt === undefined &&
          a.voidedAt === undefined &&
          a.expiresAt.getTime() > now()
        ) {
          a.redeemedAt = new Date(now());
          a.redeemKey = redeemKey;
          a.redeemedWith = redeemedWith;
          count += 1;
        }
      }
      return Promise.resolve(count);
    },
    staffSoloRefundsSince(staffId, hours) {
      const since = now() - hours * 60 * 60_000;
      return Promise.resolve(
        pins.staffApprovals
          .filter(
            (a) =>
              a.staffId === staffId &&
              a.action === "refund" &&
              a.redeemedWith === 1 &&
              a.redeemedAt !== undefined &&
              a.redeemedAt.getTime() > since,
          )
          .reduce((sum, a) => sum + (a.amountCents ?? 0), 0),
      );
    },
  };

  // D-106: wrong holder PINs on a number's codes over 24 hours, as HOLDER_PIN_FAILURES_SQL.
  const holderFailures = (phoneE164: string): number =>
    pins.otps
      .filter((o) => o.phoneE164 === phoneE164 && o.createdAt.getTime() > now() - 24 * 60 * 60_000)
      .reduce((n, o) => n + (o.holderPinFailures ?? 0), 0);
  const pins: MemoryPinStore = {
    pins: new Map(),
    linkMeta: new Map(),
    blockMeta: new Map(),
    securityEvents: [],
    otps: [],
    locks: [],
    approvals: [],
    staffApprovals: [],
    vaultPasses: [],
    vaultWrongPins: new Map(),
    outbox: [],
    summaryHashes: new Map(),
    transactions: 0,
    failNext: false,
    consumptions: [],
    missConsumptionOnce: false,
    consumptionInsertError: undefined,
    // `user_id = $1::uuid` ignores the case of the hex digits; the map's keys are lower-case.
    findPin: (userId) => Promise.resolve(clone(pins.pins.get(userId.toLowerCase()))),
    async transaction(work) {
      pins.transactions += 1;
      if (pins.failNext) {
        pins.failNext = false;
        throw new Error("connection refused");
      }
      const saved = {
        linkMeta: clone(pins.linkMeta),
        blockMeta: clone(pins.blockMeta),
        securityEvents: clone(pins.securityEvents),
        otps: clone(pins.otps),
        linkHashes: clone(store.linkHashes),
        pins: clone(pins.pins),
        approvals: clone(pins.approvals),
        staffApprovals: clone(pins.staffApprovals),
        vaultPasses: clone(pins.vaultPasses),
        vaultWrongPins: clone(pins.vaultWrongPins),
        outbox: clone(pins.outbox),
        consumptions: clone(pins.consumptions),
        blocks: clone(store.blocks),
        links: clone(store.links),
      };
      try {
        return await work(tx);
      } catch (error) {
        pins.linkMeta = saved.linkMeta;
        pins.blockMeta = saved.blockMeta;
        pins.securityEvents = saved.securityEvents;
        pins.otps = saved.otps;
        store.linkHashes.clear();
        for (const [k, v] of saved.linkHashes) store.linkHashes.set(k, v);
        pins.pins = saved.pins;
        pins.approvals = saved.approvals;
        pins.staffApprovals = saved.staffApprovals;
        pins.vaultPasses = saved.vaultPasses;
        pins.vaultWrongPins = saved.vaultWrongPins;
        pins.outbox = saved.outbox;
        pins.consumptions = saved.consumptions;
        store.blocks.splice(0, store.blocks.length, ...saved.blocks);
        store.links.splice(0, store.links.length, ...saved.links);
        throw error;
      }
    },
    redeemApproval(approvalHash, bound, redeemKey) {
      const row = pins.approvals.find((a) => a.approvalHash === approvalHash);
      if (row === undefined) return Promise.resolve(false);
      const matches =
        row.userId === bound.userId &&
        row.refType === bound.refType &&
        row.refId === bound.refId &&
        row.amountCents === bound.amountCents &&
        row.pointsUsed === bound.pointsUsed &&
        row.savedCardId === bound.savedCardId;
      const pin = pins.pins.get(row.userId);
      const frozen = store.blocks.some(
        (b) =>
          b.subjectType === "user" &&
          b.subjectId === row.userId &&
          b.kind === "frozen" &&
          isLive(b),
      );
      const usable = pin?.lockedAt === undefined && pin?.resetRequiredAt === undefined && !frozen;
      if (!matches || row.voidedAt !== undefined || !usable) return Promise.resolve(false);
      if (row.redeemedAt === undefined && row.expiresAt.getTime() > now()) {
        row.redeemedAt = new Date(now());
        row.redeemKey = redeemKey;
        return Promise.resolve(true);
      }
      return Promise.resolve(row.redeemKey === redeemKey);
    },
    redeemVaultPass(passHash, bound, redeemKey) {
      const row = pins.vaultPasses.find((p) => p.passHash === passHash);
      if (row === undefined) return Promise.resolve(false);
      const matches =
        row.userId === bound.userId && row.action === bound.action && row.cardId === bound.cardId;
      const pin = pins.pins.get(row.userId);
      // Mirrors src/db.ts VAULT_REDEEMABLE: two kinds close the Vault, two more stop a change.
      const refusing: BlockKind[] =
        row.action === "open"
          ? ["sim_change", "inactive_reset"]
          : ["frozen", "sim_change", "inactive_reset", "post_reset_cap"];
      const blocked = store.blocks.some(
        (b) =>
          b.subjectType === "user" &&
          b.subjectId === row.userId &&
          refusing.includes(b.kind) &&
          isLive(b),
      );
      const usable =
        pin !== undefined &&
        pin.lockedAt === undefined &&
        pin.resetRequiredAt === undefined &&
        !blocked;
      const live = row.voidedAt === undefined && row.expiresAt.getTime() > now();
      if (!matches || !live || !usable) return Promise.resolve(false);
      if (row.redeemedAt === undefined) {
        row.redeemedAt = new Date(now());
        row.redeemKey = redeemKey;
        return Promise.resolve(true);
      }
      return Promise.resolve(row.redeemKey === redeemKey);
    },
  };
  return pins;
}

/** A PIN row as `setPin` would leave it, with a fake hash of `pin`. */
export function pinRow(userId: string, pin: string, overrides: Partial<PinRow> = {}): PinRow {
  return {
    userId,
    pinHash: fakePhc(1, pin),
    pepperVersion: 1,
    setAt: new Date(NOW - 24 * 60 * 60_000),
    failedAttempts: 0,
    lockedAt: undefined,
    resetRequiredAt: undefined,
    resetAt: undefined,
    lastVerifiedAt: new Date(NOW - 60 * 60_000),
    lastSpendAt: undefined,
    ...overrides,
  };
}

const fakePhc = (version: number, pin: string): string => `fake:v${version}:${pin}`;

/**
 * A hasher that does no argon2 (fast, for the rules) and counts every call, so a test can prove a
 * refusal spent no hashing. src/pin-hash.ts has its own tests with the real one.
 */
export interface FakeHasher extends PinHasher {
  hashes: number;
  verifies: number;
}

export function fakeHasher(currentVersion = 1): FakeHasher {
  const hasher: FakeHasher = {
    hashes: 0,
    verifies: 0,
    currentVersion,
    hash(pin) {
      hasher.hashes += 1;
      return Promise.resolve({ phc: fakePhc(currentVersion, pin), pepperVersion: currentVersion });
    },
    verify(phc, pepperVersion, pin) {
      hasher.verifies += 1;
      return Promise.resolve(phc === fakePhc(pepperVersion, pin));
    },
  };
  return hasher;
}
