import { vendorServiceEvents } from "@heydovo/contracts";
import type { Envelope, VendorProfile } from "@heydovo/contracts";
import type { z } from "zod";

import { emit, keyedWrite } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { refuse } from "./refuse";
import type { Actor, DocKind, Point, StaffRow, Tx, VendorRow } from "./store";

/** Rules and read models every door shares (portal, applicant, staff and service callers). */

type Profile = z.input<typeof VendorProfile>;

/** A presigned upload URL lives this long (docs/SECURITY.md: short-lived). */
export const UPLOAD_TTL_SECONDS = 600;

/** An IANA timezone the runtime knows. */
export function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** Each ring closed (first point equals last). */
export function validArea(area: Point[][]): boolean {
  return area.every((ring) => {
    const first = ring[0];
    const last = ring.at(-1);
    return first !== undefined && first.lat === last?.lat && first.lng === last.lng;
  });
}

/**
 * A name that reads as a link (docs/ALGORITHMS.md §23, D-128 item 3): a scheme (`://` after any
 * name, or a known scheme such as `tel:` or `mailto:`), anything starting `www.`, an IPv4 address,
 * or a bare host name ending in a top-level domain, with or without a path (`bit.ly/x`,
 * `heydovo-secure.co`). Vendor-written text reaches the model in tool results, where the reply
 * filter allows no link, so it is refused here instead. Fullwidth forms are folded (NFKC),
 * invisible format characters dropped and the ideographic full stops read as dots first. Any
 * letters after a dot count as a top-level domain (the exact list is [CONFIRM at build], §23), so
 * "Mr.Sub" is refused while "St. Laurent Market" (a space after the dot) is not.
 */
export function looksLikeLink(name: string): boolean {
  const text = name
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[\u3002\uff61]/gu, ".");
  return (
    /[a-z][a-z0-9+.-]*:\/\//iu.test(text) ||
    /(?:^|[^\p{L}\p{N}])(?:https?|ftp|file|data|javascript|vbscript|tel|sms|smsto|mailto|geo|intent|market|whatsapp|sip|wss?|tg|skype):/iu.test(
      text,
    ) ||
    /(?:^|[^\p{L}\p{N}])www\./iu.test(text) ||
    /\d{1,3}(?:\.\d{1,3}){3}/u.test(text) ||
    /[\p{L}\p{N}-]\.\p{L}{2,24}(?!\p{L})/u.test(text)
  );
}

/** A location's address lines, as vendor-written text the model may read (§23). */
export const addressLooksLikeLink = (address: {
  line1: string;
  line2?: string | undefined;
  city: string;
}): boolean => [address.line1, address.line2 ?? "", address.city].some(looksLikeLink);

const date = (d: Date) => d.toISOString();

/** The vendor's profile as the contract gives it. Locations without a point yet are left out. */
export async function profileOf(tx: Tx, vendor: VendorRow): Promise<Profile> {
  const [categories, locations, documents] = await Promise.all([
    tx.categories(vendor.id),
    tx.locations(vendor.id),
    tx.documents(vendor.id),
  ]);
  const ids = locations.map((l) => l.id);
  const [hours, closures] = await Promise.all([tx.hours(ids), tx.closures(ids)]);
  return {
    vendorId: vendor.id,
    kind: vendor.kind,
    legalName: vendor.legalName,
    displayName: vendor.displayName,
    ...(vendor.publicPhoneE164 === undefined ? {} : { publicPhoneE164: vendor.publicPhoneE164 }),
    status: vendor.status,
    categories: categories.map((c) => c.category),
    ...(vendor.businessNumber === undefined ? {} : { businessNumber: vendor.businessNumber }),
    ...(vendor.gstHstNumber === undefined ? {} : { gstHstNumber: vendor.gstHstNumber }),
    ...(vendor.commissionBpsOverride === undefined
      ? {}
      : { commissionBpsOverride: vendor.commissionBpsOverride }),
    ...(vendor.ratingAvg === undefined ? {} : { ratingAvg: vendor.ratingAvg }),
    ratingCount: vendor.ratingCount,
    ...(vendor.acceptRate === undefined ? {} : { acceptRate: vendor.acceptRate }),
    ...(vendor.onTimeRate === undefined ? {} : { onTimeRate: vendor.onTimeRate }),
    locations: locations.flatMap((l) =>
      l.point === undefined
        ? []
        : [
            {
              locationId: l.id,
              address: {
                line1: l.line1,
                ...(l.line2 === undefined ? {} : { line2: l.line2 }),
                city: l.city,
                province: l.province as never,
                postalCode: l.postalCode,
                country: "CA" as const,
              },
              point: l.point,
              timezone: l.timezone,
              pickupEnabled: l.pickupEnabled,
              deliveryEnabled: l.deliveryEnabled,
              selfDeliveryEnabled: l.selfDeliveryEnabled,
              deliveryRadiusM: l.deliveryRadiusM,
              pickupHoldMinutes: l.pickupHoldMinutes,
              paused: l.paused,
              hours: hours
                .filter((h) => h.locationId === l.id)
                .map((h) => ({ weekday: h.weekday, opens: h.opens, closes: h.closes })),
              closures: closures
                .filter((c) => c.locationId === l.id)
                .map((c) => ({
                  startsAt: date(c.startsAt),
                  endsAt: date(c.endsAt),
                  ...(c.reason === undefined ? {} : { reason: c.reason }),
                })),
              ...(l.serviceArea === undefined ? {} : { serviceArea: l.serviceArea }),
            },
          ],
    ),
    documents: documents.map((d) => ({
      documentId: d.id,
      kind: d.kind,
      status: d.status,
      ...(d.expiresAt === undefined ? {} : { expiresAt: d.expiresAt }),
    })),
    createdAt: date(vendor.createdAt),
  };
}

