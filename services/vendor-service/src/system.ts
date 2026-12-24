import {
  EVENTS,
  orderBookingEvents,
  reviewsDisputesEvents,
  vendorServiceEvents,
} from "@heydovo/contracts";
import type { Address, Envelope, EventDef } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";
import type { SqlDb } from "@heydovo/sdk";

import { withActor } from "./db";
import type { Connect } from "./db";

import { emit, keyedWrite } from "./deps";
import type { Deps } from "./deps";
import { AppError } from "./lib/errors";
import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";
import type { PhoneRegistry } from "./portal";
import { refuse } from "./refuse";
import {
  addressLooksLikeLink,
  createUpload,
  dayOf,
  emitUpdated,
  looksLikeLink,
  profileOf,
  storeUpload,
  validTimezone,
} from "./shared";
import type { Actor, DocKind, DocumentRow, StaffRow, Tx, VendorRow } from "./store";

/**
 * The one module that sets actor kind `system` (docs/RLS_POLICIES.md; D-054). It holds what no
 * single vendor's person may do with their own scope: the applicant routes (found by the
 * applicant's auth id, D-023), the service callers' reads and slot holds, the cross-vendor phone
 * registry, the daily jobs and the event consumers. The portal module cannot import it
 * (test/wiring.test.ts).
 */
export const SYSTEM: Actor = { kind: "system" };

const DAY_MS = 86_400_000;
const REMINDER_DAYS = [1, 7, 30] as const;
/** Vendor documents are kept until 12 months after the vendor closes (§22, D-059). */
const RETENTION_MS = 365 * DAY_MS;
const OPEN = new Set(["applied", "under_review"]);

const systemEnvelope = { kind: "system" as const };
const eventKey = (deps: Deps) => `evt:${uuidv7(deps.now())}`;

// --- Applicant routes (D-023) ---------------------------------------------------------------------

/** The person's newest owned vendor that is not closed or rejected. */
async function ownedVendor(tx: Tx, authUserId: string): Promise<VendorRow | undefined> {
  const memberships = (await tx.staffByAuthUser(authUserId)).filter((s) => s.role === "owner");
  for (const membership of memberships.reverse()) {
    const vendor = await tx.vendor(membership.vendorId);
    if (vendor !== undefined && vendor.status !== "closed" && vendor.status !== "rejected") {
      return vendor;
    }
  }
  return undefined;
}

/**
 * One open application per account; a person who is already a vendor's staff applies with another
 * account (CONFLICT). Under a lock on the sign-in, in the transaction that writes, so of two sent at
 * the same instant the second waits and then sees the first's vendor (D-244).
 */
async function mayApply(tx: Tx, authUserId: string): Promise<void> {
  await tx.lockKey("applicant", authUserId);
  for (const membership of await tx.staffByAuthUser(authUserId)) {
    const vendor = await tx.vendor(membership.vendorId);
    if (vendor === undefined || vendor.status === "closed" || vendor.status === "rejected") {
      continue;
    }
    throw refuse(
      OPEN.has(vendor.status) && membership.role === "owner" ? "APPLICATION_OPEN" : "CONFLICT",
    );
  }
}

