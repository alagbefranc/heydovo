import { vendorServiceEvents } from "@heydovo/contracts";
import type { VendorActor } from "@heydovo/contracts";

import { emit, keyedWrite } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { refuse } from "./refuse";
import {
  createUpload,
  emitUpdated,
  looksLikeLink,
  profileOf,
  readFile,
  storeUpload,
  validArea,
} from "./shared";
import type { Actor, LocationRow, StaffRow, Tx, VendorRow } from "./store";

/**
 * The methods a vendor's own person calls (the vendor portal through api-gateway, and pause and
 * resume by text through agent-orchestrator), each with the verified `actor` (docs/AUTH.md §6).
 * Every query runs as that vendor (RLS `vendor`, its id, role and status) and filters by the
 * vendor id itself. This module never sets actor kind `system`: it cannot import src/system.ts
 * (test/wiring.test.ts); the phone registry it needs comes in through `Deps.phones`.
 */

export type PortalDeps = Deps & { phones: PhoneRegistry };

/** The cross-vendor staff-phone registry (system work, built in src/system.ts). */
export interface PhoneRegistry {
  /** The person holding a verified number, if any. */
  holder(phoneE164: string): Promise<string | undefined>;
  /** True when the number is the public phone of a vendor this person does not own. */
  publicTaken(phoneE164: string, authUserId: string): Promise<boolean>;
  /** Claims the number for that person in `tx`'s own work; false when another person holds it. */
  claim(phoneE164: string, authUserId: string): Promise<boolean>;
  /** Frees a number none of that person's memberships uses any more. */
  release(phoneE164: string, authUserId: string): Promise<void>;
}

const asDb = (actor: VendorActor): Extract<Actor, { kind: "vendor" }> => ({
  kind: "vendor",
  vendorId: actor.vendorId,
  role: actor.role,
  status: actor.vendorStatus,
});

const envelopeActor = (actor: VendorActor) => ({
  kind: "vendor" as const,
  id: actor.id,
  via: actor.via,
});

const eventKey = (deps: Deps) => `evt:${uuidv7(deps.now())}`;

/** The vendor, live (not closed), or NOT_FOUND. */
async function liveVendor(tx: Tx, actor: VendorActor, lock = false): Promise<VendorRow> {
  const vendor = await tx.vendor(actor.vendorId, lock);
  if (vendor === undefined || vendor.status === "closed") throw refuse("NOT_FOUND");
  return vendor;
}

/** The actor's own staff record at this vendor, or NOT_FOUND. */
async function ownStaff(tx: Tx, actor: VendorActor, lock = false): Promise<StaffRow> {
  const staff = await tx.staffMember(actor.id, lock);
  if (staff?.vendorId !== actor.vendorId) throw refuse("NOT_FOUND");
  return staff;
}

/** A location of this vendor the actor may manage (a manager: only their own locations). */
async function managedLocation(
  tx: Tx,
  actor: VendorActor,
  locationId: string,
): Promise<LocationRow> {
  const location = await tx.location(locationId, true);
  if (location?.vendorId !== actor.vendorId) throw refuse("NOT_FOUND");
  if (actor.role === "staff") throw refuse("FORBIDDEN");
  if (actor.role === "manager" && !actor.locationIds.includes(locationId))
    throw refuse("FORBIDDEN");
  return location;
}