/** "YYYY-MM-DD" of a moment, in UTC. */
export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * A new `pending` document and its presigned PUT URL (getUploadUrl, getApplicationUploadUrl). The
 * URL is signed before anything is written, so without a signer nothing is left behind. An expiry
 * date already past is DOCUMENT_INVALID (type and size are the contract's: VALIDATION_FAILED).
 */
export async function createUpload(
  deps: Deps,
  actor: Extract<Actor, { kind: "vendor" }>,
  input: {
    kind: DocKind;
    contentType: string;
    sizeBytes: number;
    expiresAt?: string | undefined;
    idempotencyKey: string;
  },
  method: string,
): Promise<{ documentId: string; uploadUrl: string; expiresAt: string }> {
  if (input.expiresAt !== undefined && input.expiresAt < dayOf(deps.now())) {
    throw refuse("DOCUMENT_INVALID");
  }
  const documentId = uuidv7(deps.now());
  const key = `vendors/${actor.vendorId}/documents/${documentId}`;
  return keyedWrite(deps, {
    actor,
    method,
    input: { ...input, vendorId: actor.vendorId },
    vendorId: actor.vendorId,
    prepare: () =>
      deps.signer.sign({
        key,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        ttlSeconds: UPLOAD_TTL_SECONDS,
      }),
    work: async (tx, uploadUrl: string) => {
      const vendor = await tx.vendor(actor.vendorId, true);
      if (vendor === undefined || vendor.status === "closed") throw refuse("NOT_FOUND");
      await tx.insertDocument({
        id: documentId,
        vendorId: vendor.id,
        kind: input.kind,
        r2Key: key,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        expiresAt: input.expiresAt,
        status: "pending",
        createdAt: new Date(deps.now()),
      });
      return {
        documentId,
        uploadUrl,
        expiresAt: new Date(deps.now() + UPLOAD_TTL_SECONDS * 1000).toISOString(),
      };
    },
  });
}

/** A staff member as auth-security's `vendor_staff_index` needs it (vendor.updated, §17). */
export const staffChange = (s: StaffRow, active = true) => ({
  staffId: s.id,
  authUserId: s.authUserId,
  role: s.role,
  active,
  phoneVerified: s.phoneVerifiedAt !== undefined,
});

/** `vendor.updated` for the named fields, in the transaction of the change. */
export async function emitUpdated(
  tx: Tx,
  deps: Deps,
  vendor: VendorRow,
  fields: (
    "profile" | "location" | "hours" | "closures" | "service_area" | "documents" | "staff"
  )[],
  event: {
    actor: Envelope["actor"];
    correlationId: string;
    idempotencyKey: string;
    staff?: StaffRow[];
  },
): Promise<void> {
  await emit(tx, deps.now, vendorServiceEvents["vendor.updated"], {
    data: {
      vendorId: vendor.id,
      kind: vendor.kind,
      status: vendor.status,
      changedFields: fields,
      ...(event.staff === undefined ? {} : { staff: event.staff.map((s) => staffChange(s)) }),
    },
    actor: event.actor,
    correlationId: event.correlationId,
    idempotencyKey: event.idempotencyKey,
  });
}