export async function apply(
  deps: Deps,
  input: {
    authUserId: string;
    kind: "product" | "service";
    legalName: string;
    displayName: string;
    businessNumber?: string | undefined;
    gstHstNumber?: string | undefined;
    categories: string[];
    location: { address: Address; timezone: string };
    idempotencyKey: string;
  },
  correlationId: string,
): Promise<unknown> {
  if (!validTimezone(input.location.timezone)) throw refuse("VALIDATION_FAILED");
  // A store name that reads as a link never reaches a model (D-128 item 3, §23).
  if (looksLikeLink(input.displayName) || addressLooksLikeLink(input.location.address)) {
    throw refuse("VALIDATION_FAILED");
  }
  // Without the Supabase config the owner could never sign in: refuse before writing anything.
  const { membership } = deps;
  if (membership === undefined) throw refuse("UNAVAILABLE");
  const vendorId = uuidv7(deps.now());
  const ownerStaffId = uuidv7(deps.now());
  const live = () => deps.store.tx(SYSTEM, (tx) => ownedVendor(tx, input.authUserId));
  const write = (id: string) =>
    membership.write(input.authUserId, { vendorIds: [id], vendorRole: "owner" });
  /**
   * The sign-in's `app_metadata`, pointed at the person's live vendor; with `applied`, only while
   * that is the one: replaying an old (rejected) application's key must not point it back there
   * after a newer one. Looked at once more after the write, which can be slow enough to land after
   * a newer application's own (D-244).
   */
  const link = async (applied?: string) => {
    const vendor = await live();
    if (vendor === undefined || (applied !== undefined && vendor.id !== applied)) return;
    await write(vendor.id);
    const now = await live();
    if (now !== undefined && now.id !== vendor.id) await write(now.id);
  };
  const answer = await keyedWrite(deps, {
    // Found as the system, like the other applicant routes (docs/RLS_POLICIES.md): the new vendor's
    // own actor sees neither the person's other vendors nor another request's answer to this key.
    // Everything is then written as that actor, so the database still holds it to its own store.
    actor: SYSTEM,
    method: "apply",
    input,
    vendorId,
    work: async (tx) => {
      await mayApply(tx, input.authUserId);
      await tx.actAs({ kind: "vendor", vendorId, role: "owner", status: "applied" });
      const at = new Date(deps.now());
      const vendor: VendorRow = {
        id: vendorId,
        kind: input.kind,
        legalName: input.legalName,
        displayName: input.displayName,
        businessNumber: input.businessNumber,
        gstHstNumber: input.gstHstNumber,
        status: "applied",
        ratingCount: 0,
        legalHold: false,
        createdAt: at,
      };
      await tx.insertVendor(vendor);
      for (const category of new Set(input.categories)) {
        await tx.insertCategory({ vendorId, category });
      }
      const { address } = input.location;
      await tx.insertLocation({
        id: uuidv7(deps.now()),
        vendorId,
        line1: address.line1,
        line2: address.line2,
        city: address.city,
        province: address.province,
        postalCode: address.postalCode,
        point: address.point,
        timezone: input.location.timezone,
        pickupEnabled: false,
        deliveryEnabled: false,
        selfDeliveryEnabled: false,
        deliveryRadiusM: 0,
        pickupHoldMinutes: 120,
        paused: false,
        createdAt: at,
      });
      const owner: StaffRow = {
        id: ownerStaffId,
        vendorId,
        authUserId: input.authUserId,
        role: "owner",
        locationIds: [],
        createdAt: at,
      };
      await tx.insertStaff(owner);
      const actor = { kind: "vendor", id: ownerStaffId, via: "portal" } as const;
      await emit(tx, deps.now, vendorServiceEvents["vendor.applied"], {
        data: { vendorId, kind: input.kind, status: "applied" },
        actor,
        correlationId,
        idempotencyKey: eventKey(deps),
      });
      // The owner's membership, so auth-security's staff index carries the store from the first
      // token refresh (D-197): the same event every staff change rides on.
      await emitUpdated(tx, deps, vendor, ["staff"], {
        actor,
        correlationId,
        idempotencyKey: eventKey(deps),
        staff: [owner],
      });
      return { vendorId, ownerStaffId, status: "applied" as const };
    },
  }).catch(async (error: unknown) => {
    // The caller takes "already applied" as done, so what the application they already have may
    // have left undone is finished first (its request stopped before the write below); if that
    // fails, this is UNAVAILABLE and is tried again.
    if (error instanceof AppError && error.code === "APPLICATION_OPEN") await link();
    throw error;
  });
  // Every time, a replay too: a write that failed is finished by the retry.
  await link(answer.vendorId);
  return answer;
}

