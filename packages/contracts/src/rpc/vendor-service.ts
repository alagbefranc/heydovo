import { z } from "zod";

import {
  Fulfilment,
  StaffActor,
  VendorActor,
  VendorKind,
  VendorStaffRole,
  VendorStatus,
} from "../common/domain";
import {
  AuthUserId,
  Address,
  Bps,
  E164,
  EmailAddress,
  HttpsUrl,
  IdempotencyKey,
  IsoDate,
  IsoUtc,
  Locale,
  OtpCode,
  Point,
  text,
  Timezone,
  Uuid,
} from "../common/primitives";
import { defineMethods, viaApplicantSession, viaVendorSession } from "./define";

/**
 * vendor-service: vendor businesses, locations, hours, documents, staff, calendars and the
 * candidate lookup (services/vendor-service/CLAUDE.md; docs/ALGORITHMS.md §1, §17). It never
 * exposes customer data, other vendors' data, or a document file without a short-lived URL.
 */

export const VendorDocumentKind = z
  .enum([
    "id",
    "business_reg",
    "licence_electrical",
    "licence_gas",
    "licence_plumbing",
    "insurance_liability",
    "other",
    // A service vendor's own licence or certificate (a salon, a clinic, a mechanic), D-196:
    // additive and never required; staff read what it is at review. Older `other` rows stay.
    "professional_licence",
  ])
  .meta({ id: "VendorDocumentKind" });

/**
 * A document file sent to vendor-service itself (D-194): no presigned URL, no R2 S3 key. The bytes
 * travel base64 in the JSON body (as catalogue `bulkUpload` does), through api-gateway and the
 * service binding, and vendor-service writes them to the private `docs` bucket with its R2 binding.
 */
export const DOCUMENT_MAX_BYTES = 10_000_000;
/** The longest base64 text of a file of at most `DOCUMENT_MAX_BYTES`. */
export const DOCUMENT_MAX_BASE64 = Math.ceil(DOCUMENT_MAX_BYTES / 3) * 4;

export const DocumentContentType = z
  .enum(["application/pdf", "image/jpeg", "image/png", "image/heic"])
  .meta({ id: "DocumentContentType" });
export type DocumentContentType = z.infer<typeof DocumentContentType>;

const HEIF_BRANDS = new Set(["heic", "heix", "mif1"]);

/**
 * The type a file's first bytes say it is, or undefined when they match no allowed type: a PDF
 * starts `%PDF-`, a JPEG `FF D8 FF`, a PNG its 8-byte signature, a HEIC an ISO box `ftyp` with the
 * brand `heic`, `heix` or `mif1`. The declared Content-Type alone is never trusted.
 */
export function documentTypeOf(bytes: Uint8Array): DocumentContentType | undefined {
  const at = (offset: number, ...expected: number[]) =>
    expected.every((value, i) => bytes[offset + i] === value);
  if (at(0, 0x25, 0x50, 0x44, 0x46, 0x2d)) return "application/pdf";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(4, 0x66, 0x74, 0x79, 0x70)) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    if (HEIF_BRANDS.has(brand)) return "image/heic";
  }
  return undefined;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Decodes base64 text (already checked to be well formed). */
export function base64Bytes(text: string): Uint8Array {
  const clean = text.replace(/=+$/, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let buffer = 0;
  let n = 0;
  for (const char of clean) {
    buffer = (buffer << 6) | B64.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = (buffer >> bits) & 0xff;
    }
  }
  return out;
}

/** The decoded size of well-formed base64 text. */
export const base64Size = (text: string): number =>
  (text.length / 4) * 3 - (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0);

/**
 * Standard base64 with padding, at most a 10 MB file. One character class and a length check, never
 * a repeated group: V8 runs out of stack matching a group over a 13 MB string.
 */
export const DocumentBase64 = z
  .string()
  .min(4)
  .max(DOCUMENT_MAX_BASE64)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/)
  .refine((text) => text.length % 4 === 0, "Not base64");