export async function updateProfile(
  deps: PortalDeps,
  input: {
    actor: VendorActor;
    displayName?: string | undefined;
    publicPhoneE164?: string | null | undefined;
    location?:
      | {
          locationId: string;
          pickupEnabled?: boolean | undefined;
          deliveryEnabled?: boolean | undefined;
          selfDeliveryEnabled?: boolean | undefined;
          deliveryRadiusM?: number | undefined;
          pickupHoldMinutes?: number | undefined;
          hours?: { weekday: number; opens: string; closes: string }[] | undefined;
          closures?:
            { startsAt: string; endsAt: string; reason?: string | undefined }[] | undefined;
          serviceArea?: { lat: number; lng: number }[][] | undefined;
        }
      | undefined;
    idempotencyKey: string;
  },
  correlationId: string,
): Promise<unknown> {
  const { actor, location: patch, publicPhoneE164: phone } = input;
  if (actor.role === "staff") throw refuse("FORBIDDEN");
  // The store's public phone: the owner's to set (D-128 item 1).
  if (phone !== undefined && actor.role !== "owner") throw refuse("FORBIDDEN");
  // A store name that reads as a link never reaches a model (D-128 item 3, §23).
  if (input.displayName !== undefined && looksLikeLink(input.displayName)) {
    throw refuse("VALIDATION_FAILED");
  }
  if (patch?.serviceArea !== undefined && !validArea(patch.serviceArea)) {
    throw refuse("VALIDATION_FAILED");
  }
  const hours = patch?.hours ?? [];
  // A repeated (weekday, opens) would break the primary key mid-write.
  if (
    hours.some((h) => h.opens >= h.closes) ||
    new Set(hours.map((h) => `${String(h.weekday)} ${h.opens}`)).size < hours.length
  ) {
    throw refuse("VALIDATION_FAILED");
  }
  if (patch?.closures?.some((c) => c.startsAt >= c.endsAt) === true)
    throw refuse("VALIDATION_FAILED");
  // Hours and closures are operational rows: an approved vendor only (docs/RLS_POLICIES.md).
  if (
    (patch?.hours !== undefined || patch?.closures !== undefined) &&
    actor.vendorStatus !== "approved"
  ) {
    throw refuse("FORBIDDEN");
  }
  return keyedWrite(deps, {
    actor: asDb(actor),
    method: "updateProfile",
    input,
    vendorId: actor.vendorId,
    // Never a staff member's verified number (D-074), except the owner's own (D-132 item 2),
    // checked once per new key (a retry answers what the first answered). The staff side is
    // refused in the database (0031).
    // shortcut: a staff claim of the same number committing between this check and the save is
    // not caught (the vendor actor cannot read staff_phones; docs/PENDING.md).
    prepare: async () => {
      if (typeof phone !== "string") return;
      const holder = await deps.phones.holder(phone);
      if (holder === undefined) return;
      const own = await deps.store.tx(asDb(actor), (tx) => ownStaff(tx, actor));
      if (holder !== own.authUserId) throw refuse("PHONE_IN_USE");
    },
    work: async (tx) => {
      const vendor = await liveVendor(tx, actor, true);
      const fields: ("profile" | "location" | "hours" | "closures" | "service_area")[] = [];
      const newPhone = phone === undefined ? vendor.publicPhoneE164 : (phone ?? undefined);
      if (
        (input.displayName !== undefined && input.displayName !== vendor.displayName) ||
        newPhone !== vendor.publicPhoneE164
      ) {
        vendor.displayName = input.displayName ?? vendor.displayName;
        vendor.publicPhoneE164 = newPhone;
        await tx.saveVendor(vendor);
        fields.push("profile");
      }
      if (patch !== undefined) {
        const location = await managedLocation(tx, actor, patch.locationId);
        const before = JSON.stringify(location);
        location.pickupEnabled = patch.pickupEnabled ?? location.pickupEnabled;
        location.deliveryEnabled = patch.deliveryEnabled ?? location.deliveryEnabled;
        location.selfDeliveryEnabled = patch.selfDeliveryEnabled ?? location.selfDeliveryEnabled;
        location.deliveryRadiusM = patch.deliveryRadiusM ?? location.deliveryRadiusM;
        location.pickupHoldMinutes = patch.pickupHoldMinutes ?? location.pickupHoldMinutes;
        if (patch.serviceArea !== undefined) {
          location.serviceArea = patch.serviceArea;
          fields.push("service_area");
        }
        if (JSON.stringify(location) !== before) {
          await tx.saveLocation(location);
          fields.push("location");
        }
        if (patch.hours !== undefined) {
          await tx.replaceHours(
            location.id,
            patch.hours.map((h) => ({ locationId: location.id, ...h })),
          );
          fields.push("hours");
        }
        if (patch.closures !== undefined) {
          await tx.replaceClosures(
            location.id,
            patch.closures.map((c) => ({
              id: uuidv7(deps.now()),
              locationId: location.id,
              startsAt: new Date(c.startsAt),
              endsAt: new Date(c.endsAt),
              reason: c.reason,
            })),
          );
          fields.push("closures");
        }
      }
      if (fields.length > 0) {
        await emitUpdated(tx, deps, vendor, [...new Set(fields)], {
          actor: envelopeActor(actor),
          correlationId,
          idempotencyKey: eventKey(deps),
        });
      }
      return profileOf(tx, vendor);
    },
  });
}