export async function getApplication(deps: Deps, input: { authUserId: string }): Promise<unknown> {
  return deps.store.tx(SYSTEM, async (tx) => {
    const vendor = await ownedVendor(tx, input.authUserId);
    if (vendor === undefined) throw refuse("NOT_FOUND");
    const [documents, staff] = await Promise.all([tx.documents(vendor.id), tx.staff(vendor.id)]);
    const owner = staff.find((s) => s.role === "owner");
    return {
      vendorId: vendor.id,
      status: vendor.status,
      submittedAt: vendor.createdAt.toISOString(),
      documents: documents.slice(0, 20).map((d) => ({ kind: d.kind, status: d.status })),
      ownerPhoneVerified: owner?.phoneVerifiedAt !== undefined,
      payoutAccountReady: vendor.stripeConnectAccountId !== undefined,
    };
  });
}

export async function getApplicationUploadUrl(
  deps: Deps,
  input: {
    authUserId: string;
    kind: DocKind;
    contentType: string;
    sizeBytes: number;
    expiresAt?: string | undefined;
    idempotencyKey: string;
  },
): Promise<unknown> {
  const { authUserId, ...rest } = input;
  const vendor = await deps.store.tx(SYSTEM, (tx) => ownedVendor(tx, authUserId));
  if (vendor === undefined || !OPEN.has(vendor.status)) throw refuse("NOT_FOUND");
  return createUpload(
    deps,
    { kind: "vendor", vendorId: vendor.id, role: "owner", status: vendor.status },
    rest,
    "getApplicationUploadUrl",
  );
}

/** uploadDocument for the applicant's own open application (D-023, D-194). */
export async function uploadApplicationDocument(
  deps: Deps,
  input: Parameters<typeof storeUpload>[2] & { authUserId: string },
): Promise<unknown> {
  const { authUserId, ...rest } = input;
  const vendor = await deps.store.tx(SYSTEM, (tx) => ownedVendor(tx, authUserId));
  if (vendor === undefined || !OPEN.has(vendor.status)) throw refuse("NOT_FOUND");
  return storeUpload(
    deps,
    { kind: "vendor", vendorId: vendor.id, role: "owner", status: vendor.status },
    rest,
    "uploadApplicationDocument",
  );
}

// --- Service callers -----------------------------------------------------------------------------

export async function getVendor(deps: Deps, input: { vendorId: string }): Promise<unknown> {
  return deps.store.tx(SYSTEM, async (tx) => {
    const vendor = await tx.vendor(input.vendorId);
    if (vendor === undefined) throw refuse("NOT_FOUND");
    return profileOf(tx, vendor);
  });
}

export async function listCandidates(
  deps: Deps,
  input: {
    point: { lat: number; lng: number };
    kind: "product" | "service";
    category?: string | undefined;
    fulfilment?: "delivery" | "pickup" | undefined;
    at: string;
  },
): Promise<unknown> {
  const settings = await deps.settings();
  const items = await deps.store.tx(SYSTEM, (tx) =>
    tx.candidates({
      point: input.point,
      kind: input.kind,
      category: input.category,
      // Trades are on-site: fulfilment does not apply.
      fulfilment: input.kind === "service" ? undefined : input.fulfilment,
      at: new Date(input.at),
      pickupMaxM: settings.pickupMaxKm * 1000,
      now: new Date(deps.now()),
    }),
  );
  return { items };
}

export async function getAvailability(
  deps: Deps,
  input: { vendorId: string; range: { from: string; to: string } },
): Promise<unknown> {
  return deps.store.tx(SYSTEM, async (tx) => {
    const vendor = await tx.vendor(input.vendorId);
    if (vendor === undefined) throw refuse("NOT_FOUND");
    if (vendor.status !== "approved") return { vendorId: vendor.id, slots: [] };
    const slots = await tx.freeSlots(
      vendor.id,
      new Date(input.range.from),
      new Date(input.range.to),
      new Date(deps.now()),
    );
    return {
      vendorId: vendor.id,
      slots: slots.map((s) => ({
        startsAt: s.startsAt.toISOString(),
        endsAt: s.endsAt.toISOString(),
      })),
    };
  });
}

