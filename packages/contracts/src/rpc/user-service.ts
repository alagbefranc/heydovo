import { z } from "zod";

import { Fulfilment } from "../common/domain";
import {
  Ack,
  Address,
  ApprovalId,
  Bsuid,
  Cents,
  E164,
  EmailAddress,
  IdempotencyKey,
  IsoUtc,
  Locale,
  page,
  PageRequest,
  Point,
  text,
  Uuid,
} from "../common/primitives";
import { atMcpDoor, defineMethods, viaLink } from "./define";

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
    /** Going (D-156): replaced by VAULT_OFFERED once user-service and its table have moved. */
    "WALLET_OFFERED",
    /** The optional "save a card to your Vault" offer the customer can skip (D-091 item 3, D-156). */
    "VAULT_OFFERED",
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

/**
 * The entrypoint auth-security binds for the person's email address (D-095 item 1); no other Worker
 * may (infra/bindings/allow-list.json). auth-security's `getById` goes through it too.
 */
export const USER_SECURITY_ENTRYPOINT = "AuthSecurityProfileApi";

/**
 * The entrypoint notification-service binds to read the address it sends a security email to
 * (D-096 item 8); no other Worker may. The address is never in `UserProfile`, so the conversation
 * model never sees it.
 */
export const USER_NOTIFICATION_ENTRYPOINT = "NotificationEmailApi";

/**
 * The entrypoint agent-orchestrator binds (D-128 item 2) and the only methods on it: the sender's
 * lookup, a pending user, the profile, addresses and onboarding (docs/ALGORITHMS.md §10). No other
 * Worker may bind it (infra/bindings/allow-list.json); built by composition, never by extending a
 * class that holds other callers' methods. recordConsent stays on the setup page (SecurePagesApi).
 */
export const USER_AGENT_ENTRYPOINT = {
  name: "AgentApi",
  boundBy: ["agent-orchestrator"],
  methods: [
    "getByPhone",
    "getByBsuid",
    "createPending",
    "updateProfile",
    "addAddress",
    "listAddresses",
    "setDefaultAddress",
    "getOnboarding",
    "setOnboardingStep",
  ],
} as const;

/**
 * The entrypoint order-booking-service binds (D-131 item 1, D-133) and its methods: the customer's
 * first name and phone for the courier and the summary (D-128 item 1, D-129), and the one address
 * chosen for the order. No other Worker may bind it (infra/bindings/allow-list.json); built by
 * composition.
 */
export const USER_ORDER_BOOKING_ENTRYPOINT = {
  name: "OrderBookingApi",
  boundBy: ["order-booking-service"],
  methods: ["getCourierContact", "getDeliveryAddress"],
} as const;

/**
 * The entrypoint messaging-gateway binds (D-119 item 2) and the only method on it: the number whose
 * messages to erase after `user.closed`. No other Worker may bind it
 * (infra/bindings/allow-list.json): it answers a closed account's phone number.
 */
export const USER_MESSAGING_ENTRYPOINT = {
  name: "MessagingErasureApi",
  boundBy: ["messaging-gateway"],
  methods: ["getErasureTarget"],
} as const;

/**
 * Which of the person's addresses: the confirmed one, the pending one being confirmed, or the
 * previous confirmed one a change replaced, kept until auth-security drops it (D-099 item 1,
 * D-100 item 2).
 */
