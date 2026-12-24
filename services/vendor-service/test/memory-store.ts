import type { Envelope } from "@heydovo/contracts";

import { refuse } from "../src/refuse";
import type {
  Actor,
  Candidate,
  CandidateQuery,
  CategoryRow,
  ClosureRow,
  DocumentRow,
  HoursRow,
  KeyedRow,
  LocationRow,
  RequiredDocument,
  SetupRow,
  SlotRow,
  StaffRow,
  Store,
  Tx,
  VendorRow,
} from "../src/store";

/**
 * An in-memory Store for the handler tests: plain reads and writes, each transaction applied only
 * when it commits (a copy is worked on and kept on success). RLS and the PostGIS query are tested
 * in pgTAP (infra/db/tests/25_vendors.sql); `candidates` answers what a test puts in `state`.
 */

export interface State {
  vendors: Map<string, VendorRow>;
  categories: CategoryRow[];
  required: RequiredDocument[];
  locations: Map<string, LocationRow>;
  hours: HoursRow[];
  // Step 2 answers by location (D-191).
  setups: Map<string, Omit<SetupRow, "pickupEnabled" | "deliveryEnabled">>;
  closures: ClosureRow[];
  documents: Map<string, DocumentRow & { sha256?: string }>;
  staff: Map<string, StaffRow>;
  phones: Map<string, string>;
  slots: Map<string, SlotRow>;
  ratings: Map<string, { vendorId: string; rating: number }>;
  keyed: Map<string, KeyedRow & { vendorId?: string | undefined }>;
  events: Envelope[];
  processed: Set<string>;
  candidates: Candidate[];
  candidateQueries: CandidateQuery[];
  actors: Actor[];
  /** Who each vendor was inserted as. */
  insertedAs: Map<string, Actor>;
}

const clone = <T>(value: T): T => structuredClone(value);
const byCreated = (a: DocumentRow, b: DocumentRow) =>
  a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);