/** A `pay_link` link lives 30 minutes (D-087 item 4; auth-security's constant, not a setting). */
const PAY_LINK_MINUTES = 30;
/** The hold outlasts the link that pays for it by this much (D-166 item 20). */
const HOLD_AFTER_LINK_MINUTES = 5;

/**
 * The hold taken at the customer's YES (`holdSlot`), just before the pay link or PIN-approve link
 * is made: the longer of the two links' lives plus 5 minutes (D-166 items 11, 20), so a payment can
 * never arrive after its slot's hold ended. `booking.confirmed` then books it (`handleEvent`).
 */
export async function holdSlot(
  deps: Deps,
  input: {
    vendorId: string;
    startsAt: string;
    endsAt: string;
    bookingId: string;
    idempotencyKey: string;
  },
): Promise<unknown> {
  const settings = await deps.settings();
  return keyedWrite(deps, {
    actor: SYSTEM,
    method: "holdSlot",
    input,
    vendorId: input.vendorId,
    work: async (tx) => {
      const vendor = await tx.vendor(input.vendorId);
      if (vendor === undefined) throw refuse("NOT_FOUND");
      if (vendor.status !== "approved") throw refuse("VENDOR_CLOSED");
      const now = deps.now();
      // A slot that has started is not bookable.
      if (Date.parse(input.startsAt) <= now) throw refuse("VALIDATION_FAILED");
      const held = await tx.holdSlot(
        vendor.id,
        new Date(input.startsAt),
        new Date(input.endsAt),
        input.bookingId,
        new Date(
          now +
            (Math.max(PAY_LINK_MINUTES, settings.linkTtl.pinApproveMin) + HOLD_AFTER_LINK_MINUTES) *
              60_000,
        ),
        new Date(now),
      );
      if (held === undefined) throw refuse("NOT_FOUND");
      if (held === "taken") throw refuse("SLOT_TAKEN");
      return {
        slotId: held.id,
        holdExpiresAt: (held.holdExpiresAt ?? new Date(now)).toISOString(),
      };
    },
  });
}

/**
 * With `bookingId` (D-166 item 22) the slot is freed only while that booking holds it or has it
 * booked; one another booking now holds is NOT_FOUND and stays as it is; one already free answers
 * released. Without it (older callers) a held slot is freed and a booked one left alone.
 */
export async function releaseSlot(
  deps: Deps,
  input: { slotId: string; bookingId?: string | undefined; idempotencyKey: string },
): Promise<unknown> {
  return keyedWrite(deps, {
    actor: SYSTEM,
    method: "releaseSlot",
    input,
    vendorId: undefined,
    work: async (tx) => {
      const released = { slotId: input.slotId, released: true as const };
      if (input.bookingId !== undefined) {
        if (await tx.releaseBookingSlot(input.slotId, input.bookingId)) return released;
        const slot = await tx.slot(input.slotId);
        if (slot?.status !== "free") throw refuse("NOT_FOUND");
        return released;
      }
      if ((await tx.slot(input.slotId)) === undefined) throw refuse("NOT_FOUND");
      await tx.releaseSlot(input.slotId);
      return released;
    },
  });
}

/**
 * The memberships of a verified staff number (§17; D-059: one person, possibly two vendors), for
 * agent-orchestrator's vendor mode. A closed vendor's membership is left out.
 */
export async function getStaffByPhone(deps: Deps, input: { phoneE164: string }): Promise<unknown> {
  return deps.store.tx(SYSTEM, async (tx) => {
    const items = [];
    for (const s of await tx.staffByPhone(input.phoneE164)) {
      if (s.phoneVerifiedAt === undefined) continue;
      const vendor = await tx.vendor(s.vendorId);
      if (vendor === undefined || vendor.status === "closed") continue;
      items.push({
        staffId: s.id,
        vendorId: s.vendorId,
        role: s.role,
        locationIds: s.locationIds,
        phoneVerifiedAt: s.phoneVerifiedAt.toISOString(),
        vendorStatus: vendor.status,
      });
    }
    return { items };
  });
}

