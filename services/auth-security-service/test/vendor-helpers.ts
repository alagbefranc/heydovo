import type { Envelope } from "@heydovo/contracts";

import { uuidv7 } from "../src/lib/ids";
import type { BlockRow } from "../src/store";
import type {
  ActionRecordRow,
  CommandSignal,
  VendorActionStore,
  VendorLinkRow,
  VendorTx,
} from "../src/vendor-store";
import type { MemoryStore } from "./helpers";

/**
 * An in-memory `vendor_action_links`, `action_records` and `command_signals`, sharing the blocks,
 * `vendor_staff_index` and `vendor_status_cache` of a `MemoryStore`, with the same rules as the
 * statements in src/db.ts (which pgTAP runs against Postgres, infra/db/tests/11_authsec_vendor_actions.sql).
 * A transaction that throws leaves nothing behind.
 */

export interface StoredVendorLink extends VendorLinkRow {
  tokenHash: string;
  idempotencyKey: string;
}

export interface StoredActionRecord extends ActionRecordRow {
  buttonTokenHash: string;
  idempotencyKey: string;
}

export interface StoredSignal {
  phoneE164: string;
  kind: CommandSignal;
  key: string;
  at: Date;
}

export interface MemoryVendorStore extends VendorActionStore {
  links: StoredVendorLink[];
  records: StoredActionRecord[];
  signals: StoredSignal[];
  outbox: Envelope[];
  locks: string[];
}

const clone = <T>(value: T): T => structuredClone(value);

