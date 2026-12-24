import type { z } from "zod";

import type { vendorServiceMethods } from "../../../src/rpc/vendor-service";
import { id, sample } from "../sample";
import type { RpcFixtures } from "../types";

type In<M extends keyof typeof vendorServiceMethods> = z.input<
  (typeof vendorServiceMethods)[M]["input"]
>;
type Out<M extends keyof typeof vendorServiceMethods> = z.input<
  (typeof vendorServiceMethods)[M]["output"]
>;

const key = sample.idempotencyKey;
const portalActor = sample.portalActor;
const authUserId = "11111111-1111-4111-8111-111111111111";
const location: Out<"getVendor">["locations"][number] = {
  locationId: sample.locationId,
  address: { ...sample.address, point: sample.point },
  point: sample.point,
  timezone: "America/Toronto",
  pickupEnabled: true,
  deliveryEnabled: true,
  selfDeliveryEnabled: false,
  deliveryRadiusM: 8000,
  pickupHoldMinutes: 120,
  paused: false,
  hours: [{ weekday: 1, opens: "09:00", closes: "20:00" }],
  closures: [],
};
const setupView: Out<"getSetup"> = {
  locationId: sample.locationId,
  ways: ["pickup", "delivery"],
  prepMinutes: 20,
  hours: [{ weekday: 1, opens: "09:00", closes: "18:00" }],
};
const vendor: Out<"getVendor"> = {
  vendorId: sample.vendorId,
  kind: "product",
  legalName: "Mama Ada Foods Inc.",
  displayName: "Mama Ada African Market",
  publicPhoneE164: "+14165550188",
  status: "approved",
  categories: ["groceries_african"],
  ratingAvg: 4.7,
  ratingCount: 38,
  acceptRate: 0.96,
  onTimeRate: 0.91,
  locations: [location],
  documents: [{ documentId: id(60), kind: "business_reg", status: "approved" }],
  createdAt: sample.time,
};
const applyInput: In<"apply"> = {
  authUserId,
  kind: "service",
  legalName: "FixRight Plumbing Ltd.",
  displayName: "FixRight Plumbing",
  categories: ["plumbing"],
  location: { address: sample.address, timezone: "America/Toronto" },
  idempotencyKey: key,
};
// Each file starts with its type's magic bytes (D-194): a PDF, a PNG, a JPEG and a HEIC.
const PDF = "JVBERi0xLjcKJXRlc3QK";
const PNG = "iVBORw0KGgoAAAANSUhEUg==";
const JPEG = "/9j/4AAQSkZJRgABAQ==";
const HEIC = "AAAAGGZ0eXBoZWljAAAAAGhlaWM=";
const SHA = "a".repeat(64);
const fileInput = {
  actor: portalActor,
  kind: "insurance_liability",
  contentType: "application/pdf",
  contentBase64: PDF,
  expiresAt: "2027-06-30",
  idempotencyKey: key,
} as const;
const applicationFile = {
  authUserId,
  kind: "business_reg",
  contentType: "application/pdf",
  contentBase64: PDF,
  idempotencyKey: key,
} as const;
const fileOutput = {
  documentId: id(60),
  kind: "insurance_liability",
  status: "pending",
  contentType: "application/pdf",
  sizeBytes: 15,
  sha256: SHA,
} as const;
const uploadInput = {
  actor: portalActor,
  kind: "insurance_liability",
  contentType: "application/pdf",
  sizeBytes: 480_000,
  expiresAt: "2027-06-30",
  idempotencyKey: key,
} as const;
const candidateInput = {
  point: sample.point,
  kind: "product",
  category: "groceries_african",
  fulfilment: "delivery",
  at: sample.time,
} as const;
const staffMatch: Out<"getStaffByPhone">["items"][number] = {
  staffId: sample.staffId,
  vendorId: sample.vendorId,
  role: "manager",
  locationIds: [sample.locationId],
  phoneVerifiedAt: sample.time,
  vendorStatus: "approved",
};
const staffPhone = {
  actor: portalActor,
  phoneE164: sample.vendorPhone,
} as const;
const pauseInput = {
  locationId: sample.locationId,
  actor: sample.vendorActor,
  idempotencyKey: key,
} as const;