export async function getPayoutAccount(deps: Deps, input: { vendorId: string }): Promise<unknown> {
  return deps.store.tx(SYSTEM, async (tx) => {
    const vendor = await tx.vendor(input.vendorId);
    if (vendor === undefined) throw refuse("NOT_FOUND");
    if (vendor.stripeConnectAccountId === undefined) throw refuse("PAYOUT_ACCOUNT_MISSING");
    return { vendorId: vendor.id, connectAccountId: vendor.stripeConnectAccountId };
  });
}

/**
 * The zone a store's days and months are cut in, for the wallet's earnings and statements: its
 * first location's (the oldest, as the profile lists them), whatever the store's status, because a
 * paused or closed store still reads the money owed to it (D-047).
 */
export async function getVendorTimezone(
  deps: Deps,
  input: { vendorId: string },
): Promise<{ timezone: string }> {
  return deps.store.tx(SYSTEM, async (tx) => {
    const [first] = await tx.locations(input.vendorId);
    if (first === undefined) throw refuse("NOT_FOUND");
    return { timezone: first.timezone };
  });
}

/**
 * Where a courier or a customer picks up (D-128 items 1 and 2): the location's address, the store's
 * display name and its public phone (never a staff member's). An approved vendor's location, or a
 * vendor paused by Hey Dovo staff (its in-flight orders go on, D-047); any other status, or an
 * unknown location, is NOT_FOUND.
 */
export async function getPickupLocation(
  deps: Deps,
  input: { locationId: string },
): Promise<unknown> {
  return deps.store.tx(SYSTEM, async (tx) => {
    const location = await tx.location(input.locationId);
    if (location === undefined) throw refuse("NOT_FOUND");
    const vendor = await tx.vendor(location.vendorId);
    if (vendor === undefined || (vendor.status !== "approved" && vendor.status !== "paused")) {
      throw refuse("NOT_FOUND");
    }
    return {
      vendorId: vendor.id,
      locationId: location.id,
      displayName: vendor.displayName,
      address: {
        line1: location.line1,
        ...(location.line2 === undefined ? {} : { line2: location.line2 }),
        city: location.city,
        province: location.province,
        postalCode: location.postalCode,
        country: "CA",
        ...(location.point === undefined ? {} : { point: location.point }),
      },
      ...(vendor.publicPhoneE164 === undefined ? {} : { publicPhoneE164: vendor.publicPhoneE164 }),
    };
  });
}

/**
 * The vendor owner's verified sign-in email, for Stripe Connect onboarding (D-128 item 5; the
 * wallet only). Read from Supabase Auth by the owner's auth id, never stored here. NOT_FOUND: no
 * such vendor, no owner, or no verified email; FORBIDDEN: the vendor is rejected or closed.
 * Without the Supabase config: UNAVAILABLE.
 */
export async function getPayoutContact(deps: Deps, input: { vendorId: string }): Promise<unknown> {
  const { directory } = deps;
  if (directory === undefined) throw refuse("UNAVAILABLE");
  const owner = await deps.store.tx(SYSTEM, async (tx) => {
    const vendor = await tx.vendor(input.vendorId);
    if (vendor === undefined) throw refuse("NOT_FOUND");
    if (vendor.status === "rejected" || vendor.status === "closed") throw refuse("FORBIDDEN");
    return (await tx.staff(vendor.id)).find((s) => s.role === "owner");
  });
  if (owner === undefined) throw refuse("NOT_FOUND");
  const email = await directory.verifiedEmail(owner.authUserId);
  if (email === undefined) throw refuse("NOT_FOUND");
  return { email };
}

/**
 * Who gets which vendor message (§17, D-059), verified numbers only: new orders go to the owner
 * and that location's managers; security, payout and statement messages to the owner; document
 * expiry to the owner and every manager. Staff opting in is not built (docs/PENDING.md).
 */