export function memoryVendorStore(store: MemoryStore, now: () => number): MemoryVendorStore {
  const live = (block: BlockRow): boolean =>
    block.liftedAt === undefined && (block.until === undefined || block.until.getTime() > now());
  const open = (row: { usedAt: Date | undefined; expiresAt: Date }): boolean =>
    row.usedAt === undefined && row.expiresAt.getTime() > now();
  const spend = (row: { usedAt: Date | undefined; voidedAt: Date | undefined }): void => {
    row.usedAt = new Date(now());
    row.voidedAt = new Date(now());
  };
  const plain = <T extends StoredVendorLink | StoredActionRecord>(row: T) => clone(row);

  const tx: VendorTx = {
    lockSubject(key) {
      mem.locks.push(key);
      return Promise.resolve();
    },
    activePhoneBlocks: (phone) =>
      Promise.resolve(
        store.blocks.filter(
          (b) =>
            b.subjectType === "staff_phone" &&
            b.subjectId === phone &&
            (b.kind === "step_up" || b.kind === "staff_phone_frozen") &&
            live(b),
        ),
      ),
    vendorStaff: (vendorId, staffId) =>
      Promise.resolve(
        clone(store.vendorStaff.find((r) => r.vendorId === vendorId && r.staffId === staffId)),
      ),
    vendorStatus: (vendorId) => Promise.resolve(store.vendorStatusCache.get(vendorId)),

    vendorLinkByKey: (issuedBy, key) => {
      const row = mem.links.find((l) => l.issuedBy === issuedBy && l.idempotencyKey === key);
      return Promise.resolve(row === undefined ? undefined : plain(row));
    },
    rekeyVendorLink(id, tokenHash) {
      const row = mem.links.find((l) => l.id === id);
      if (row === undefined || !open(row)) return Promise.resolve(undefined);
      row.tokenHash = tokenHash;
      return Promise.resolve({ expiresAt: row.expiresAt });
    },
    voidVendorLinksFor(phone, action, orderId, locationId) {
      let n = 0;
      for (const l of mem.links) {
        const target = action === "ready" ? l.orderId === orderId : l.locationId === locationId;
        if (l.phoneE164 === phone && l.action === action && target && open(l)) {
          spend(l);
          n += 1;
        }
      }
      return Promise.resolve(n);
    },
    countRecentVendorLinks(phone, action, orderId, locationId, windowMinutes) {
      const since = now() - windowMinutes * 60_000;
      return Promise.resolve(
        mem.links.filter(
          (l) =>
            l.phoneE164 === phone &&
            l.action === action &&
            (action === "ready" ? l.orderId === orderId : l.locationId === locationId) &&
            l.createdAt.getTime() > since,
        ).length,
      );
    },
    insertVendorLink(link) {
      if (
        mem.links.some(
          (l) => l.issuedBy === link.issuedBy && l.idempotencyKey === link.idempotencyKey,
        )
      ) {
        return Promise.resolve(undefined);
      }
      const { validMinutes, ...rest } = link;
      const expiresAt = new Date(now() + validMinutes * 60_000);
      mem.links.push({
        ...rest,
        createdAt: new Date(now()),
        expiresAt,
        usedAt: undefined,
        voidedAt: undefined,
      });
      return Promise.resolve({ expiresAt });
    },
    vendorLinkByHashForUpdate: (hash) => {
      const row = mem.links.find((l) => l.tokenHash === hash);
      return Promise.resolve(row === undefined ? undefined : plain(row));
    },
    useVendorLink(id) {
      const row = mem.links.find((l) => l.id === id);
      if (row === undefined || !open(row)) return Promise.resolve(false);
      row.usedAt = new Date(now());
      return Promise.resolve(true);
    },

    actionRecordByKey: (issuedBy, key) => {
      const row = mem.records.find((r) => r.issuedBy === issuedBy && r.idempotencyKey === key);
      return Promise.resolve(row === undefined ? undefined : plain(row));
    },
    rekeyActionRecord(id, hash) {
      const row = mem.records.find((r) => r.id === id);
      if (row === undefined || !open(row)) return Promise.resolve(undefined);
      row.buttonTokenHash = hash;
      return Promise.resolve({ expiresAt: row.expiresAt });
    },
    insertActionRecord(record) {
      if (
        mem.records.some(
          (r) => r.issuedBy === record.issuedBy && r.idempotencyKey === record.idempotencyKey,
        )
      ) {
        return Promise.resolve(undefined);
      }
      const { validMinutes, ...rest } = record;
      const expiresAt = new Date(now() + validMinutes * 60_000);
      mem.records.push({
        ...rest,
        createdAt: new Date(now()),
        expiresAt,
        usedAt: undefined,
        voidedAt: undefined,
      });
      return Promise.resolve({ expiresAt });
    },
    actionRecordByHashForUpdate: (hash) => {
      const row = mem.records.find((r) => r.buttonTokenHash === hash);
      return Promise.resolve(row === undefined ? undefined : plain(row));
    },
    useActionRecord(id) {
      const row = mem.records.find((r) => r.id === id);
      if (row === undefined || !open(row)) return Promise.resolve(false);
      row.usedAt = new Date(now());
      return Promise.resolve(true);
    },

    insertSignal(phone, kind, key) {
      if (mem.signals.some((s) => s.phoneE164 === phone && s.key === key)) {
        return Promise.resolve(false);
      }
      mem.signals.push({ phoneE164: phone, kind, key, at: new Date(now()) });
      return Promise.resolve(true);
    },
    countSignals(phone, kind, windowMinutes) {
      // The end of each earlier hour: lifted early, or run out.
      const ends = store.blocks
        .filter(
          (b) => b.subjectType === "staff_phone" && b.subjectId === phone && b.kind === "step_up",
        )
        .map((b) => (b.liftedAt ?? b.until ?? b.setAt).getTime());
      // Declines count only after the latest accept (D-090: "in a row").
      const accepts =
        kind === "plain_decline"
          ? mem.signals
              .filter((s) => s.phoneE164 === phone && s.kind === "accept")
              .map((s) => s.at.getTime())
          : [];
      const since = Math.max(now() - windowMinutes * 60_000, ...ends, ...accepts);
      return Promise.resolve(
        mem.signals.filter(
          (s) => s.phoneE164 === phone && s.kind === kind && s.at.getTime() > since,
        ).length,
      );
    },
    insertStepUp(phone, minutes) {
      const id = uuidv7(now());
      const until = new Date(now() + minutes * 60_000);
      store.blocks.push({
        id,
        subjectType: "staff_phone",
        subjectId: phone,
        kind: "step_up",
        setAt: new Date(now()),
        until,
        liftedAt: undefined,
      });
      return Promise.resolve({ id, until });
    },
    voidPhoneActions(phone) {
      let links = 0;
      let records = 0;
      for (const l of mem.links) {
        if (l.phoneE164 === phone && open(l)) {
          spend(l);
          links += 1;
        }
      }
      for (const r of mem.records) {
        if (r.phoneE164 === phone && open(r)) {
          spend(r);
          records += 1;
        }
      }
      return Promise.resolve({ links, records });
    },
    voidRefActions(refType, refId, at) {
      let links = 0;
      let records = 0;
      for (const l of mem.links) {
        if (
          refType === "order" &&
          l.orderId === refId &&
          l.createdAt.getTime() <= at.getTime() &&
          open(l)
        ) {
          spend(l);
          links += 1;
        }
      }
      for (const r of mem.records) {
        if (
          r.refType === refType &&
          r.refId === refId &&
          r.createdAt.getTime() <= at.getTime() &&
          open(r)
        ) {
          spend(r);
          records += 1;
        }
      }
      return Promise.resolve({ links, records });
    },
    voidStaffActions(vendorId, staffId) {
      let links = 0;
      let records = 0;
      for (const l of mem.links) {
        if (l.vendorId === vendorId && l.staffId === staffId && open(l)) {
          spend(l);
          links += 1;
        }
      }
      for (const r of mem.records) {
        if (r.staffId === staffId && open(r)) {
          spend(r);
          records += 1;
        }
      }
      return Promise.resolve({ links, records });
    },
    writeEvent(envelope) {
      mem.outbox.push(envelope);
      return Promise.resolve();
    },
  };

  const mem: MemoryVendorStore = {
    links: [],
    records: [],
    signals: [],
    outbox: [],
    locks: [],
    async transaction(work) {
      const saved = {
        links: clone(mem.links),
        records: clone(mem.records),
        signals: clone(mem.signals),
        outbox: clone(mem.outbox),
        blocks: clone(store.blocks),
      };
      try {
        return await work(tx);
      } catch (error) {
        mem.links = saved.links;
        mem.records = saved.records;
        mem.signals = saved.signals;
        mem.outbox = saved.outbox;
        store.blocks.splice(0, store.blocks.length, ...saved.blocks);
        throw error;
      }
    },
    findVendorLinkByHash(hash) {
      const row = mem.links.find((l) => l.tokenHash === hash);
      return Promise.resolve(row === undefined ? undefined : plain(row));
    },
    deleteOldSignals(olderThanMinutes, limit) {
      // 0011's delete policy: only rows older than the retention window, oldest first.
      const cutoff = now() - olderThanMinutes * 60_000;
      const old = mem.signals
        .filter((s) => s.at.getTime() < cutoff)
        .sort((a, b) => a.at.getTime() - b.at.getTime())
        .slice(0, limit);
      mem.signals = mem.signals.filter((s) => !old.includes(s));
      return Promise.resolve(old.length);
    },
  };
  return mem;
}