export const SecurityEmailWhich = z
  .enum(["confirmed", "pending", "previous"])
  .meta({ id: "SecurityEmailWhich" });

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
    // order-booking reads only getCourierContact and getDeliveryAddress (D-131 item 1, D-133).
    callers: [
      "agent-orchestrator",
      "auth-security-service",
      "notification-service",
      "admin-service",
    ],
    input: z.strictObject({ userId: Uuid }),
    output: UserProfile,
    errors: ["NOT_FOUND"],
    shape: "designed",
  },

  getErasureTarget: {
    kind: "read",
    callers: ["messaging-gateway"],
    input: z.strictObject({ userId: Uuid }),
    /** Absent: the account had no number, or messaging-gateway has already answered for it. */
    output: z.object({ phoneE164: E164.optional() }),
    sensitiveOutput: ["phoneE164"],
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "D-119 items 1, 2 and 4 (added after v1). On the `MessagingErasureApi` entrypoint only messaging-gateway binds (USER_MESSAGING_ENTRYPOINT). The number a closed account's open delete request still holds, so messaging-gateway, which keeps messages by number, can erase its part on `user.closed`. user-service drops it once messaging-gateway's `privacy.erasure_completed` is recorded; it is never in an event. NOT_FOUND with no open delete request.",
  },

  getCourierContact: {
    kind: "read",
    callers: ["order-booking-service"],
    input: z.strictObject({ userId: Uuid }),
    /** Only what the courier needs (D-131 item 1); read fresh for each booking, kept nowhere. */
    output: z.object({ firstName: text(60).optional(), phoneE164: E164 }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "D-131 item 1 (added after v1). On the `OrderBookingApi` entrypoint only order-booking binds (USER_ORDER_BOOKING_ENTRYPOINT). `firstName` is absent when the profile has none or a blank one (D-129: order-booking asks for it, never invents it). NOT_FOUND for an unknown or closed user, or one with no phone yet (a WhatsApp user known only by BSUID; settled by D-133). A pending, suspended or Frozen user is answered: blocking orders is not this method's job.",
  },

  getDeliveryAddress: {
    kind: "read",
    callers: ["order-booking-service"],
    input: z.strictObject({ userId: Uuid, addressId: Uuid }),
    /** The one address chosen for the order, as geocoded: `point` is always present. */
    output: Address.extend({ point: Point }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "D-133 (added after v1). On the `OrderBookingApi` entrypoint only order-booking binds (USER_ORDER_BOOKING_ENTRYPOINT): order-booking reads only the address chosen for the order, never the list. NOT_FOUND for an unknown or closed user, or an address that is not that user's or no longer exists.",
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
    callers: ["agent-orchestrator"],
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

  /**
   * Keeps an address the person gave as **pending** (D-095 item 1, D-096 item 7): the setup or factor
   * page sends it to auth-security, which keeps only its keyed hash (as the email factor
   * `pendingId`) and passes the address here. A confirmed address is never replaced by this: it,
   * and its hash in auth-security, keep working until `confirmEmailAddress` swaps the pending one
   * in. A newer pending address replaces an older pending one.
   */
  saveEmailAddress: {
    kind: "write",
    callers: ["auth-security-service"],
    input: z.strictObject({
      userId: Uuid,
      /** auth-security's email factor this address is for; `confirmEmailAddress` names it again. */
      pendingId: Uuid,
      email: EmailAddress,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ saved: z.literal(true) }),
    errors: ["NOT_FOUND"],
    sensitive: ["email"],
    shape: "designed",
    note: "On the `AuthSecurityProfileApi` entrypoint only auth-security binds (USER_SECURITY_ENTRYPOINT). A retry with the same key saves nothing new and answers the same. Built at user-service's own step (D-095, D-096 Status); auth-security calls it through a binding its tests fake.",
  },

  /**
   * Swaps the pending address in as the confirmed one, once its confirm link is used (D-096 item
   * 7); the old confirmed address is kept as the previous one until auth-security drops it with
   * `removeEmailAddress`, never on a clock (D-099 item 1, D-100 item 2: it still counts in
   * auth-security, and gets its codes, until the new one counts). NOT_FOUND when no pending
   * address of that `pendingId` is held (a newer one replaced it, or it was already swapped):
   * nothing changes then.
   */
  confirmEmailAddress: {
    kind: "write",
    callers: ["auth-security-service"],
    input: z.strictObject({ userId: Uuid, pendingId: Uuid, idempotencyKey: IdempotencyKey }),
    output: z.object({ confirmed: z.literal(true) }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "On `AuthSecurityProfileApi` (USER_SECURITY_ENTRYPOINT). A retry with the same key answers the same. Built at user-service's own step.",
  },

  /**
   * Drops security addresses auth-security no longer counts (D-099 item 5, D-100 items 2 and 3).
   * Without `emailId`: every one, confirmed, previous and pending (the email factor removed).
   * With it: only the address saved under that email factor (`pendingId`), whatever its role: a
   * superseded previous one, or a replacement a freeze, undo or cancel cancelled; when that was the
   * confirmed address, the previous one becomes the confirmed address again. A dropped address
   * stays readable 72 hours through `getSecurityEmail` `removed: true`, for the "removed" alert
   * only, then is erased. Answers the same when there is none.
   */
  removeEmailAddress: {
    kind: "write",
    callers: ["auth-security-service"],
    input: z.strictObject({
      userId: Uuid,
      /** auth-security's email factor (the `pendingId` it was saved with); user-service holds no hash key. */
      emailId: Uuid.optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ removed: z.literal(true) }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "On `AuthSecurityProfileApi` (USER_SECURITY_ENTRYPOINT). A retry with the same key answers the same. Built at user-service's own step (D-099 item 5).",
  },

  /**
   * The address notification-service sends a security email to (D-096 item 8): the confirmed one
   * (an emailed code, the email to the old address), or the pending one named by `pendingId` (its
   * confirm message), or the previous one a change replaced (D-099 item 1: notification-service
   * reads `confirmed` and `previous` and sends to the one whose keyed hash is the event's
   * `addressHash`). With `removed: true`, the address that held that role when
   * `removeEmailAddress` dropped it in the last 72 hours, for the "removed" alert only (D-100
   * item 3). notification-service checks its keyed hash against auth-security's before it sends.
   * NOT_FOUND when there is none.
   */
  getSecurityEmail: {
    kind: "read",
    callers: ["notification-service"],
    input: z
      .strictObject({
        userId: Uuid,
        which: SecurityEmailWhich,
        pendingId: Uuid.optional(),
        removed: z.literal(true).optional(),
      })
      .refine((v) => (v.which === "pending") === (v.pendingId !== undefined), {
        message: "A pending address is read by its pendingId, the confirmed one without",
        path: ["pendingId"],
      }),
    output: z.object({ email: EmailAddress }),
    errors: ["NOT_FOUND"],
    sensitiveOutput: ["email"],
    shape: "designed",
    note: "On the `NotificationEmailApi` entrypoint only notification-service binds (USER_NOTIFICATION_ENTRYPOINT). Built at user-service's own step.",
  },
});

/**
 * user-service's entrypoint for Meta Muse (the owner's decisions of 2026-12-23; docs/ALGORITHMS.md
 * §24): a customer's saved addresses and first name, each in the shape of `userServiceMcpMethods`
 * below. Never the profile: it holds the phone number. Bound by mcp-connector-service alone.
 */
export const USER_MCP_ENTRYPOINT = {
  name: "McpApi",
  boundBy: ["mcp-connector-service"],
  methods: ["listAddresses", "addAddress", "getDeliveryAddress", "updateProfile"],
} as const;

/** All that Muse may see of a saved address (the owner's decision of 2026-12-23): label, street, city. */
const AddressSummary = z
  .object({
    addressId: Uuid,
    label: text(40).optional(),
    /**
     * `line1` as the customer gave it, so it can hold a unit typed there. The separate unit line
     * (`line2`), the postal code and the access notes are never sent.
     */
    street: text(120),
    city: text(80),
    isDefault: z.boolean(),
  })
  .meta({ id: "AddressSummary" });

/**
 * The methods as Meta Muse's connector calls them: the same methods and versions, narrowed to what
 * Muse may see. A connector-only shape, outside `RPC`: the plain methods above are unchanged for
 * their callers and do not list the connector.
 */
export const userServiceMcpMethods = defineMethods("user-service", {
  listAddresses: {
    ...atMcpDoor(userServiceMethods.listAddresses),
    output: page(AddressSummary),
  },

  addAddress: {
    ...atMcpDoor(userServiceMethods.addAddress),
    // Muse may add an address, never change the default: no `makeDefault`, no setDefaultAddress.
    input: userServiceMethods.addAddress.input.omit({ makeDefault: true }),
    output: AddressSummary,
    note: "Never changes a customer's default address. A first address is still the default, as for every caller, since there is none to change.",
  },

  getDeliveryAddress: {
    ...atMcpDoor(userServiceMethods.getDeliveryAddress),
    /** What the courier's quote needs: no unit and no access notes. */
    output: Address.omit({ line2: true, notes: true }).extend({ point: Point }),
    note: "The drop-off of the one saved address the customer chose, for `delivery.quote` alone. The connector's code passes it on and never puts it in an answer to Muse, which sees only the label, street and city. order-booking reads the address itself when it prices the draft.",
  },

  updateProfile: {
    ...atMcpDoor(userServiceMethods.updateProfile),
    /** The first name only, and only the first one: a delivery needs it (FIRST_NAME_REQUIRED, D-129). */
    input: z.strictObject({
      userId: Uuid,
      firstName: text(60),
      idempotencyKey: IdempotencyKey,
    }),
    output: Ack,
    errors: [...userServiceMethods.updateProfile.errors, "CONFLICT"],
    note: "Sets the first name only when the profile has none (a blank one counts as none, D-129), decided under the account's row lock. CONFLICT when there is one: nothing changes, and the name is not told. A retry with the same key answers the same.",
  },
});
