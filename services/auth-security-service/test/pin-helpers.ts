import type { BlockKind, Envelope } from "@heydovo/contracts";

import { uuidv7 } from "../src/lib/ids";
import type { PinHasher } from "../src/pin-hash";
import type { NewApproval, PinRow, PinStore, PinTx } from "../src/pin-store";
import type { BlockRow } from "../src/store";
import type { MemoryStore } from "./helpers";
import { NOW } from "./helpers";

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

export interface MemoryPinStore extends PinStore {
  pins: Map<string, PinRow>;
  approvals: StoredApproval[];
  outbox: Envelope[];
  /** The summary hash each pin_approve link is bound to (LinkRow does not carry it). */
  summaryHashes: Map<string, string>;
  transactions: number;
  failNext: boolean;
}

export const SUMMARY_HASH = "ab".repeat(32);

const clone = <T>(value: T): T => structuredClone(value);

export function memoryPinStore(store: MemoryStore, now: () => number = () => NOW): MemoryPinStore {
  const isLive = (block: BlockRow): boolean =>
    block.liftedAt === undefined && (block.until === undefined || block.until.getTime() > now());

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
        row.failedAttempts = 0;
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
          link.purpose === "pin_approve"
            ? (pins.summaryHashes.get(link.id) ?? SUMMARY_HASH)
            : undefined,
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
  };

  const pins: MemoryPinStore = {
    pins: new Map(),
    approvals: [],
    outbox: [],
    summaryHashes: new Map(),
    transactions: 0,
    failNext: false,
    findPin: (userId) => Promise.resolve(clone(pins.pins.get(userId))),
    async transaction(work) {
      pins.transactions += 1;
      if (pins.failNext) {
        pins.failNext = false;
        throw new Error("connection refused");
      }
      const saved = {
        pins: clone(pins.pins),
        approvals: clone(pins.approvals),
        outbox: clone(pins.outbox),
        blocks: clone(store.blocks),
        links: clone(store.links),
      };
      try {
        return await work(tx);
      } catch (error) {
        pins.pins = saved.pins;
        pins.approvals = saved.approvals;
        pins.outbox = saved.outbox;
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
        row.amountCents === bound.amountCents;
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