export async function getAlertRecipients(
  deps: Deps,
  input: { locationId: string; kind: "new_order" | "security" | "payout" | "document" },
): Promise<unknown> {
  return deps.store.tx(SYSTEM, async (tx) => {
    const location = await tx.location(input.locationId);
    if (location === undefined) throw refuse("NOT_FOUND");
    const vendor = await tx.vendor(location.vendorId);
    if (vendor === undefined || vendor.status === "closed") throw refuse("NOT_FOUND");
    const wanted = (s: StaffRow) => {
      if (s.role === "owner") return true;
      if (s.role !== "manager") return false;
      if (input.kind === "document") return true;
      return input.kind === "new_order" && s.locationIds.includes(location.id);
    };
    const items = (await tx.staff(vendor.id)).flatMap((s) =>
      wanted(s) && s.phoneE164 !== undefined && s.phoneVerifiedAt !== undefined
        ? [{ staffId: s.id, role: s.role, phoneE164: s.phoneE164 }]
        : [],
    );
    return { items };
  });
}

/** The cross-vendor staff-phone registry the portal's phone methods use (src/portal.ts). */
export function phoneRegistry(deps: Pick<Deps, "store">): PhoneRegistry {
  return {
    holder: (phone) => deps.store.tx(SYSTEM, (tx) => tx.phoneHolder(phone)),
    publicTaken: (phone, authUserId) =>
      deps.store.tx(SYSTEM, (tx) => tx.publicPhoneTaken(phone, authUserId)),
    claim: (phone, authUserId) =>
      deps.store.tx(SYSTEM, (tx) => tx.claimPhone(phone, authUserId), "write"),
    release: (phone, authUserId) =>
      deps.store.tx(SYSTEM, (tx) => tx.releasePhone(phone, authUserId), "write"),
  };
}

// --- Daily jobs ----------------------------------------------------------------------------------

/** Whole days from `today` to `day` (both "YYYY-MM-DD"). */
const daysBetween = (today: string, day: string) =>
  Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);

/**
 * Document expiry (services/vendor-service/CLAUDE.md "Key logic"): `today` is the UTC day, and the
 * cron runs at 08:30 UTC, when that is already the local day in every Canadian timezone (so a
 * document is never expired on its own printed date anywhere). A reminder at 30, 7 and 1 days
 * before (each once, `vendor.document_expiring`), and on the day after the printed date the
 * document is `expired`, the categories that needed it are paused unless another approved,
 * unexpired document of that kind covers them, and `vendor.document_expired` names them.
 */
export async function runExpiry(deps: Deps, log: Logger, correlationId: string): Promise<number> {
  const today = dayOf(deps.now());
  const horizon = dayOf(deps.now() + 30 * DAY_MS);
  const due = await deps.store.tx(SYSTEM, (tx) => tx.expiringDocuments(horizon));
  let done = 0;
  for (const candidate of due) {
    try {
      await deps.store.tx(
        SYSTEM,
        async (tx) => {
          const doc = await tx.document(candidate.id, true);
          if (doc?.status !== "approved" || doc.expiresAt === undefined) return;
          // Locked, as reviewDocument does: a renewal approved at this moment either is seen below or
          // sees the pause and lifts it (D-244).
          const vendor = await tx.vendor(doc.vendorId, true);
          if (vendor === undefined) return;
          const daysLeft = daysBetween(today, doc.expiresAt);
          if (daysLeft < 0) {
            await expire(tx, deps, vendor, doc, today, correlationId);
          } else {
            const step = REMINDER_DAYS.find((d) => daysLeft <= d);
            if (step === undefined || (doc.remindedDays !== undefined && doc.remindedDays <= step))
              return;
            doc.remindedDays = step;
            await tx.saveDocument(doc);
            await emit(tx, deps.now, vendorServiceEvents["vendor.document_expiring"], {
              data: {
                vendorId: vendor.id,
                documentId: doc.id,
                docKind: doc.kind,
                expiresAt: doc.expiresAt,
                daysLeft: step,
              },
              actor: systemEnvelope,
              correlationId,
              idempotencyKey: eventKey(deps),
            });
          }
          done += 1;
        },
        "write",
      );
    } catch (error) {
      log.error("expiry_failed", { errorType: error instanceof Error ? error.name : typeof error });
    }
  }
  return done;
}

