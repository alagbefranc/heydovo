import { z } from "zod";

import { Fulfilment } from "../common/domain";
import {
  Ack,
  Address,
  ApprovalId,
  Bsuid,
  Cents,
  E164,
  IdempotencyKey,
  IsoUtc,
  Locale,
  page,
  PageRequest,
  text,
  Uuid,
} from "../common/primitives";
import { defineMethods, viaLink } from "./define";

/**
 * user-service: customer accounts, addresses, consent, onboarding progress and privacy requests
 * (services/user-service/CLAUDE.md; docs/ALGORITHMS.md §10, §22). It never stores a PIN or
 * payment data, and never shares a phone number with a vendor.
 */

export const UserStatus = z.enum(["pending", "active", "suspended", "closed"]).meta({
  id: "UserStatus",
});

/** The onboarding state machine of docs/ALGORITHMS.md §10. */
export const OnboardingStep = z
  .enum([
    "NEW",
    "LANGUAGE",
    "NAME",
    "ADDRESS",
    "SETUP_LINK_SENT",
    "VERIFIED",
    "WALLET_OFFERED",
    "ACTIVE",
  ])
  .meta({ id: "OnboardingStep" });

export const ConsentKind = z.enum(["terms", "privacy", "marketing_casl"]).meta({
  id: "ConsentKind",
});

export const ConsentMethod = z.enum(["chat", "web"]).meta({ id: "ConsentMethod" });

/** What a privacy request asks for (Law 25, PIPEDA). */
export const PrivacyRequestKind = z
  .enum(["access", "correct", "delete", "portability"])
  .meta({ id: "PrivacyRequestKind" });

export const PrivacyRequestStatus = z
  .enum(["open", "in_progress", "completed", "rejected"])
  .meta({ id: "PrivacyRequestStatus" });

/** How a closed account's personal data is handled (docs/ALGORITHMS.md §22). */
export const UserCloseMode = z.enum(["delete", "anonymise"]).meta({ id: "UserCloseMode" });

/** The profile fields a `user.updated` event can name. */
export const UserProfileField = z
  .enum(["firstName", "language", "fulfilmentDefault", "addresses", "defaultAddress", "status"])
  .meta({ id: "UserProfileField" });

/** What the agent and other services see of a user. Never a PIN, never payment data. */
export const UserProfile = z
  .object({
    userId: Uuid,
    /** Absent only for a pending WhatsApp user known by BSUID who has not verified a phone yet. */
    phoneE164: E164.optional(),
    firstName: text(60).optional(),
    language: Locale,
    status: UserStatus,
    onboardingStep: OnboardingStep,
    verifiedAt: IsoUtc.optional(),
    /** Set while auth-security reports a Frozen block: address and profile changes are refused. */
    frozen: z.boolean(),
    fulfilmentDefault: Fulfilment.optional(),
  })
  .meta({ id: "UserProfile" });

export const SavedAddress = z
  .object({
    addressId: Uuid,
    label: text(40).optional(),
    /** As geocoded: `point` is always present on a saved address. */
    address: Address,
    isDefault: z.boolean(),
  })
  .meta({ id: "SavedAddress" });

/** What onboarding has collected so far (`onboarding_progress.data`). */
const OnboardingData = z.strictObject({
  language: Locale.optional(),
  firstName: text(60).optional(),
  addressId: Uuid.optional(),
});

const PrivacyRequest = z.object({
  requestId: Uuid,
  kind: PrivacyRequestKind,
  status: PrivacyRequestStatus,
  dueAt: IsoUtc,
});