type Way = "pickup" | "delivery" | "vendor_place" | "customer_place";
const WAYS: readonly Way[] = ["pickup", "delivery", "vendor_place", "customer_place"];
const PRODUCT_WAYS: ReadonlySet<Way> = new Set(["pickup", "delivery"]);

/** Get started is for a store not yet approved (D-191); any other status keeps updateProfile. */
function onboarding(actor: VendorActor): void {
  if (actor.vendorStatus !== "applied" && actor.vendorStatus !== "under_review") {
    throw refuse("FORBIDDEN");
  }
}

/**
 * The store's first location as step 2 left it, with its hours, or NOT_FOUND. The vendor row's own
 * status decides too (the session's may lag a staff decision): FORBIDDEN unless still applied or
 * under review. A save locks the row, so it cannot cross a concurrent setStatus.
 */
async function setupView(tx: Tx, actor: VendorActor, lock = false) {
  const vendor = await liveVendor(tx, actor, lock);
  if (vendor.status !== "applied" && vendor.status !== "under_review") throw refuse("FORBIDDEN");
  const row = await tx.setup(actor.vendorId, lock);
  if (row === undefined) throw refuse("NOT_FOUND");
  const on = new Set<Way>([
    ...(row.pickupEnabled ? (["pickup"] as const) : []),
    ...(row.deliveryEnabled ? (["delivery"] as const) : []),
    ...row.servicePlaces,
  ]);
  return {
    vendor,
    row,
    view: {
      locationId: row.locationId,
      ways: WAYS.filter((w) => on.has(w)),
      ...(row.prepMinutes === undefined ? {} : { prepMinutes: row.prepMinutes }),
      ...(row.travelRadiusM === undefined ? {} : { travelRadiusM: row.travelRadiusM }),
      hours: (await tx.hours([row.locationId])).map((h) => ({
        weekday: h.weekday,
        opens: h.opens,
        closes: h.closes,
      })),
    },
  };
}

export async function getSetup(deps: PortalDeps, input: { actor: VendorActor }): Promise<unknown> {
  onboarding(input.actor);
  return deps.store.tx(asDb(input.actor), async (tx) => (await setupView(tx, input.actor)).view);
}

/**
 * Get started step 2 (D-191): how customers get the goods or where the work happens, a kitchen's
 * prep time, how far a service travels, and the opening hours, on the store's first location.
 */
export async function saveSetup(
  deps: PortalDeps,
  input: {
    actor: VendorActor;
    ways: Way[];
    prepMinutes?: number | undefined;
    travelRadiusM?: number | undefined;
    hours: { weekday: number; opens: string; closes: string }[];
    idempotencyKey: string;
  },
  correlationId: string,
): Promise<unknown> {
  const { actor, ways, prepMinutes, travelRadiusM, hours } = input;
  onboarding(actor);
  if (actor.role === "staff") throw refuse("FORBIDDEN");
  if (
    hours.some((h) => h.opens >= h.closes) ||
    new Set(hours.map((h) => `${String(h.weekday)} ${h.opens}`)).size < hours.length
  ) {
    throw refuse("VALIDATION_FAILED");
  }
  return keyedWrite(deps, {
    actor: asDb(actor),
    method: "saveSetup",
    input,
    vendorId: actor.vendorId,
    work: async (tx) => {
      const { vendor, row } = await setupView(tx, actor, true);
      // A manager only at their own locations (as updateProfile's managedLocation).
      if (actor.role === "manager" && !actor.locationIds.includes(row.locationId)) {
        throw refuse("FORBIDDEN");
      }
      const product = vendor.kind === "product";
      const fits = ways.every((w) => PRODUCT_WAYS.has(w) === product);
      const radiusFits = product
        ? travelRadiusM === undefined
        : (travelRadiusM !== undefined) === ways.includes("customer_place");
      if (!fits || !radiusFits || (!product && prepMinutes !== undefined)) {
        throw refuse("VALIDATION_FAILED");
      }
      await tx.saveSetup({
        locationId: row.locationId,
        vendorId: actor.vendorId,
        pickupEnabled: ways.includes("pickup"),
        deliveryEnabled: ways.includes("delivery"),
        servicePlaces: WAYS.filter(
          (w): w is "vendor_place" | "customer_place" => !PRODUCT_WAYS.has(w) && ways.includes(w),
        ),
        prepMinutes,
        travelRadiusM,
      });
      await tx.replaceHours(
        row.locationId,
        hours.map((h) => ({ locationId: row.locationId, ...h })),
      );
      await emitUpdated(tx, deps, vendor, ["location", "hours"], {
        actor: envelopeActor(actor),
        correlationId,
        idempotencyKey: eventKey(deps),
      });
      return (await setupView(tx, actor)).view;
    },
  });
}