async function expire(
  tx: Tx,
  deps: Deps,
  vendor: VendorRow,
  doc: DocumentRow,
  today: string,
  correlationId: string,
): Promise<void> {
  doc.status = "expired";
  await tx.saveDocument(doc);
  const covered = (await tx.validDocuments(vendor.id, today)).some(
    (d) => d.id !== doc.id && d.kind === doc.kind,
  );
  let paused: string[] = [];
  if (!covered) {
    const needs = (await tx.requiredDocuments(vendor.kind)).filter((r) => r.docKind === doc.kind);
    const categories = (await tx.categories(vendor.id)).map((c) => c.category);
    const affected = categories.filter((c) =>
      needs.some((r) => r.category === undefined || r.category === c),
    );
    paused = await tx.setCategoriesPaused(vendor.id, affected, new Date(deps.now()));
  }
  await emit(tx, deps.now, vendorServiceEvents["vendor.document_expired"], {
    data: {
      vendorId: vendor.id,
      documentId: doc.id,
      docKind: doc.kind,
      expiresAt: doc.expiresAt ?? today,
      pausedCategories: paused,
    },
    actor: systemEnvelope,
    correlationId,
    idempotencyKey: eventKey(deps),
  });
}

/**
 * Retention (§22, D-059, D-061): 12 months after a vendor closes, without a legal hold, its
 * documents go (the R2 originals, then r2-backup's copies, then the rows), and so do its staff
 * phone numbers. The files go first: if R2 fails, the rows stay and the next day tries again.
 */