export const vendorServiceRpcFixtures: RpcFixtures<typeof vendorServiceMethods> = {
  apply: {
    input: {
      valid: [applyInput, { ...applyInput, kind: "product", gstHstNumber: "123456789RT0001" }],
      invalid: [
        { ...applyInput, idempotencyKey: undefined },
        { ...applyInput, categories: [] },
        { ...applyInput, kind: "restaurant" },
        { ...applyInput, status: "approved" },
      ],
    },
    output: {
      valid: [{ vendorId: sample.vendorId, ownerStaffId: sample.staffId, status: "applied" }],
      invalid: [
        { vendorId: sample.vendorId, ownerStaffId: sample.staffId, status: "approved" },
        { vendorId: sample.vendorId },
      ],
    },
  },
  getApplication: {
    input: {
      valid: [{ authUserId }],
      invalid: [{}, { authUserId: "me" }, { authUserId, vendorId: sample.vendorId }],
    },
    output: {
      valid: [
        {
          vendorId: sample.vendorId,
          status: "applied",
          submittedAt: sample.time,
          documents: [{ kind: "insurance_liability", status: "pending" }],
          ownerPhoneVerified: false,
          payoutAccountReady: false,
        },
      ],
      invalid: [{ vendorId: sample.vendorId, status: "submitted" }, { vendorId: sample.vendorId }],
    },
  },
  getApplicationUploadUrl: {
    input: {
      valid: [
        {
          authUserId,
          kind: "insurance_liability",
          contentType: "application/pdf",
          sizeBytes: 480_000,
          idempotencyKey: key,
        },
      ],
      invalid: [
        {
          authUserId,
          kind: "insurance_liability",
          contentType: "application/zip",
          sizeBytes: 480_000,
          idempotencyKey: key,
        },
        {
          authUserId,
          kind: "insurance_liability",
          contentType: "application/pdf",
          sizeBytes: 50_000_000,
          idempotencyKey: key,
        },
        {
          vendorId: sample.vendorId,
          kind: "insurance_liability",
          contentType: "application/pdf",
          sizeBytes: 480_000,
          idempotencyKey: key,
        },
      ],
    },
    output: {
      valid: [
        {
          documentId: id(60),
          uploadUrl: "https://uploads.heydovo.com/r2/abc",
          expiresAt: sample.later,
        },
      ],
      invalid: [
        { documentId: id(60), uploadUrl: "ftp://x", expiresAt: sample.later },
        { documentId: id(60) },
      ],
    },
  },
  getVendor: {
    input: { valid: [{ vendorId: sample.vendorId }], invalid: [{}, { vendorId: "v-2" }] },
    output: {
      valid: [vendor, { ...vendor, ratingAvg: undefined, ratingCount: 0 }],
      invalid: [
        { ...vendor, status: "open" },
        { ...vendor, ratingAvg: 7 },
        {
          ...vendor,
          locations: [{ ...location, hours: [{ weekday: 7, opens: "09:00", closes: "20:00" }] }],
        },
      ],
    },
  },
  updateProfile: {
    input: {
      valid: [
        {
          actor: portalActor,
          displayName: "Mama Ada",
          idempotencyKey: key,
        },
        { actor: portalActor, publicPhoneE164: "+14165550188", idempotencyKey: key },
        { actor: portalActor, publicPhoneE164: null, idempotencyKey: key },
        {
          actor: portalActor,
          location: {
            locationId: sample.locationId,
            deliveryRadiusM: 5000,
            hours: [{ weekday: 6, opens: "10:00", closes: "18:00" }],
          },
          idempotencyKey: key,
        },
      ],
      invalid: [
        { vendorId: sample.vendorId, actor: portalActor, displayName: "Mama Ada" },
        {
          actor: portalActor,
          legalName: "Other Inc.",
          idempotencyKey: key,
        },
        {
          actor: portalActor,
          location: { locationId: sample.locationId, deliveryRadiusM: -1 },
          idempotencyKey: key,
        },
        { actor: portalActor, publicPhoneE164: "416-555-0188", idempotencyKey: key },
        {
          vendorId: sample.vendorId,
          actor: { ...portalActor, via: "voice" },
          displayName: "X",
          idempotencyKey: key,
        },
      ],
    },
    output: { valid: [vendor], invalid: [{ ...vendor, kind: "both" }, {}] },
  },
  getUploadUrl: {
    input: {
      valid: [uploadInput, { ...uploadInput, kind: "id", expiresAt: undefined }],
      invalid: [
        { ...uploadInput, contentType: "application/x-msdownload" },
        { ...uploadInput, sizeBytes: 50_000_000 },
        { ...uploadInput, idempotencyKey: undefined },
      ],
    },
    output: {
      valid: [
        {
          documentId: id(60),
          uploadUrl: "https://uploads.heydovo.com/vendor-docs/60?sig=abc",
          expiresAt: sample.later,
        },
      ],
      invalid: [
        { documentId: id(60), uploadUrl: "http://uploads.example/x", expiresAt: sample.later },
        { documentId: id(60) },
      ],
    },
  },
  uploadDocument: {
    input: {
      valid: [
        fileInput,
        { ...fileInput, kind: "id", contentType: "image/png", contentBase64: PNG },
        // A service vendor's own licence (a salon's, a clinic's, a mechanic's), D-196.
        { ...fileInput, kind: "professional_licence" },
        { ...fileInput, contentType: "image/jpeg", contentBase64: JPEG },
        { ...fileInput, contentType: "image/heic", contentBase64: HEIC },
        // Exactly 10,000,000 bytes.
        { ...fileInput, contentBase64: `JVBERi0x${"A".repeat(13_333_324)}AA==` },
      ],
      invalid: [
        // Not on the list, whatever the bytes.
        { ...fileInput, contentType: "image/gif", contentBase64: "R0lGODlhAQABAA==" },
        // Declared a PDF, the bytes are a PNG (or a page of HTML): the magic bytes decide.
        { ...fileInput, contentBase64: PNG },
        { ...fileInput, contentType: "image/png", contentBase64: "PGh0bWw+PHNjcmlwdD4=" },
        // Not base64, empty, and over 10 MB once decoded.
        { ...fileInput, contentBase64: "JVBERi0x!!" },
        { ...fileInput, contentBase64: "" },
        { ...fileInput, contentBase64: `JVBERi0x${"A".repeat(13_333_332)}` },
        // The store comes from the session only; a vendorId beside the actor is refused.
        { ...fileInput, vendorId: sample.vendorId },
        { ...fileInput, idempotencyKey: undefined },
      ],
    },
    output: { valid: [fileOutput], invalid: [{ ...fileOutput, sha256: "abc" }, {}] },
  },
  uploadApplicationDocument: {
    input: {
      valid: [applicationFile],
      invalid: [
        { ...applicationFile, contentBase64: PNG },
        { ...applicationFile, actor: portalActor },
        { ...applicationFile, authUserId: undefined },
      ],
    },
    output: { valid: [fileOutput], invalid: [{ ...fileOutput, status: "approved" }] },
  },
  getDocumentFile: {
    input: {
      valid: [
        { actor: portalActor, documentId: id(60) },
        { actor: sample.staffActor, documentId: id(60) },
      ],
      invalid: [
        { documentId: id(60) },
        { actor: portalActor, documentId: id(60), vendorId: sample.vendorId },
        { actor: { kind: "system" }, documentId: id(60) },
      ],
    },
    output: {
      valid: [
        {
          documentId: id(60),
          kind: "insurance_liability",
          contentType: "application/pdf",
          sizeBytes: 15,
          sha256: SHA,
          contentBase64: PDF,
        },
      ],
      invalid: [{ documentId: id(60), contentType: "text/html", contentBase64: PDF }],
    },
  },
  reviewDocument: {
    input: {
      valid: [
        { documentId: id(60), decision: "approved", actor: sample.staffActor, idempotencyKey: key },
        {
          documentId: id(60),
          decision: "rejected",
          reason: "Expired certificate",
          actor: sample.staffActor,
          idempotencyKey: key,
        },
      ],
      invalid: [
        { documentId: id(60), decision: "rejected", actor: sample.staffActor, idempotencyKey: key },
        { documentId: id(60), decision: "maybe", actor: sample.staffActor, idempotencyKey: key },
        { documentId: id(60), decision: "approved", actor: sample.staffActor },
      ],
    },
    output: {
      valid: [{ documentId: id(60), status: "approved" }],
      invalid: [{ documentId: id(60), status: "ok" }, {}],
    },
  },
  setStatus: {
    input: {
      valid: [
        {
          vendorId: sample.vendorId,
          status: "approved",
          reason: "Documents verified",
          actor: sample.staffActor,
          idempotencyKey: key,
        },
      ],
      invalid: [
        {
          vendorId: sample.vendorId,
          status: "applied",
          reason: "x",
          actor: sample.staffActor,
          idempotencyKey: key,
        },
        {
          vendorId: sample.vendorId,
          status: "paused",
          actor: sample.staffActor,
          idempotencyKey: key,
        },
        { vendorId: sample.vendorId, status: "paused", reason: "x", actor: sample.staffActor },
      ],
    },
    output: {
      valid: [{ vendorId: sample.vendorId, status: "approved" }],
      invalid: [{ vendorId: sample.vendorId, status: "live" }, { status: "approved" }],
    },
  },
  listCandidates: {
    input: {
      valid: [
        candidateInput,
        { point: sample.point, kind: "service", category: "plumbing", at: sample.time },
      ],
      invalid: [
        { ...candidateInput, point: { lat: 91, lng: 0 } },
        { ...candidateInput, fulfilment: "drone" },
        { ...candidateInput, at: undefined },
        { ...candidateInput, limit: 5 },
      ],
    },
    output: {
      valid: [
        { items: [{ vendorId: sample.vendorId, locationId: sample.locationId, distanceM: 1200 }] },
        { items: [] },
      ],
      invalid: [
        { items: [{ vendorId: sample.vendorId, locationId: sample.locationId, distanceM: -5 }] },
        { items: [{ vendorId: sample.vendorId, distanceM: 1.5 }] },
      ],
    },
  },
  getAvailability: {
    input: {
      valid: [{ vendorId: sample.vendorId, range: { from: sample.time, to: sample.later } }],
      invalid: [
        { vendorId: sample.vendorId, range: { from: sample.later, to: sample.time } },
        { vendorId: sample.vendorId },
        { vendorId: sample.vendorId, range: { from: "2026-11-29", to: "2026-11-30" } },
      ],
    },
    output: {
      valid: [
        { vendorId: sample.vendorId, slots: [{ startsAt: sample.time, endsAt: sample.later }] },
      ],
      invalid: [{ vendorId: sample.vendorId, slots: [{ startsAt: sample.time }] }, { slots: [] }],
    },
  },
  holdSlot: {
    input: {
      valid: [
        {
          vendorId: sample.vendorId,
          startsAt: sample.time,
          endsAt: sample.later,
          bookingId: sample.bookingId,
          idempotencyKey: key,
        },
      ],
      invalid: [
        {
          vendorId: sample.vendorId,
          startsAt: sample.time,
          endsAt: sample.later,
          bookingId: sample.bookingId,
        },
        {
          vendorId: sample.vendorId,
          startsAt: sample.time,
          endsAt: sample.later,
          idempotencyKey: key,
        },
      ],
    },
    output: {
      valid: [{ slotId: id(62), holdExpiresAt: sample.later }],
      invalid: [{ slotId: id(62) }, { slotId: "slot", holdExpiresAt: sample.later }],
    },
  },
  releaseSlot: {
    input: {
      valid: [
        { slotId: id(62), idempotencyKey: key },
        { slotId: id(62), bookingId: sample.bookingId, idempotencyKey: key },
      ],
      invalid: [
        { slotId: id(62) },
        { idempotencyKey: key },
        { slotId: id(62), bookingId: "B4821", idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ slotId: id(62), released: true }],
      invalid: [{ slotId: id(62), released: false }, {}],
    },
  },
  getStaffByPhone: {
    input: {
      valid: [{ phoneE164: sample.vendorPhone }],
      invalid: [
        {},
        { phoneE164: "4165550167" },
        { phoneE164: sample.vendorPhone, vendorId: sample.vendorId },
      ],
    },
    output: {
      valid: [{ items: [staffMatch] }, { items: [] }],
      invalid: [
        { items: [{ ...staffMatch, role: "admin" }] },
        { items: [{ ...staffMatch, phoneVerifiedAt: undefined }] },
      ],
    },
  },
  getPickupLocation: {
    input: {
      valid: [{ locationId: sample.locationId }],
      invalid: [
        {},
        { locationId: "main-st" },
        { locationId: sample.locationId, vendorId: sample.vendorId },
      ],
    },
    output: {
      valid: [
        {
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          displayName: "Mama Ada African Market",
          address: { ...sample.address, point: sample.point },
          publicPhoneE164: "+14165550188",
        },
        {
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          displayName: "Mama Ada African Market",
          address: sample.address,
        },
      ],
      invalid: [
        { vendorId: sample.vendorId, locationId: sample.locationId, address: sample.address },
        {
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          displayName: "Mama Ada African Market",
          address: sample.address,
          publicPhoneE164: "4165550188",
        },
      ],
    },
  },
  getPayoutContact: {
    input: { valid: [{ vendorId: sample.vendorId }], invalid: [{}, { vendorId: "v1" }] },
    output: {
      valid: [{ email: "owner@example.com" }],
      invalid: [{}, { email: "not an email" }, { email: "a@b.ca, c@d.ca" }],
    },
  },
  getVendorTimezone: {
    input: { valid: [{ vendorId: sample.vendorId }], invalid: [{}, { vendorId: "v1" }] },
    output: {
      valid: [{ timezone: "America/Toronto" }, { timezone: "America/St_Johns" }],
      invalid: [{}, { timezone: "" }, { timezone: "-05:00" }],
    },
  },
  getPayoutAccount: {
    input: { valid: [{ vendorId: sample.vendorId }], invalid: [{}, { vendorId: "acct_1" }] },
    output: {
      valid: [{ vendorId: sample.vendorId, connectAccountId: "acct_1Pq2Rs3Tu4Vw" }],
      invalid: [
        { vendorId: sample.vendorId, connectAccountId: "1Pq2Rs3Tu4Vw" },
        { vendorId: sample.vendorId },
      ],
    },
  },
  startStaffPhoneVerification: {
    input: {
      valid: [{ ...staffPhone, idempotencyKey: key }],
      invalid: [
        staffPhone,
        { ...staffPhone, phoneE164: "0167", idempotencyKey: key },
        { ...staffPhone, actor: undefined, idempotencyKey: key },
      ],
    },
    output: { valid: [{ expiresAt: sample.later }], invalid: [{}, { expiresAt: "soon" }] },
  },
  confirmStaffPhone: {
    input: {
      valid: [{ ...staffPhone, code: "482913" }],
      invalid: [
        staffPhone,
        { ...staffPhone, code: "4829" },
        { ...staffPhone, code: "482913", idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ staffId: sample.staffId, phoneE164: sample.vendorPhone, verifiedAt: sample.time }],
      invalid: [
        { staffId: sample.staffId, phoneE164: sample.vendorPhone },
        { staffId: sample.staffId, phoneE164: "x", verifiedAt: sample.time },
      ],
    },
  },
  getAlertRecipients: {
    input: {
      valid: [{ locationId: sample.locationId, kind: "new_order" }],
      invalid: [
        { locationId: sample.locationId, kind: "marketing" },
        { locationId: sample.locationId },
      ],
    },
    output: {
      valid: [
        { items: [{ staffId: sample.staffId, role: "owner", phoneE164: sample.vendorPhone }] },
        { items: [] },
      ],
      invalid: [
        { items: [{ staffId: sample.staffId, role: "owner" }] },
        { items: [{ staffId: sample.staffId, role: "cashier", phoneE164: sample.vendorPhone }] },
      ],
    },
  },
  pauseLocation: {
    input: {
      valid: [pauseInput, { ...pauseInput, actor: portalActor }],
      invalid: [
        { ...pauseInput, idempotencyKey: undefined },
        { ...pauseInput, actor: undefined },
        { ...pauseInput, actor: { kind: "staff", staffId: sample.staffId, via: "sms" } },
        { ...pauseInput, actor: { ...sample.vendorActor, via: "voice" } },
      ],
    },
    output: {
      valid: [{ locationId: sample.locationId, paused: true, at: sample.time }],
      invalid: [{ locationId: sample.locationId, paused: false, at: sample.time }, {}],
    },
  },
  resumeLocation: {
    input: {
      valid: [pauseInput, { ...pauseInput, actor: { ...sample.vendorActor, via: "whatsapp" } }],
      invalid: [
        { ...pauseInput, idempotencyKey: undefined },
        { ...pauseInput, locationId: undefined },
        { ...pauseInput, actor: { ...sample.vendorActor, staffId: "ama" } },
      ],
    },
    output: {
      valid: [{ locationId: sample.locationId, paused: false, at: sample.time }],
      invalid: [
        { locationId: sample.locationId, paused: true, at: sample.time },
        { paused: false },
      ],
    },
  },
  getSetup: {
    input: {
      valid: [{ actor: portalActor }],
      invalid: [{}, { actor: portalActor, vendorId: sample.vendorId }],
    },
    output: {
      valid: [setupView, { locationId: sample.locationId, ways: [], hours: [] }],
      invalid: [
        { ...setupView, ways: ["drive_thru"] },
        { ...setupView, prepMinutes: 1 },
        { ...setupView, locationId: undefined },
      ],
    },
  },
  saveSetup: {
    input: {
      valid: [
        {
          actor: portalActor,
          ways: ["pickup", "delivery"],
          prepMinutes: 20,
          hours: [{ weekday: 1, opens: "09:00", closes: "18:00" }],
          idempotencyKey: key,
        },
        {
          actor: portalActor,
          ways: ["customer_place"],
          travelRadiusM: 15_000,
          hours: [{ weekday: 2, opens: "08:00", closes: "23:59" }],
          idempotencyKey: key,
        },
      ],
      invalid: [
        { actor: portalActor, ways: [], hours: setupView.hours, idempotencyKey: key },
        {
          actor: portalActor,
          ways: ["pickup", "pickup"],
          hours: setupView.hours,
          idempotencyKey: key,
        },
        { actor: portalActor, ways: ["pickup"], hours: [], idempotencyKey: key },
        { actor: portalActor, ways: ["pickup"], hours: setupView.hours },
        {
          actor: portalActor,
          vendorId: sample.vendorId,
          ways: ["pickup"],
          hours: setupView.hours,
          idempotencyKey: key,
        },
        {
          actor: portalActor,
          ways: ["customer_place"],
          travelRadiusM: 200_000,
          hours: setupView.hours,
          idempotencyKey: key,
        },
      ],
    },
    output: { valid: [setupView], invalid: [{ ...setupView, hours: undefined }] },
  },
};