export async function getUploadUrl(
  deps: PortalDeps,
  input: {
    actor: VendorActor;
    kind: Parameters<typeof createUpload>[2]["kind"];
    contentType: string;
    sizeBytes: number;
    expiresAt?: string | undefined;
    idempotencyKey: string;
  },
): Promise<unknown> {
  const { actor, ...rest } = input;
  if (actor.role === "staff") throw refuse("NOT_FOUND");
  return createUpload(deps, asDb(actor), rest, "getUploadUrl");
}

/** The owner stores a document file for their own store (D-194); anyone else: NOT_FOUND. */
export async function uploadDocument(
  deps: PortalDeps,
  input: Parameters<typeof storeUpload>[2] & { actor: VendorActor },
): Promise<unknown> {
  const { actor, ...rest } = input;
  if (actor.role !== "owner") throw refuse("NOT_FOUND");
  return storeUpload(deps, asDb(actor), rest, "uploadDocument");
}

/** The owner reads back one of their own store's files (D-194); RLS and the vendor id both. */
export async function getVendorDocumentFile(
  deps: PortalDeps,
  input: { actor: VendorActor; documentId: string },
): Promise<unknown> {
  const { actor } = input;
  if (actor.role !== "owner") throw refuse("NOT_FOUND");
  const row = await deps.store.tx(asDb(actor), (tx) => tx.documentFile(input.documentId));
  return readFile(deps, row?.vendorId === actor.vendorId ? row : undefined);
}

/**
 * A staff member adds their own mobile (§17): refused when another person holds the number;
 * auth-security texts the code, and the challenge waits on the staff record until confirmed.
 */
export async function startStaffPhoneVerification(
  deps: PortalDeps,
  input: { actor: VendorActor; phoneE164: string; idempotencyKey: string },
): Promise<unknown> {
  const { actor, phoneE164 } = input;
  const staff = await deps.store.tx(asDb(actor), (tx) => ownStaff(tx, actor));
  const holder = await deps.phones.holder(phoneE164);
  if (holder !== undefined && holder !== staff.authUserId) throw refuse("PHONE_IN_USE");
  // A store's public phone is never also a staff number (D-074, D-128 item 1), except its owner's
  // own (D-132 item 2).
  if (await deps.phones.publicTaken(phoneE164, staff.authUserId)) throw refuse("PHONE_IN_USE");
  return keyedWrite(deps, {
    actor: asDb(actor),
    method: "startStaffPhoneVerification",
    input,
    vendorId: actor.vendorId,
    prepare: () => deps.otp.start(phoneE164, input.idempotencyKey),
    work: async (tx, challenge: { challengeId: string; expiresAt: string }) => {
      const own = await ownStaff(tx, actor, true);
      own.pendingPhoneE164 = phoneE164;
      own.pendingChallengeId = challenge.challengeId;
      own.pendingExpiresAt = new Date(challenge.expiresAt);
      await tx.saveStaff(own);
      return { expiresAt: challenge.expiresAt };
    },
  });
}

/**
 * The code from that phone sets the verified number (§17). The same person's number at a second
 * vendor is theirs already (D-059); another person's is PHONE_IN_USE. A changed number is
 * verified again, and the change is published so auth-security voids the old number's actions.
 */