export function createMemoryStore() {
  let state: State = {
    vendors: new Map(),
    categories: [],
    required: [
      { vendorKind: "service", docKind: "insurance_liability" },
      { vendorKind: "service", category: "plumbing", docKind: "licence_plumbing" },
      { vendorKind: "service", category: "electrical", docKind: "licence_electrical" },
      { vendorKind: "service", category: "gas", docKind: "licence_gas" },
    ],
    locations: new Map(),
    hours: [],
    setups: new Map(),
    closures: [],
    documents: new Map(),
    staff: new Map(),
    phones: new Map(),
    slots: new Map(),
    ratings: new Map(),
    keyed: new Map(),
    events: [],
    processed: new Set(),
    candidates: [],
    candidateQueries: [],
    actors: [],
    insertedAs: new Map(),
  };

  function txOver(s: State, actor: Actor): Tx {
    let acting = actor;
    const docsOf = (vendorId: string) =>
      [...s.documents.values()].filter((d) => d.vendorId === vendorId).sort(byCreated);
    return {
      vendor: (id) => Promise.resolve(clone(s.vendors.get(id))),
      insertVendor: (row) => {
        s.vendors.set(row.id, clone(row));
        s.insertedAs.set(row.id, clone(acting));
        return Promise.resolve();
      },
      saveVendor: (row) => {
        const v = s.vendors.get(row.id);
        if (v !== undefined) {
          Object.assign(v, {
            displayName: row.displayName,
            publicPhoneE164: row.publicPhoneE164,
            status: row.status,
            statusReason: row.statusReason,
            closedAt: row.closedAt,
          });
        }
        return Promise.resolve();
      },
      categories: (vendorId) =>
        Promise.resolve(clone(s.categories.filter((c) => c.vendorId === vendorId))),
      insertCategory: (row) => {
        s.categories.push(clone(row));
        return Promise.resolve();
      },
      setCategoriesPaused: (vendorId, categories, at) => {
        const changed: string[] = [];
        for (const c of s.categories) {
          if (c.vendorId !== vendorId || !categories.includes(c.category)) continue;
          if ((c.pausedAt === undefined) === (at === undefined)) continue;
          c.pausedAt = at;
          changed.push(c.category);
        }
        return Promise.resolve(changed);
      },
      requiredDocuments: (kind) =>
        Promise.resolve(clone(s.required.filter((r) => r.vendorKind === kind))),
      // Oldest first, then by id, as LOCATIONS_SQL.
      locations: (vendorId) =>
        Promise.resolve(
          clone(
            [...s.locations.values()]
              .filter((l) => l.vendorId === vendorId)
              .sort((a, b) => +a.createdAt - +b.createdAt || (a.id < b.id ? -1 : 1)),
          ),
        ),
      location: (id) => Promise.resolve(clone(s.locations.get(id))),
      insertLocation: (row) => {
        s.locations.set(row.id, clone(row));
        return Promise.resolve();
      },
      saveLocation: (row) => {
        s.locations.set(row.id, clone(row));
        return Promise.resolve();
      },
      setup: (vendorId) => {
        const l = [...s.locations.values()]
          .filter((x) => x.vendorId === vendorId)
          .sort(
            (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
          )[0];
        if (l === undefined) return Promise.resolve(undefined);
        const extra = s.setups.get(l.id);
        return Promise.resolve<SetupRow>({
          locationId: l.id,
          vendorId,
          pickupEnabled: l.pickupEnabled,
          deliveryEnabled: l.deliveryEnabled,
          servicePlaces: clone(extra?.servicePlaces ?? []),
          prepMinutes: extra?.prepMinutes,
          travelRadiusM: extra?.travelRadiusM,
        });
      },
      saveSetup: (row) => {
        const l = s.locations.get(row.locationId);
        if (l?.vendorId !== row.vendorId) return Promise.resolve();
        l.pickupEnabled = row.pickupEnabled;
        l.deliveryEnabled = row.deliveryEnabled;
        const { pickupEnabled: _p, deliveryEnabled: _d, ...extra } = clone(row);
        s.setups.set(row.locationId, extra);
        return Promise.resolve();
      },
      hours: (ids) => Promise.resolve(clone(s.hours.filter((h) => ids.includes(h.locationId)))),
      replaceHours: (locationId, rows) => {
        // The primary key (location_id, weekday, opens).
        if (new Set(rows.map((h) => `${String(h.weekday)} ${h.opens}`)).size < rows.length) {
          return Promise.reject(Object.assign(new Error("duplicate key"), { code: "23505" }));
        }
        s.hours = [...s.hours.filter((h) => h.locationId !== locationId), ...clone(rows)];
        return Promise.resolve();
      },
      closures: (ids) =>
        Promise.resolve(clone(s.closures.filter((c) => ids.includes(c.locationId)))),
      replaceClosures: (locationId, rows) => {
        s.closures = [...s.closures.filter((c) => c.locationId !== locationId), ...clone(rows)];
        return Promise.resolve();
      },
      // As DOCUMENTS_SQL: the newest 50.
      documents: (vendorId) => Promise.resolve(clone(docsOf(vendorId).reverse().slice(0, 50))),
      validDocuments: (vendorId, day) =>
        Promise.resolve(
          clone(
            docsOf(vendorId).filter(
              (d) => d.status === "approved" && (d.expiresAt === undefined || d.expiresAt >= day),
            ),
          ),
        ),
      documentKeys: (vendorId) => Promise.resolve(docsOf(vendorId).map((d) => d.r2Key)),
      document: (id) => Promise.resolve(clone(s.documents.get(id))),
      insertDocument: (row) => {
        s.documents.set(row.id, clone(row));
        return Promise.resolve();
      },
      insertUpload: (row) => {
        s.documents.set(row.id, clone(row));
        return Promise.resolve();
      },
      // As DOCUMENT_FILE_SQL: a row with a stored file. No RLS here: the code's own checks are tested.
      documentFile: (id) => {
        const d = s.documents.get(id);
        if (d?.sha256 === undefined) return Promise.resolve(undefined);
        const { vendorId, kind, r2Key, contentType, sizeBytes, sha256 } = d;
        return Promise.resolve(
          clone({ id, vendorId, kind, r2Key, contentType, sizeBytes, sha256 }),
        );
      },
      saveDocument: (row) => {
        s.documents.set(row.id, clone(row));
        return Promise.resolve();
      },
      expiringDocuments: (until) =>
        Promise.resolve(
          clone(
            [...s.documents.values()].filter(
              (d) => d.status === "approved" && d.expiresAt !== undefined && d.expiresAt <= until,
            ),
          ),
        ),
      staff: (vendorId) =>
        Promise.resolve(clone([...s.staff.values()].filter((m) => m.vendorId === vendorId))),
      staffMember: (id) => Promise.resolve(clone(s.staff.get(id))),
      staffByAuthUser: (authUserId) =>
        Promise.resolve(clone([...s.staff.values()].filter((m) => m.authUserId === authUserId))),
      staffByPhone: (phone) =>
        Promise.resolve(clone([...s.staff.values()].filter((m) => m.phoneE164 === phone))),
      insertStaff: (row) => {
        s.staff.set(row.id, clone(row));
        return Promise.resolve();
      },
      saveStaff: (row) => {
        s.staff.set(row.id, clone(row));
        return Promise.resolve();
      },
      publicPhoneTaken: (phone, authUserId) =>
        Promise.resolve(
          [...s.vendors.values()].some(
            (v) =>
              v.publicPhoneE164 === phone &&
              ![...s.staff.values()].some(
                (m) => m.vendorId === v.id && m.role === "owner" && m.authUserId === authUserId,
              ),
          ),
        ),
      phoneHolder: (phone) => Promise.resolve(s.phones.get(phone)),
      claimPhone: (phone, authUserId) => {
        if (
          [...s.vendors.values()].some(
            (v) =>
              v.publicPhoneE164 === phone &&
              ![...s.staff.values()].some(
                (m) => m.vendorId === v.id && m.role === "owner" && m.authUserId === authUserId,
              ),
          )
        ) {
          return Promise.resolve(false);
        }
        if (!s.phones.has(phone)) s.phones.set(phone, authUserId);
        return Promise.resolve(s.phones.get(phone) === authUserId);
      },
      releasePhone: (phone, authUserId) => {
        const used = [...s.staff.values()].some(
          (m) => m.phoneE164 === phone && m.authUserId === authUserId,
        );
        if (!used && s.phones.get(phone) === authUserId) s.phones.delete(phone);
        return Promise.resolve();
      },
      freeSlots: (vendorId, from, to, now) =>
        Promise.resolve(
          clone(
            [...s.slots.values()].filter(
              (x) =>
                x.vendorId === vendorId &&
                x.startsAt >= from &&
                x.startsAt < to &&
                (x.status === "free" ||
                  (x.status === "held" && (x.holdExpiresAt?.getTime() ?? 0) <= now.getTime())),
            ),
          ),
        ),
      holdSlot: (vendorId, startsAt, endsAt, bookingId, until, now) => {
        const slot = [...s.slots.values()].find(
          (x) =>
            x.vendorId === vendorId &&
            x.startsAt.getTime() === startsAt.getTime() &&
            x.endsAt.getTime() === endsAt.getTime(),
        );
        if (slot === undefined) return Promise.resolve(undefined);
        const open =
          slot.status === "free" ||
          (slot.status === "held" &&
            ((slot.holdExpiresAt?.getTime() ?? 0) <= now.getTime() ||
              slot.bookingId === bookingId));
        if (!open) return Promise.resolve("taken" as const);
        Object.assign(slot, { status: "held", bookingId, holdExpiresAt: until });
        return Promise.resolve(clone(slot));
      },
      slot: (id) => Promise.resolve(clone(s.slots.get(id))),
      releaseSlot: (id) => {
        const slot = s.slots.get(id);
        if (slot?.status === "held") {
          Object.assign(slot, { status: "free", bookingId: undefined, holdExpiresAt: undefined });
        }
        return Promise.resolve();
      },
      releaseBookingSlot: (id, bookingId) => {
        const slot = s.slots.get(id);
        if (slot?.bookingId !== bookingId || slot.status === "free") return Promise.resolve(false);
        Object.assign(slot, { status: "free", bookingId: undefined, holdExpiresAt: undefined });
        return Promise.resolve(true);
      },
      bookSlot: (vendorId, startsAt, endsAt, bookingId) => {
        const slot = [...s.slots.values()].find(
          (x) =>
            x.vendorId === vendorId &&
            x.startsAt.getTime() === startsAt.getTime() &&
            x.endsAt.getTime() === endsAt.getTime() &&
            x.bookingId === bookingId &&
            x.status !== "free",
        );
        if (slot === undefined) return Promise.resolve(false);
        Object.assign(slot, { status: "booked", holdExpiresAt: undefined });
        return Promise.resolve(true);
      },
      freeBookingSlots: (bookingId) => {
        for (const slot of s.slots.values()) {
          if (slot.bookingId === bookingId && slot.status !== "free") {
            Object.assign(slot, { status: "free", bookingId: undefined, holdExpiresAt: undefined });
          }
        }
        return Promise.resolve();
      },
      candidates: (query) => {
        s.candidateQueries.push(clone(query));
        return Promise.resolve(clone(s.candidates));
      },
      addRating: (reviewId, vendorId, rating) => {
        if (s.ratings.has(reviewId)) return Promise.resolve(false);
        s.ratings.set(reviewId, { vendorId, rating });
        return Promise.resolve(true);
      },
      removeRating: (reviewId) => {
        const found = s.ratings.get(reviewId);
        s.ratings.delete(reviewId);
        return Promise.resolve(found?.vendorId);
      },
      refreshRating: (vendorId) => {
        const v = s.vendors.get(vendorId);
        const ratings = [...s.ratings.values()].filter((r) => r.vendorId === vendorId);
        if (v !== undefined) {
          v.ratingCount = ratings.length;
          v.ratingAvg =
            ratings.length === 0
              ? undefined
              : Math.round((ratings.reduce((a, r) => a + r.rating, 0) / ratings.length) * 100) /
                100;
        }
        return Promise.resolve();
      },
      retentionDue: (before, limit) =>
        Promise.resolve(
          [...s.vendors.values()]
            .filter(
              (v) =>
                v.status === "closed" &&
                v.closedAt !== undefined &&
                v.closedAt < before &&
                !v.legalHold &&
                ([...s.documents.values()].some((d) => d.vendorId === v.id) ||
                  [...s.staff.values()].some(
                    (m) =>
                      m.vendorId === v.id &&
                      (m.phoneE164 !== undefined || m.pendingPhoneE164 !== undefined),
                  )),
            )
            .slice(0, limit)
            .map((v) => v.id),
        ),
      deleteDocuments: (vendorId) => {
        const keys: string[] = [];
        for (const [id, d] of s.documents) {
          if (d.vendorId !== vendorId) continue;
          keys.push(d.r2Key);
          s.documents.delete(id);
        }
        return Promise.resolve(keys);
      },
      eraseStaffPhones: (vendorId) => {
        for (const m of s.staff.values()) {
          if (m.vendorId !== vendorId) continue;
          const phone = m.phoneE164;
          Object.assign(m, {
            phoneE164: undefined,
            phoneVerifiedAt: undefined,
            pendingPhoneE164: undefined,
            pendingChallengeId: undefined,
            pendingExpiresAt: undefined,
          });
          if (phone === undefined) continue;
          const used = [...s.staff.values()].some(
            (o) => o.phoneE164 === phone && o.authUserId === m.authUserId,
          );
          if (!used && s.phones.get(phone) === m.authUserId) s.phones.delete(phone);
        }
        return Promise.resolve();
      },
      lockKey: () => Promise.resolve(),
      actAs: (person) => {
        acting = person;
        return Promise.resolve();
      },
      keyed: (method, key) => Promise.resolve(clone(s.keyed.get(`${method}\n${key}`))),
      putKeyed: (method, key, vendorId, row) => {
        const id = `${method}\n${key}`;
        if (s.keyed.has(id)) return Promise.reject(refuse("IDEMPOTENCY_KEY_REUSED"));
        s.keyed.set(id, { ...clone(row), vendorId });
        return Promise.resolve();
      },
      writeEvent: (envelope) => {
        s.events.push(clone(envelope));
        return Promise.resolve();
      },
      recordEvent: (eventId) => {
        if (s.processed.has(eventId)) return Promise.resolve(false);
        s.processed.add(eventId);
        return Promise.resolve(true);
      },
    };
  }

  const store: Store = {
    async tx(actor, work) {
      const copy = clone(state);
      copy.actors.push(clone(actor));
      const result = await work(txOver(copy, actor));
      state = copy;
      return result;
    },
  };

  return {
    store,
    get state() {
      return state;
    },
  };
}
