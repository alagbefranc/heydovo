import type { userServiceMethods } from "../../../src/rpc/user-service";
import { id, sample } from "../sample";
import type { RpcFixtures } from "../types";

const key = sample.idempotencyKey;
const profile = {
  userId: sample.userId,
  phoneE164: sample.phone,
  firstName: "Ama",
  language: "en",
  status: "active",
  onboardingStep: "ACTIVE",
  verifiedAt: sample.time,
  frozen: false,
} as const;
const pending = {
  userId: sample.userId,
  language: "fr",
  status: "pending",
  onboardingStep: "NEW",
  frozen: false,
} as const;
const geocoded = { ...sample.address, point: sample.point } as const;
const saved = {
  addressId: sample.addressId,
  label: "Home",
  address: geocoded,
  isDefault: true,
} as const;
const privacyRequest = {
  requestId: id(50),
  kind: "access",
  status: "open",
  dueAt: sample.later,
} as const;

export const userServiceRpcFixtures: RpcFixtures<typeof userServiceMethods> = {
  getByPhone: {
    input: {
      valid: [{ phoneE164: sample.phone }],
      invalid: [
        {},
        { phoneE164: "416-555-0121" },
        { phoneE164: sample.phone, userId: sample.userId },
      ],
    },
    output: {
      valid: [profile, pending],
      invalid: [
        { ...profile, status: "deleted" },
        { ...profile, frozen: undefined },
      ],
    },
  },
  getByBsuid: {
    input: {
      valid: [{ bsuid: "CA.1234567890abcdef" }],
      invalid: [{}, { bsuid: "has spaces" }, { bsuid: sample.phone }],
    },
    output: {
      valid: [pending],
      invalid: [{ ...pending, language: "es" }, { userId: sample.userId }],
    },
  },
  getById: {
    input: { valid: [{ userId: sample.userId }], invalid: [{}, { userId: "user-1" }] },
    output: {
      valid: [profile],
      invalid: [
        { ...profile, phoneE164: "4165550121" },
        { ...profile, onboardingStep: "DONE" },
      ],
    },
  },
  getErasureTarget: {
    input: {
      valid: [{ userId: sample.userId }],
      invalid: [{}, { userId: "user-1" }, { userId: sample.userId, phoneE164: sample.phone }],
    },
    output: {
      // No number: an account that had none, or one messaging-gateway has already answered for.
      valid: [{ phoneE164: sample.phone }, {}],
      invalid: [{ phoneE164: "4165550121" }, { phoneE164: null }],
    },
  },
  getCourierContact: {
    input: {
      valid: [{ userId: sample.userId }],
      invalid: [{}, { userId: "user-1" }, { userId: sample.userId, phoneE164: sample.phone }],
    },
    output: {
      valid: [{ firstName: "Ama", phoneE164: sample.phone }, { phoneE164: sample.phone }],
      invalid: [{ firstName: "Ama" }, { firstName: "Ama", phoneE164: "4165550121" }],
    },
  },
  getDeliveryAddress: {
    input: {
      valid: [{ userId: sample.userId, addressId: sample.addressId }],
      invalid: [{ userId: sample.userId }, { userId: sample.userId, addressId: "a-1" }],
    },
    output: {
      valid: [geocoded],
      invalid: [sample.address, { ...geocoded, line1: undefined }],
    },
  },
  createPending: {
    input: {
      valid: [
        { phoneE164: sample.phone, idempotencyKey: key },
        { bsuid: "CA.1234567890abcdef", language: "fr", idempotencyKey: key },
      ],
      invalid: [
        { phoneE164: sample.phone },
        { idempotencyKey: key },
        { phoneE164: sample.phone, bsuid: "CA.1234567890abcdef", idempotencyKey: key },
      ],
    },
    output: {
      valid: [
        { user: pending, created: true },
        { user: profile, created: false },
      ],
      invalid: [{ user: pending }, { created: true }],
    },
  },
  updateProfile: {
    input: {
      valid: [
        { userId: sample.userId, language: "fr", idempotencyKey: key },
        {
          userId: sample.userId,
          firstName: "Kofi",
          fulfilmentDefault: "pickup",
          idempotencyKey: key,
        },
      ],
      invalid: [
        { userId: sample.userId, idempotencyKey: key },
        { userId: sample.userId, language: "fr" },
        { userId: sample.userId, firstName: "", idempotencyKey: key },
        { userId: sample.userId, phoneE164: sample.phone, idempotencyKey: key },
      ],
    },
    output: { valid: [profile], invalid: [{ ...profile, fulfilmentDefault: "drone" }, {}] },
  },
  addAddress: {
    input: {
      valid: [
        { userId: sample.userId, address: sample.address, idempotencyKey: key },
        {
          userId: sample.userId,
          address: geocoded,
          label: "Work",
          makeDefault: true,
          idempotencyKey: key,
        },
      ],
      invalid: [
        { userId: sample.userId, address: sample.address },
        {
          userId: sample.userId,
          address: { ...sample.address, postalCode: "12345" },
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          address: { ...sample.address, country: "US" },
          idempotencyKey: key,
        },
      ],
    },
    output: {
      valid: [saved, { ...saved, label: undefined, isDefault: false }],
      invalid: [
        { ...saved, addressId: "a1" },
        { ...saved, isDefault: undefined },
      ],
    },
  },
  listAddresses: {
    input: {
      valid: [{ userId: sample.userId }, { userId: sample.userId, page: { limit: 10 } }],
      invalid: [{}, { userId: sample.userId, page: { limit: 0 } }],
    },
    output: {
      valid: [{ items: [saved] }, { items: [], nextCursor: "c2" }],
      invalid: [{ items: [{ ...saved, address: { line1: "88 Queen St E" } }] }, {}],
    },
  },
  setDefaultAddress: {
    input: {
      valid: [{ userId: sample.userId, addressId: sample.addressId, idempotencyKey: key }],
      invalid: [
        { userId: sample.userId, addressId: sample.addressId },
        { userId: sample.userId, idempotencyKey: key },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{ ok: false }, {}] },
  },
  recordConsent: {
    input: {
      valid: [
        {
          userId: sample.userId,
          kind: "terms",
          granted: true,
          version: "2026-11-01",
          method: "web",
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          kind: "marketing_casl",
          granted: false,
          version: "2026-11-01",
          method: "chat",
          source: "onboarding",
          idempotencyKey: key,
        },
      ],
      invalid: [
        {
          userId: sample.userId,
          kind: "cookies",
          granted: true,
          version: "1",
          method: "web",
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          kind: "terms",
          granted: "yes",
          version: "1",
          method: "web",
          idempotencyKey: key,
        },
        { userId: sample.userId, kind: "terms", granted: true, version: "1", method: "web" },
      ],
    },
    output: {
      valid: [{ consentId: id(51), at: sample.time }],
      invalid: [{ consentId: id(51) }, { consentId: id(51), at: "2026-11-29T10:42:00-05:00" }],
    },
  },
  getOnboarding: {
    input: { valid: [{ userId: sample.userId }], invalid: [{}, { userId: sample.phone }] },
    output: {
      valid: [
        { userId: sample.userId, step: "NAME", data: { language: "en" }, updatedAt: sample.time },
      ],
      invalid: [
        { userId: sample.userId, step: "PIN", data: {}, updatedAt: sample.time },
        { userId: sample.userId, step: "NAME", data: { pin: "1234" }, updatedAt: sample.time },
      ],
    },
  },
  setOnboardingStep: {
    input: {
      valid: [
        {
          userId: sample.userId,
          step: "ADDRESS",
          data: { firstName: "Ama" },
          idempotencyKey: key,
        },
      ],
      invalid: [
        { userId: sample.userId, step: "ADDRESS" },
        { userId: sample.userId, step: "address", idempotencyKey: key },
        { userId: sample.userId, step: "NAME", data: { email: "a@b.c" }, idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ step: "ADDRESS", updatedAt: sample.time }],
      invalid: [{ step: "ADDRESS" }, { step: "OTHER", updatedAt: sample.time }],
    },
  },
  exportData: {
    input: {
      valid: [
        { userId: sample.userId, kind: "access", idempotencyKey: key },
        { userId: sample.userId, kind: "portability", idempotencyKey: key },
      ],
      invalid: [
        { userId: sample.userId, kind: "delete", idempotencyKey: key },
        { userId: sample.userId, kind: "access" },
      ],
    },
    output: {
      valid: [privacyRequest],
      invalid: [
        { ...privacyRequest, status: "lost" },
        { ...privacyRequest, dueAt: undefined },
      ],
    },
  },
  closeAccount: {
    input: {
      valid: [
        { userId: sample.userId, mode: "delete", idempotencyKey: sample.idempotencyKey },
        {
          userId: sample.userId,
          mode: "anonymise",
          approvalIds: [sample.approvalId],
          idempotencyKey: sample.idempotencyKey,
        },
      ],
      invalid: [
        {
          userId: sample.userId,
          mode: "delete",
          proof: { kind: "link", linkToken: sample.linkToken },
          idempotencyKey: sample.idempotencyKey,
        },
        { userId: sample.userId, mode: "shred", idempotencyKey: sample.idempotencyKey },
        { userId: sample.userId, mode: "delete" },
      ],
    },
    output: {
      valid: [
        {
          closedAt: sample.time,
          refundedCents: 1500,
          remainderCents: 0,
          erasureDueAt: sample.later,
        },
      ],
      invalid: [
        { closedAt: sample.time, refundedCents: -1, remainderCents: 0, erasureDueAt: sample.later },
        { closedAt: sample.time, refundedCents: 0, remainderCents: 0 },
      ],
    },
  },
  saveEmailAddress: {
    input: {
      valid: [
        {
          userId: sample.userId,
          pendingId: sample.userId,
          email: "person@example.com",
          idempotencyKey: "email-save-1",
        },
        {
          userId: sample.userId,
          pendingId: sample.userId,
          email: "Prénom.Nom@exemple.ca",
          idempotencyKey: "email-save-2",
        },
      ],
      invalid: [
        {},
        ...[
          "not an address",
          "person@",
          `${"a".repeat(250)}@x.ca`,
          "per\u0000son@example.com",
          "person@exam\u007fple.com",
          "<person@example.com>",
          '"person"@example.com',
          "person@example.com,other@example.com",
          "person@example.com;other@example.com",
          "per\nson@example.com",
        ].map((email) => ({
          userId: sample.userId,
          pendingId: sample.userId,
          email,
          idempotencyKey: "email-save-1",
        })),
        // Only the address: its hash stays with auth-security (D-095 item 1).
        {
          userId: sample.userId,
          pendingId: sample.userId,
          email: "person@example.com",
          addressHash: "ab".repeat(32),
          idempotencyKey: "email-save-1",
        },
        // A pending address names the factor it is for (D-096 item 7).
        { userId: sample.userId, email: "person@example.com", idempotencyKey: "email-save-1" },
      ],
    },
    output: { valid: [{ saved: true }], invalid: [{}, { saved: false }] },
  },
  confirmEmailAddress: {
    input: {
      valid: [
        { userId: sample.userId, pendingId: sample.userId, idempotencyKey: "email-confirm-1" },
      ],
      invalid: [
        {},
        { userId: sample.userId, idempotencyKey: "email-confirm-1" },
        // Never the address: the pending one is swapped in by its id.
        {
          userId: sample.userId,
          pendingId: sample.userId,
          email: "person@example.com",
          idempotencyKey: "email-confirm-1",
        },
      ],
    },
    output: { valid: [{ confirmed: true }], invalid: [{}, { confirmed: false }] },
  },
  removeEmailAddress: {
    input: {
      valid: [
        { userId: sample.userId, idempotencyKey: "email-remove-1" },
        // One address, by the email factor it was saved under (D-100 item 2).
        { userId: sample.userId, emailId: sample.userId, idempotencyKey: "email-remove-2" },
      ],
      invalid: [
        {},
        { userId: sample.userId },
        // Never the address: auth-security removes the person's security email by its user.
        { userId: sample.userId, email: "person@example.com", idempotencyKey: "email-remove-1" },
      ],
    },
    output: { valid: [{ removed: true }], invalid: [{}, { removed: false }] },
  },
  getSecurityEmail: {
    input: {
      valid: [
        { userId: sample.userId, which: "confirmed" },
        // The address a change replaced, kept 72 hours (D-099 item 1).
        { userId: sample.userId, which: "previous" },
        // A dropped address, for the "removed" alert only (D-100 item 3).
        { userId: sample.userId, which: "confirmed", removed: true },
        { userId: sample.userId, which: "pending", pendingId: sample.userId },
      ],
      invalid: [
        {},
        { userId: sample.userId },
        { userId: sample.userId, which: "other" },
        { userId: sample.userId, which: "confirmed", removed: false },
        // A pending address is read only by the factor it is for.
        { userId: sample.userId, which: "pending" },
        { userId: sample.userId, which: "confirmed", pendingId: sample.userId },
      ],
    },
    output: {
      valid: [{ email: "person@example.com" }],
      invalid: [{}, { email: "not an address" }, { email: "<person@example.com>" }],
    },
  },
};