export async function confirmStaffPhone(
  deps: PortalDeps,
  input: { actor: VendorActor; phoneE164: string; code: string },
  correlationId: string,
): Promise<unknown> {
  const { actor, phoneE164 } = input;
  const staff = await deps.store.tx(asDb(actor), (tx) => ownStaff(tx, actor));
  // A repeat after success answers the same (the code was single-use).
  if (
    staff.phoneE164 === phoneE164 &&
    staff.phoneVerifiedAt !== undefined &&
    staff.pendingChallengeId === undefined
  ) {
    return { staffId: staff.id, phoneE164, verifiedAt: staff.phoneVerifiedAt.toISOString() };
  }
  if (staff.pendingPhoneE164 !== phoneE164 || staff.pendingChallengeId === undefined) {
    throw refuse("NOT_FOUND");
  }
  if (staff.pendingExpiresAt !== undefined && staff.pendingExpiresAt.getTime() <= deps.now()) {
    throw refuse("OTP_EXPIRED");
  }
  await deps.otp.verify(staff.pendingChallengeId, input.code);
  if (!(await deps.phones.claim(phoneE164, staff.authUserId))) throw refuse("PHONE_IN_USE");
  const at = new Date(deps.now());
  // The claim has committed: if the staff row is not written, free the number again (release
  // keeps it while any membership of that person uses it).
  const answer = await deps.store
    .tx(
      asDb(actor),
      async (tx) => {
        const vendor = await liveVendor(tx, actor);
        const own = await ownStaff(tx, actor, true);
        if (own.pendingChallengeId !== staff.pendingChallengeId) throw refuse("NOT_FOUND");
        own.phoneE164 = phoneE164;
        own.phoneVerifiedAt = at;
        own.pendingPhoneE164 = undefined;
        own.pendingChallengeId = undefined;
        own.pendingExpiresAt = undefined;
        await tx.saveStaff(own);
        await emitUpdated(tx, deps, vendor, ["staff"], {
          actor: envelopeActor(actor),
          correlationId,
          idempotencyKey: eventKey(deps),
          staff: [own],
        });
        return { staffId: own.id, phoneE164, verifiedAt: at.toISOString() };
      },
      "write",
    )
    .catch(async (error: unknown) => {
      await deps.phones.release(phoneE164, staff.authUserId).catch(() => undefined);
      throw error;
    });
  if (staff.phoneE164 !== undefined && staff.phoneE164 !== phoneE164) {
    await deps.phones.release(staff.phoneE164, staff.authUserId);
  }
  return answer;
}

/**
 * PAUSE and RESUME of one location: owner and manager only (§17, D-059), whatever the door
 * (`actor.via`, recorded on the event). Pausing a paused location answers the same; a vendor whose
 * status is not approved (paused by Hey Dovo staff) cannot resume itself (VENDOR_NOT_APPROVED).
 */
export async function setPaused(
  deps: PortalDeps,
  input: { locationId: string; actor: VendorActor; idempotencyKey: string },
  paused: boolean,
  correlationId: string,
): Promise<unknown> {
  const { actor } = input;
  if (actor.role === "staff") throw refuse("FORBIDDEN");
  return keyedWrite(deps, {
    actor: asDb(actor),
    method: paused ? "pauseLocation" : "resumeLocation",
    input,
    vendorId: actor.vendorId,
    work: async (tx) => {
      const vendor = await liveVendor(tx, actor);
      const location = await managedLocation(tx, actor, input.locationId);
      // Pause is not an onboarding route (D-023): an approved vendor only, whatever the door.
      if (paused && vendor.status !== "approved") throw refuse("FORBIDDEN");
      if (!paused && vendor.status !== "approved") throw refuse("VENDOR_NOT_APPROVED");
      if (location.paused === paused) {
        const at = location.pausedAt ?? new Date(deps.now());
        return { locationId: location.id, paused, at: at.toISOString() };
      }
      const at = new Date(deps.now());
      location.paused = paused;
      location.pausedAt = paused ? at : undefined;
      await tx.saveLocation(location);
      await emit(tx, deps.now, vendorServiceEvents[paused ? "vendor.paused" : "vendor.resumed"], {
        data: {
          vendorId: vendor.id,
          kind: vendor.kind,
          status: vendor.status,
          locationId: location.id,
        },
        actor: envelopeActor(actor),
        correlationId,
        idempotencyKey: eventKey(deps),
      });
      return { locationId: location.id, paused, at: at.toISOString() };
    },
  });
}