export const userServiceMethods = defineMethods("user-service", {
  getByPhone: {
    kind: "read",
    callers: ["agent-orchestrator", "messaging-gateway", "auth-security-service"],
    input: z.strictObject({ phoneE164: E164 }),
    output: UserProfile,
    errors: ["NOT_FOUND"],
    shape: "mixed",
    note: "An unknown number is NOT_FOUND; the agent then calls createPending.",
  },

  getByBsuid: {
    kind: "read",
    callers: ["agent-orchestrator", "messaging-gateway", "auth-security-service"],
    input: z.strictObject({ bsuid: Bsuid }),
    output: UserProfile,
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "A BSUID that is not linked yet is NOT_FOUND (auth-security answers `unavailable` for it, §15).",
  },

  getById: {
    kind: "read",
    callers: [
      "agent-orchestrator",
      "auth-security-service",
      "notification-service",
      "mcp-connector-service",
      "admin-service",
    ],
    input: z.strictObject({ userId: Uuid }),
    output: UserProfile,
    errors: ["NOT_FOUND"],
    shape: "designed",
  },

  createPending: {
    kind: "write",
    callers: ["agent-orchestrator"],
    input: z
      .strictObject({
        phoneE164: E164.optional(),
        bsuid: Bsuid.optional(),
        language: Locale.optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine((input) => (input.phoneE164 === undefined) !== (input.bsuid === undefined), {
        message: "Give exactly one of phoneE164 or bsuid",
        path: ["phoneE164"],
      }),
    /** `created` is false when the number or BSUID already had a user: that user is returned. */
    output: z.object({ user: UserProfile, created: z.boolean() }),
    errors: ["VALIDATION_FAILED"],
    shape: "designed",
  },

  updateProfile: {
    kind: "write",
    callers: ["agent-orchestrator"],
    input: z
      .strictObject({
        userId: Uuid,
        firstName: text(60).optional(),
        language: Locale.optional(),
        fulfilmentDefault: Fulfilment.optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine(
        (input) =>
          input.firstName !== undefined ||
          input.language !== undefined ||
          input.fulfilmentDefault !== undefined,
        { message: "Change at least one field", path: ["firstName"] },
      ),
    output: UserProfile,
    errors: ["NOT_FOUND", "ACCOUNT_FROZEN"],
    shape: "designed",
    note: "quiet_hours is left out until a flow needs it.",
  },

  addAddress: {
    kind: "write",
    callers: ["agent-orchestrator"],
    input: z.strictObject({
      userId: Uuid,
      address: Address,
      label: text(40).optional(),
      makeDefault: z.boolean().default(false),
      idempotencyKey: IdempotencyKey,
    }),
    output: SavedAddress,
    errors: ["NOT_SERVED", "VALIDATION_FAILED", "NOT_FOUND", "ACCOUNT_FROZEN"],
    shape: "mixed",
    note: "Geocodes and checks the served area (documented). [CONFIRM] geocoding provider. Open question: the agent confirms the address with the user; is that before this call (a separate geocode step) or after (this returns the geocoded address to confirm)? Designed as after. NOT_SERVED also puts the user on the waitlist.",
  },

  listAddresses: {
    kind: "read",
    callers: ["agent-orchestrator", "order-booking-service", "mcp-connector-service"],
    input: z.strictObject({ userId: Uuid, page: PageRequest.prefault({}) }),
    output: page(SavedAddress),
    errors: ["NOT_FOUND"],
    shape: "designed",
  },

  setDefaultAddress: {
    kind: "write",
    callers: ["agent-orchestrator"],
    input: z.strictObject({ userId: Uuid, addressId: Uuid, idempotencyKey: IdempotencyKey }),
    output: Ack,
    errors: ["NOT_FOUND", "ACCOUNT_FROZEN"],
    shape: "designed",
  },

  recordConsent: {
    kind: "write",
    callers: ["agent-orchestrator"],
    // The setup page records terms, privacy and the (unticked) CASL choice: api-gateway resolves the
    // `setup` link and supplies the user and `method: "web"`.
    web: viaLink(["setup"], { supplied: ["userId", "method"] }),
    input: z.strictObject({
      userId: Uuid,
      kind: ConsentKind,
      granted: z.boolean(),
      /** The version of the document consented to, for example "2026-11-01". */
      version: text(20),
      method: ConsentMethod,
      source: text(60).optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ consentId: Uuid, at: IsoUtc }),
    errors: ["NOT_FOUND", "VALIDATION_FAILED"],
    shape: "designed",
    note: "Web-facing for the setup page (secure-pages: terms, privacy, marketing choice). Confirm that the page records consent here rather than through auth-security.",
  },

  getOnboarding: {
    kind: "read",
    callers: ["agent-orchestrator"],
    input: z.strictObject({ userId: Uuid }),
    output: z.object({
      userId: Uuid,
      step: OnboardingStep,
      data: OnboardingData,
      reminderSentAt: IsoUtc.optional(),
      updatedAt: IsoUtc,
    }),
    errors: ["NOT_FOUND"],
    shape: "designed",
  },

  setOnboardingStep: {
    kind: "write",
    callers: ["agent-orchestrator"],
    input: z.strictObject({
      userId: Uuid,
      step: OnboardingStep,
      data: OnboardingData.optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ step: OnboardingStep, updatedAt: IsoUtc }),
    errors: ["NOT_FOUND", "INVALID_TRANSITION"],
    shape: "designed",
    note: "VERIFIED is reached only from events (auth.phone_verified + consents + pin.set); a call that asks for VERIFIED is INVALID_TRANSITION.",
  },

  exportData: {
    kind: "write",
    callers: ["admin-service"],
    // A privacy request needs an OTP on the link (AUTH.md §2 step-up).
    web: viaLink(["privacy"], { stepUp: "otp", supplied: ["userId"] }),
    input: z.strictObject({
      userId: Uuid,
      kind: z.enum(["access", "portability"]),
      idempotencyKey: IdempotencyKey,
    }),
    /** Opens a privacy request; the export is answered within 30 days (§22). */
    output: PrivacyRequest,
    errors: ["NOT_FOUND", "CONFLICT"],
    shape: "designed",
    note: "Open question: how the export reaches the user (a `privacy` link to download it, or email) is not documented. `correct` requests have no method of their own: profile and address changes, or staff [CONFIRM].",
  },

  closeAccount: {
    kind: "write",
    callers: ["admin-service"],
    // The owner's request from the privacy page: api-gateway calls it only when the link was confirmed
    // with an OTP (D-021, AUTH.md §2) and supplies the verified user. No token travels on.
    web: viaLink(["privacy"], { stepUp: "otp", supplied: ["userId"] }),
    input: z.strictObject({
      userId: Uuid,
      mode: UserCloseMode,
      /** A staff decision (from admin-service): one or two staff approvals for `close_wallet`. */
      approvalIds: z.array(ApprovalId).min(1).max(2).optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({
      closedAt: IsoUtc,
      refundedCents: Cents,
      remainderCents: Cents,
      /** The 30-day deadline for every service's `privacy.erasure_completed` (§22). */
      erasureDueAt: IsoUtc,
    }),
    errors: ["OPEN_ORDERS", "OPEN_HOLDS", "APPROVAL_INVALID", "OTP_REQUIRED", "NOT_FOUND"],
    sensitive: ["approvalIds"],
    shape: "mixed",
    note: "user-service then calls wallet.closeWallet for the same user, passing on the staff approvals for a staff closing (the owner's own closing needs the privacy-page OTP step-up, else OTP_REQUIRED). [CONFIRM] who chooses `mode` (a deletion request or a closed account) and what each mode means per service.",
  },
});