/**
 * The file's bytes are what the request says they are: its first bytes match `contentType`
 * (decoding only the first 16 characters), and it is 1 byte to 10 MB once decoded.
 */
const fileMatchesType = (
  input: { contentType: DocumentContentType; contentBase64: string },
  ctx: z.core.$RefinementCtx,
) => {
  const size = base64Size(input.contentBase64);
  if (size < 1 || size > DOCUMENT_MAX_BYTES) {
    ctx.addIssue({ code: "custom", path: ["contentBase64"], message: "Too large or empty" });
  }
  if (documentTypeOf(base64Bytes(input.contentBase64.slice(0, 16))) !== input.contentType) {
    ctx.addIssue({ code: "custom", path: ["contentBase64"], message: "Not the declared type" });
  }
};

const DocumentUploaded = z.object({
  documentId: Uuid,
  kind: VendorDocumentKind,
  status: z.literal("pending"),
  contentType: DocumentContentType,
  sizeBytes: z.int().min(1).max(DOCUMENT_MAX_BYTES),
  /** Hex SHA-256 of the stored bytes. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const VendorDocumentStatus = z
  .enum(["pending", "approved", "rejected", "expired"])
  .meta({ id: "VendorDocumentStatus" });

/** A product or service category, for example "groceries_african" or "plumbing". */
export const CategorySlug = z
  .string()
  .regex(/^[a-z][a-z0-9_]{1,39}$/)
  .meta({ id: "CategorySlug" });

/** Who gets which vendor message (docs/ALGORITHMS.md §17, "Who gets which message"). */
export const VendorAlertKind = z
  .enum(["new_order", "security", "payout", "document"])
  .meta({ id: "VendorAlertKind" });

/** Fields a `vendor.updated` event can name. */
export const VendorField = z
  .enum(["profile", "location", "hours", "closures", "service_area", "documents", "staff"])
  .meta({ id: "VendorField" });

/** Local wall-clock time in the location's timezone, "HH:MM". */
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

const OpeningHours = z.strictObject({
  /** 0 = Sunday … 6 = Saturday. */
  weekday: z.int().min(0).max(6),
  opens: LocalTime,
  closes: LocalTime,
});

const Closure = z.strictObject({ startsAt: IsoUtc, endsAt: IsoUtc, reason: text(200).optional() });

/** A service area: up to 20 polygons, each a closed ring of points (no holes). */
const ServiceArea = z.array(z.array(Point).min(4).max(500)).min(1).max(20);

const VendorLocation = z.object({
  locationId: Uuid,
  address: Address,
  point: Point,
  timezone: Timezone,
  pickupEnabled: z.boolean(),
  deliveryEnabled: z.boolean(),
  selfDeliveryEnabled: z.boolean(),
  deliveryRadiusM: z.int().min(0).max(100_000),
  pickupHoldMinutes: z.int().min(0).max(10_080),
  paused: z.boolean(),
  hours: z.array(OpeningHours).max(28),
  closures: z.array(Closure).max(50),
  serviceArea: ServiceArea.optional(),
});

const DocumentSummary = z.object({
  documentId: Uuid,
  kind: VendorDocumentKind,
  status: VendorDocumentStatus,
  expiresAt: IsoDate.optional(),
});

export const VendorProfile = z
  .object({
    vendorId: Uuid,
    kind: VendorKind,
    legalName: text(160),
    displayName: text(80),
    /**
     * The store's public contact phone, set by the owner (D-128 item 1): what a courier or a customer
     * may call. Never another staff member's verified number (D-074): refused both ways; the owner's own verified number is allowed (D-132).
     */
    publicPhoneE164: E164.optional(),
    status: VendorStatus,
    categories: z.array(CategorySlug).max(20),
    businessNumber: text(30).optional(),
    gstHstNumber: text(30).optional(),
    commissionBpsOverride: Bps.optional(),
    ratingAvg: z.number().min(1).max(5).optional(),
    ratingCount: z.int().min(0),
    acceptRate: z.number().min(0).max(1).optional(),
    onTimeRate: z.number().min(0).max(1).optional(),
    locations: z.array(VendorLocation).max(50),
    documents: z.array(DocumentSummary).max(50),
    createdAt: IsoUtc,
  })
  .meta({ id: "VendorProfile" });

/** The location fields a vendor may change. Legal and tax fields change only through review. */
const LocationPatch = z.strictObject({
  locationId: Uuid,
  pickupEnabled: z.boolean().optional(),
  deliveryEnabled: z.boolean().optional(),
  selfDeliveryEnabled: z.boolean().optional(),
  deliveryRadiusM: z.int().min(0).max(100_000).optional(),
  pickupHoldMinutes: z.int().min(0).max(10_080).optional(),
  hours: z.array(OpeningHours).max(28).optional(),
  closures: z.array(Closure).max(50).optional(),
  serviceArea: ServiceArea.optional(),
});

const TimeRange = z
  .strictObject({ from: IsoUtc, to: IsoUtc })
  .refine((range) => range.from < range.to, { message: "from must be before to", path: ["to"] });

const StaffMatch = z.object({
  staffId: Uuid,
  vendorId: Uuid,
  role: VendorStaffRole,
  locationIds: z.array(Uuid).max(50),
  phoneVerifiedAt: IsoUtc,
  /** agent-orchestrator builds the text door's `VendorActor` from this, never a hardcoded value (D-040). */
  vendorStatus: VendorStatus,
});

/**
 * Get started step 2 (D-189, D-191): how customers get a store's goods (`pickup`, `delivery`) or
 * where a service happens (`vendor_place`, `customer_place`, D-182 item 1).
 */
export const SetupWay = z
  .enum(["pickup", "delivery", "vendor_place", "customer_place"])
  .meta({ id: "SetupWay" });

/** A kitchen's prep time, in minutes (D-182 item 6). */
const PrepMinutes = z.int().min(5).max(240);
/** How far a service at the customer's place travels, in metres. */
const TravelRadiusM = z.int().min(1000).max(100_000);

/** What Get started step 2 saved on the store's first location (D-191). */
export const VendorSetup = z
  .object({
    locationId: Uuid,
    ways: z.array(SetupWay).max(2),
    prepMinutes: PrepMinutes.optional(),
    travelRadiusM: TravelRadiusM.optional(),
    /** Empty until step 2 is saved: Get started counts the step done when there are hours. */
    hours: z.array(OpeningHours).max(28),
  })
  .meta({ id: "VendorSetup" });

const pauseInput = z.strictObject({
  locationId: Uuid,
  actor: VendorActor,
  idempotencyKey: IdempotencyKey,
});

/**
 * vendor-service's entrypoint for Meta Muse (docs/ALGORITHMS.md §24): where a store hands an order
 * over, for a delivery quote, and a trade's open slots. Reads only. Bound by mcp-connector-service
 * alone.
 */
export const VENDOR_MCP_ENTRYPOINT = {
  name: "McpApi",
  boundBy: ["mcp-connector-service"],
  methods: ["getPickupLocation", "getAvailability"],
} as const;

export const vendorServiceMethods = defineMethods("vendor-service", {
  apply: {
    kind: "write",
    callers: [],
    // D-023: an account with a verified email and TOTP enrolled (AAL2), and no vendor yet. Turnstile and
    // a per-IP and per-email limit at api-gateway. Creates the vendor in `applied` status, makes the
    // caller its owner and writes app_metadata { vendor_ids: [id], vendor_role: "owner" }.
    web: viaApplicantSession({ supplied: ["authUserId"] }),
    input: z.strictObject({
      authUserId: AuthUserId,
      kind: VendorKind,
      legalName: text(160),
      displayName: text(80),
      businessNumber: text(30).optional(),
      gstHstNumber: text(30).optional(),
      categories: z.array(CategorySlug).min(1).max(20),
      location: z.strictObject({ address: Address, timezone: Timezone }),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ vendorId: Uuid, ownerStaffId: Uuid, status: z.literal("applied") }),
    errors: ["APPLICATION_OPEN", "CONFLICT", "VALIDATION_FAILED"],
    shape: "designed",
    note: "One open application per account (APPLICATION_OPEN, with the existing vendorId in the details). The owner's phone is verified by OTP during onboarding (startStaffPhoneVerification) and approval waits for it.",
  },

  getApplication: {
    kind: "read",
    callers: [],
    // Also for an account whose token does not carry the new vendor id yet: found by the owner's auth id.
    web: viaApplicantSession({ supplied: ["authUserId"], rateLimit: "standard", turnstile: false }),
    input: z.strictObject({ authUserId: AuthUserId }),
    output: z.object({
      vendorId: Uuid,
      status: VendorStatus,
      submittedAt: IsoUtc,
      documents: z
        .array(z.object({ kind: VendorDocumentKind, status: VendorDocumentStatus }))
        .max(20),
      ownerPhoneVerified: z.boolean(),
      payoutAccountReady: z.boolean(),
    }),
    errors: ["NOT_FOUND"],
    shape: "designed",
  },

  getApplicationUploadUrl: {
    kind: "write",
    deprecated: { since: "2026-12-08", use: "uploadApplicationDocument" },
    callers: [],
    web: viaApplicantSession({ supplied: ["authUserId"], rateLimit: "strict", turnstile: false }),
    /** The same as getUploadUrl, for the applicant's own application only. */
    input: z.strictObject({
      authUserId: AuthUserId,
      kind: VendorDocumentKind,
      contentType: z.enum(["application/pdf", "image/jpeg", "image/png", "image/webp"]),
      sizeBytes: z.int().min(1).max(10_000_000),
      expiresAt: IsoDate.optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ documentId: Uuid, uploadUrl: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["DOCUMENT_INVALID", "NOT_FOUND"],
    shape: "designed",
  },

  getVendor: {
    kind: "read",
    callers: ["catalogue-quotes-service", "order-booking-service", "admin-service"],
    web: viaVendorSession(["owner", "manager", "staff"], {
      supplied: ["vendorId"],
      vendorStatus: "any",
    }),
    input: z.strictObject({ vendorId: Uuid }),
    output: VendorProfile,
    errors: ["NOT_FOUND"],
    shape: "designed",
  },

  updateProfile: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"], vendorStatus: "any" }),
    input: z.strictObject({
      actor: VendorActor,
      displayName: text(80).optional(),
      /** The owner only (FORBIDDEN otherwise); null removes it (D-128 item 1). */
      publicPhoneE164: E164.nullable().optional(),
      location: LocationPatch.optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: VendorProfile,
    errors: ["NOT_FOUND", "FORBIDDEN", "VALIDATION_FAILED", "PHONE_IN_USE"],
    shape: "designed",
    note: "Legal name, business and tax numbers are set in apply and change only through staff review. A display name that reads as a link is VALIDATION_FAILED (D-128 item 3). A public phone that is another staff member's verified number is PHONE_IN_USE (D-074); the owner's own is allowed (D-132).",
  },

  getUploadUrl: {
    kind: "write",
    deprecated: { since: "2026-12-08", use: "uploadDocument" },
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"], vendorStatus: "any" }),
    input: z.strictObject({
      actor: VendorActor,
      kind: VendorDocumentKind,
      contentType: z.enum(["application/pdf", "image/jpeg", "image/png", "image/webp"]),
      sizeBytes: z.int().min(1).max(10_000_000),
      /** The expiry date printed on the document, when it has one. */
      expiresAt: IsoDate.optional(),
      idempotencyKey: IdempotencyKey,
    }),
    /** Creates the `pending` document row and a presigned R2 PUT URL for it. */
    output: z.object({ documentId: Uuid, uploadUrl: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["DOCUMENT_INVALID", "NOT_FOUND"],
    shape: "designed",
    note: "Documents only. [CONFIRM] max size (10 MB designed) and how product images are uploaded: catalogue `image_keys` have no upload method in the contracts. Deprecated by D-194: answers UNAVAILABLE (no R2 S3 key exists); use uploadDocument.",
  },

  uploadDocument: {
    kind: "write",
    callers: [],
    // The owner only, for their own store (the actor comes from the session); also while the
    // application is under review, once the token carries the new vendor id (D-023, D-194).
    web: viaVendorSession(["owner"], {
      supplied: ["actor"],
      vendorStatus: "any",
      rateLimit: "strict",
    }),
    input: z
      .strictObject({
        actor: VendorActor,
        kind: VendorDocumentKind,
        contentType: DocumentContentType,
        contentBase64: DocumentBase64,
        /** The expiry date printed on the document, when it has one. */
        expiresAt: IsoDate.optional(),
        idempotencyKey: IdempotencyKey,
      })
      .superRefine(fileMatchesType),
    /** Writes the file to the private `docs` bucket, then its `pending` row (with its SHA-256). */
    output: DocumentUploaded,
    errors: ["DOCUMENT_INVALID", "NOT_FOUND", "RATE_LIMITED"],
    shape: "designed",
    note: "D-194: replaces getUploadUrl. PDF, JPEG, PNG or HEIC by their magic bytes, 1 byte to 10 MB; the object key is made by vendor-service (vendor, kind, a new id), never from a file name. A closed or rejected store, or a staff member who is not the owner, is NOT_FOUND; an expiry date already past is DOCUMENT_INVALID; a store with 20 files already waiting for review is RATE_LIMITED.",
  },

  uploadApplicationDocument: {
    kind: "write",
    callers: [],
    web: viaApplicantSession({
      supplied: ["authUserId"],
      rateLimit: "strict",
      turnstile: false,
    }),
    /** The same as uploadDocument, for the applicant's own open application only (D-023). */
    input: z
      .strictObject({
        authUserId: AuthUserId,
        kind: VendorDocumentKind,
        contentType: DocumentContentType,
        contentBase64: DocumentBase64,
        expiresAt: IsoDate.optional(),
        idempotencyKey: IdempotencyKey,
      })
      .superRefine(fileMatchesType),
    output: DocumentUploaded,
    errors: ["DOCUMENT_INVALID", "NOT_FOUND", "RATE_LIMITED"],
    shape: "designed",
    note: "D-194: replaces getApplicationUploadUrl. NOT_FOUND without an application `applied` or `under_review`.",
  },

  getDocumentFile: {
    kind: "read",
    // admin-service: staff review (a StaffActor, ops or owner). The vendor portal: the owner's own
    // store's files only (the actor from the session).
    callers: ["admin-service"],
    web: viaVendorSession(["owner"], { supplied: ["actor"], vendorStatus: "any" }),
    input: z.strictObject({
      actor: z.discriminatedUnion("kind", [VendorActor, StaffActor]),
      documentId: Uuid,
    }),
    /** Read back through vendor-service's R2 binding: there is no public bucket or file URL. */
    output: DocumentUploaded.omit({ status: true }).extend({ contentBase64: z.string() }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "D-194. Another store's document, or a staff role other than ops or owner, is NOT_FOUND. A page shows the file as a download (Content-Disposition attachment), never inline from our origin.",
  },

  reviewDocument: {
    kind: "write",
    callers: ["admin-service"],
    input: z
      .strictObject({
        documentId: Uuid,
        decision: z.enum(["approved", "rejected"]),
        reason: text(300).optional(),
        actor: StaffActor,
        idempotencyKey: IdempotencyKey,
      })
      .refine((input) => input.decision === "approved" || input.reason !== undefined, {
        message: "A rejection needs a reason",
        path: ["reason"],
      }),
    output: z.object({ documentId: Uuid, status: VendorDocumentStatus }),
    errors: ["NOT_FOUND", "INVALID_TRANSITION"],
    shape: "designed",
  },

  setStatus: {
    kind: "write",
    callers: ["admin-service"],
    input: z.strictObject({
      vendorId: Uuid,
      status: z.enum(["under_review", "approved", "paused", "rejected", "closed"]),
      reason: text(300),
      actor: StaffActor,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ vendorId: Uuid, status: VendorStatus }),
    errors: ["NOT_FOUND", "INVALID_TRANSITION", "DOCUMENT_INVALID", "PHONE_NOT_VERIFIED"],
    shape: "designed",
    note: "Staff decision for the whole vendor. Approval also needs the owner's phone verified by OTP (PHONE_NOT_VERIFIED, D-023). Approving without valid required documents (trades: licence + liability insurance) is DOCUMENT_INVALID.",
  },

  listCandidates: {
    kind: "read",
    callers: ["catalogue-quotes-service"],
    input: z.strictObject({
      point: Point,
      kind: VendorKind,
      category: CategorySlug.optional(),
      fulfilment: Fulfilment.optional(),
      at: IsoUtc,
    }),
    /** Nearest first, by straight-line distance (§1, step 1). */
    output: z.object({
      items: z
        .array(z.object({ vendorId: Uuid, locationId: Uuid, distanceM: z.int().min(0) }))
        .max(100),
    }),
    errors: ["VALIDATION_FAILED"],
    shape: "mixed",
    note: "Input documented; output designed from 'vendor/location ids + straight-line distance'. Trades leave `fulfilment` out (on-site).",
  },

  getAvailability: {
    kind: "read",
    // agent-orchestrator: a trade's open slots for create_booking_draft (D-128 item 2);
    // mcp-connector-service: the same for Meta Muse (VENDOR_MCP_ENTRYPOINT).
    callers: [
      "catalogue-quotes-service",
      "order-booking-service",
      "agent-orchestrator",
      "mcp-connector-service",
    ],
    input: z.strictObject({ vendorId: Uuid, range: TimeRange }),
    /** Free slots only. */
    output: z.object({
      vendorId: Uuid,
      slots: z.array(z.object({ startsAt: IsoUtc, endsAt: IsoUtc })).max(200),
    }),
    errors: ["NOT_FOUND", "VALIDATION_FAILED"],
    shape: "mixed",
  },

  holdSlot: {
    kind: "write",
    callers: ["order-booking-service"],
    input: z.strictObject({
      vendorId: Uuid,
      startsAt: IsoUtc,
      endsAt: IsoUtc,
      bookingId: Uuid,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ slotId: Uuid, holdExpiresAt: IsoUtc }),
    errors: ["SLOT_TAKEN", "NOT_FOUND", "VENDOR_CLOSED"],
    shape: "designed",
    note: "The slot becomes booked on `booking.confirmed`. The hold lasts the longer of the pay link's life and the PIN-approve link's life, plus 5 minutes (D-166 items 11 and 20; D-171), so a payment never arrives after its slot's hold ended. A booked slot is never held again.",
  },

  releaseSlot: {
    kind: "write",
    callers: ["order-booking-service"],
    input: z.strictObject({
      slotId: Uuid,
      /**
       * Additive (D-166 item 22): the booking whose hold or booked slot this frees. Optional now so an
       * older call still parses; order-booking always passes it from PR 4 on, and it becomes required
       * in a later version once no caller omits it.
       */
      bookingId: Uuid.optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ slotId: Uuid, released: z.literal(true) }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "D-166 item 22: with `bookingId`, the slot is freed only while that booking holds it or has it booked; a slot another booking now holds answers NOT_FOUND and stays as it is, so a late or repeated release can never free someone else's slot. Without it (older callers), the slot is freed as before.",
  },

  getStaffByPhone: {
    kind: "read",
    callers: ["agent-orchestrator"],
    input: z.strictObject({ phoneE164: E164 }),
    /** Verified numbers only. Empty when the number belongs to no staff member. */
    output: z.object({ items: z.array(StaffMatch).max(10) }),
    errors: ["VALIDATION_FAILED"],
    shape: "mixed",
    note: "Returns a list: [CONFIRM] whether one person may work for two vendors (§17). Today one verified number belongs to one staff member at one vendor, so the list has at most one item.",
  },

  getPayoutAccount: {
    kind: "read",
    callers: ["wallet-payments-service"],
    input: z.strictObject({ vendorId: Uuid }),
    output: z.object({
      vendorId: Uuid,
      connectAccountId: z.string().regex(/^acct_[A-Za-z0-9]{1,64}$/),
    }),
    errors: ["NOT_FOUND", "PAYOUT_ACCOUNT_MISSING"],
    shape: "designed",
  },

  getPickupLocation: {
    kind: "read",
    // mcp-connector-service: the pickup end of its delivery quote (VENDOR_MCP_ENTRYPOINT).
    callers: ["order-booking-service", "agent-orchestrator", "mcp-connector-service"],
    input: z.strictObject({ locationId: Uuid }),
    /**
     * Where a courier or a customer picks up: the location's address (with its point when it has
     * one), the store's display name and its public phone when the owner set one. An approved or
     * paused (by Hey Dovo staff, D-047: in-flight orders go on) vendor's location only.
     */
    output: z.object({
      vendorId: Uuid,
      locationId: Uuid,
      displayName: text(80),
      address: Address,
      publicPhoneE164: E164.optional(),
    }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    version: 1,
    note: "Added by D-128 items 1 and 2: order-booking at `order.ready` (delivery `book`'s courier details) and agent-orchestrator (the pickup address for `delivery.quote`). Never a staff member's number. A staff-paused vendor still answers (for in-flight orders): the agent starts new orders only from search results, which leave paused vendors out.",
  },

  getPayoutContact: {
    kind: "read",
    callers: ["wallet-payments-service"],
    input: z.strictObject({ vendorId: Uuid }),
    /** The vendor owner's verified sign-in email (Supabase Auth), for Stripe Connect onboarding. */
    output: z.object({ email: EmailAddress }),
    errors: ["NOT_FOUND", "FORBIDDEN"],
    sensitiveOutput: ["email"],
    shape: "designed",
    version: 1,
    note: "Added by D-128 item 5. NOT_FOUND: no such vendor, or its owner has no verified email. FORBIDDEN: the vendor is rejected or closed.",
  },

  getVendorTimezone: {
    kind: "read",
    callers: ["wallet-payments-service"],
    input: z.strictObject({ vendorId: Uuid }),
    /** The timezone of the store's first location: the one its days and months are cut in. */
    output: z.object({ timezone: Timezone }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    version: 1,
    note: "The owner, 2026-12-23: a store's day and month end at midnight in its own timezone. A store with locations in more than one timezone has one: its first location's (the oldest), as the vendor portal's Home reads it. Answers for a store of any status: a paused or closed store still reads the money owed to it (D-047). NOT_FOUND: no such vendor, or it has no location.",
  },

  startStaffPhoneVerification: {
    kind: "write",
    callers: [],
    // Any staff member adds their own mobile, signed in with 2FA; auth-security texts the OTP
    // (startOtp, purpose vendor_staff_phone).
    web: viaVendorSession(["owner", "manager", "staff"], {
      supplied: ["actor"],
      rateLimit: "strict",
      vendorStatus: "any",
    }),
    input: z.strictObject({
      actor: VendorActor,
      phoneE164: E164,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ expiresAt: IsoUtc }),
    errors: ["PHONE_IN_USE", "OTP_SEND_LIMIT", "NOT_FOUND"],
    shape: "designed",
  },

  confirmStaffPhone: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaVendorSession(["owner", "manager", "staff"], {
      supplied: ["actor"],
      rateLimit: "strict",
      vendorStatus: "any",
    }),
    input: z.strictObject({ actor: VendorActor, phoneE164: E164, code: OtpCode }),
    output: z.object({ staffId: Uuid, phoneE164: E164, verifiedAt: IsoUtc }),
    errors: ["OTP_INCORRECT", "OTP_EXPIRED", "PHONE_IN_USE", "NOT_FOUND"],
    sensitive: ["code"],
    shape: "designed",
    note: "The single-use OTP makes a repeat safe. Verifying lifts a staff-phone freeze (§18) only through auth-security.",
  },

  getAlertRecipients: {
    kind: "read",
    callers: ["notification-service"],
    input: z.strictObject({ locationId: Uuid, kind: VendorAlertKind }),
    /** Verified phones only. Default list: the owner and that location's managers; staff opt in. */
    output: z.object({
      items: z
        .array(
          z.object({
            staffId: Uuid,
            role: VendorStaffRole,
            phoneE164: E164,
            /** The staff member's language for alerts (step 17, additive); English when absent. */
            locale: Locale.optional(),
          }),
        )
        .max(50),
    }),
    errors: ["NOT_FOUND"],
    shape: "mixed",
    note: "`kind` values designed from §17 'Who gets which message'. Email recipients for staff are not in vendor-service's data [CONFIRM where notification-service gets them].",
  },

  pauseLocation: {
    kind: "write",
    callers: ["agent-orchestrator"],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: pauseInput,
    output: z.object({ locationId: Uuid, paused: z.literal(true), at: IsoUtc }),
    errors: ["FORBIDDEN", "NOT_FOUND"],
    shape: "mixed",
    note: "Owner and manager only (§17), checked here from the actor's role whatever the door. By SMS the agent has already checked the PAUSE reply code. Pausing an already paused location returns the same answer.",
  },

  resumeLocation: {
    kind: "write",
    callers: ["agent-orchestrator"],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: pauseInput,
    output: z.object({ locationId: Uuid, paused: z.literal(false), at: IsoUtc }),
    errors: ["FORBIDDEN", "NOT_FOUND", "VENDOR_NOT_APPROVED"],
    shape: "mixed",
    note: "Owner and manager only (§17). A vendor paused by staff (setStatus) cannot resume itself: VENDOR_NOT_APPROVED.",
  },

  getSetup: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager", "staff"], {
      supplied: ["actor"],
      vendorStatus: "any",
    }),
    input: z.strictObject({ actor: VendorActor }),
    output: VendorSetup,
    errors: ["NOT_FOUND", "FORBIDDEN"],
    shape: "designed",
    note: "D-191 (added after v1). Get started step 2 as saved, for a store not yet approved (`applied` or `under_review`; any other status is FORBIDDEN): the first location's ways, prep time, travel radius and hours, read whether or not the location has a point yet. The store is the actor's.",
  },

  saveSetup: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"], vendorStatus: "any" }),
    input: z.strictObject({
      actor: VendorActor,
      /** One or both; a product vendor's are pickup and delivery, a service vendor's the two places. */
      ways: z
        .array(SetupWay)
        .min(1)
        .max(2)
        .refine((ways) => new Set(ways).size === ways.length, { message: "repeated way" }),
      /** A product vendor only (a kitchen's prep time). */
      prepMinutes: PrepMinutes.optional(),
      /** A service vendor only, and required when it goes to the customer's place. */
      travelRadiusM: TravelRadiusM.optional(),
      hours: z.array(OpeningHours).min(1).max(28),
      idempotencyKey: IdempotencyKey,
    }),
    output: VendorSetup,
    errors: ["NOT_FOUND", "FORBIDDEN", "VALIDATION_FAILED"],
    shape: "designed",
    note: "D-191 (added after v1). Get started step 2 for a store not yet approved (`applied` or `under_review`; approved, paused, rejected or closed: FORBIDDEN, so an approved store's hours still change only through updateProfile). Owner or manager (a manager at that location only). Writes the first location's ways, prep time and travel radius and replaces its hours; a way, prep time or radius that does not fit the vendor's kind, hours that close before they open or repeat, and a customer's place without a radius are VALIDATION_FAILED. The store is the actor's, never the body's.",
  },
});