export async function runRetention(deps: Deps, log: Logger): Promise<number> {
  const due = await deps.store.tx(SYSTEM, (tx) =>
    tx.retentionDue(new Date(deps.now() - RETENTION_MS), 20),
  );
  let done = 0;
  for (const vendorId of due) {
    try {
      const keys = await deps.store.tx(SYSTEM, async (tx) => {
        // Listed before the vendors ahead of it were erased: a legal hold placed since keeps
        // everything (D-244).
        const vendor = await tx.vendor(vendorId);
        return vendor?.legalHold === false ? tx.documentKeys(vendorId) : undefined;
      });
      if (keys === undefined) continue;
      if (keys.length > 0) {
        await deps.docs.deleteOriginals(keys);
        for (let i = 0; i < keys.length; i += 100) {
          await deps.docs.eraseCopies(keys.slice(i, i + 100), `retention:${vendorId}:${i / 100}`);
        }
      }
      const erased = await deps.store.tx(
        SYSTEM,
        async (tx) => {
          // Locked and looked at again: a hold placed while the files went keeps the rows.
          if ((await tx.vendor(vendorId, true))?.legalHold !== false) return false;
          await tx.deleteDocuments(vendorId);
          await tx.eraseStaffPhones(vendorId);
          return true;
        },
        "write",
      );
      if (erased) done += 1;
      else log.error("retention_hold_after_files", { files: keys.length });
    } catch (error) {
      log.error("retention_failed", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  return done;
}

export async function runDaily(deps: Deps, correlationId: string): Promise<void> {
  const log = deps.logger(correlationId);
  const expired = await runExpiry(deps, log, correlationId);
  const erased = await runRetention(deps, log);
  log.info("daily_done", { documents: expired, vendorsErased: erased });
}

// --- Events --------------------------------------------------------------------------------------

/** The events this service consumes (packages/contracts lists vendor-service as their consumer). */
export const CONSUMED = {
  "review.created": reviewsDisputesEvents["review.created"],
  "review.hidden": reviewsDisputesEvents["review.hidden"],
  "booking.confirmed": orderBookingEvents["booking.confirmed"],
  "booking.cancelled": orderBookingEvents["booking.cancelled"],
  "booking.no_show": orderBookingEvents["booking.no_show"],
} as const;

/**
 * A contract event that names vendor-service as a consumer but that it does not act on: its type,
 * so the inbox acks and drops it (user-service's `notActedOn`). Anything else (an unknown type, no
 * type, a type not sent here) is not, so the inbox retries it into the dead-letter queue where a
 * wrong message shows. `events` is the contract's table; a test passes its own.
 */
export function notActedOn(body: unknown, events: typeof EVENTS = EVENTS): string | undefined {
  const type = (body as { type?: unknown } | null)?.type;
  if (typeof type !== "string" || Object.hasOwn(CONSUMED, type) || !Object.hasOwn(events, type)) {
    return undefined;
  }
  const def = events[type as keyof typeof EVENTS];
  return (def.consumers as readonly string[]).includes("vendor-service") ? type : undefined;
}

/**
 * The paid slot (D-166 items 14, 20, 22; D-171): `booking.confirmed` books the slot while it still
 * names that booking (its hold lapsed or not); one that names no such booking is left as it is and
 * logged for ops (order-booking refunds a payment for an ended booking). `booking.cancelled` frees
 * whatever the booking holds or has booked. `booking.no_show` changes nothing: the slot stays
 * booked (its time is used) and the event is recorded once.
 */
async function bookingEvent(tx: Tx, deps: Deps, event: Envelope): Promise<void> {
  const data = event.data as {
    bookingId: string;
    vendorId?: string;
    slotStart?: string;
    slotEnd?: string;
  };
  if (event.type === "booking.confirmed") {
    const booked = await tx.bookSlot(
      data.vendorId ?? "",
      new Date(data.slotStart ?? 0),
      new Date(data.slotEnd ?? 0),
      data.bookingId,
    );
    if (!booked) {
      deps.logger(event.correlationId).error("booking_slot_not_held", { eventId: event.id });
    }
  } else if (event.type === "booking.cancelled") {
    await tx.freeBookingSlots(data.bookingId);
  }
}

/**
 * Each consumed event once by its envelope id, in the transaction of its change. A rating counts
 * while its review is published (the contract's note): created `published` adds it once, hidden
 * removes it; the vendor's average and count are recomputed from what counts. The booking events
 * keep the slot (`bookingEvent`).
 */
export async function handleEvent(deps: Deps, body: unknown): Promise<"processed" | "duplicate"> {
  const type =
    body !== null && typeof body === "object"
      ? (body as Record<string, unknown>)["type"]
      : undefined;
  if (typeof type !== "string" || !Object.hasOwn(CONSUMED, type)) throw refuse("VALIDATION_FAILED");
  const parsed = parseEvent(CONSUMED[type as keyof typeof CONSUMED] as EventDef, body);
  if (!parsed.ok) throw refuse("VALIDATION_FAILED");
  const event = parsed.event as Envelope;
  if (type.startsWith("booking.")) {
    return deps.store.tx(
      SYSTEM,
      async (tx) => {
        if (!(await tx.recordEvent(event.id))) return "duplicate";
        await bookingEvent(tx, deps, event);
        return "processed";
      },
      "write",
    );
  }
  const data = event.data as {
    reviewId: string;
    vendorId: string;
    rating: number;
    status?: string;
  };
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      if (!(await tx.recordEvent(event.id))) return "duplicate";
      // Locked: two reviews of one vendor take turns, so the later count has both (D-244).
      if ((await tx.vendor(data.vendorId, true)) === undefined) return "processed";
      if (type === "review.created") {
        if (
          data.status === "published" &&
          (await tx.addRating(data.reviewId, data.vendorId, data.rating))
        ) {
          await tx.refreshRating(data.vendorId);
        }
      } else {
        const vendorId = await tx.removeRating(data.reviewId);
        if (vendorId !== undefined) await tx.refreshRating(vendorId);
      }
      return "processed";
    },
    "write",
  );
}

/** The outbox publisher's database (src/publisher.ts, D-197): each transaction as the system actor. */
export function systemDb(connect: Connect): SqlDb {
  return {
    transaction: (fn) =>
      withActor(
        connect,
        { kind: "system" },
        (db) =>
          fn({
            query: async (text, params = []) =>
              (await db.query(text, params)).rows as Record<string, unknown>[],
          }),
        "write",
      ),
  };
}
