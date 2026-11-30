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
};
