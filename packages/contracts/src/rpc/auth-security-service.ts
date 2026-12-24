import { z } from "zod";

import {
  BlockKind,
  LinkPurpose,
  OtpPurpose,
  RefType,
  StaffApprovalAction,
  StaffRole,
  VAULT_CARD_ACTIONS,
  VaultAction,
  VendorActionKind,
  VendorActor,
  VendorStaffRole,
  VendorStatus,
} from "../common/domain";
import {
  Ack,
  ActionCode,
  ApprovalId,
  AuthUserId,
  Bsuid,
  ButtonToken,
  Cents,
  E164,
  EmailAddress,
  HttpsUrl,
  IdempotencyKey,
  looksLikeWebAddress,
  IsoUtc,
  LinkToken,
  Locale,
  OneTimeSecret,
  OrderRef,
  OtpCode,
  Pin,
  PositiveCents,
  SessionJwt,
  SummaryHash,
  text,
  Uuid,
} from "../common/primitives";
import type { ServiceName } from "../common/services";
import { ClientUnlinkReason } from "../events/mcp-connector-service";
import { defineMethods, viaLink, viaStaffSession, viaVendorSession } from "./define";
import { McpScope } from "./mcp-connector-service";

/**
 * auth-security-service: OTP, PIN, secure links, approvals, action codes, blocks and session
 * checks (docs/ALGORITHMS.md §7–9, §15, §17, §18, §20, §24). `callers` is the allowed-caller table
 * of services/auth-security-service/CLAUDE.md: one entrypoint per caller, checked in CI.
 *
 * Link tokens reach only this service: api-gateway sends a page's token here to resolve it, then
 * calls other services with the verified user and the ref bound to the link (D-021). Turnstile is
 * verified by api-gateway on every secure-page route (`WebRoute.turnstile`).
 */

/** Which link purposes each caller may create. A caller asking for another purpose is refused. */
export const SECURE_LINK_PURPOSES_BY_CALLER: Partial<Record<ServiceName, readonly LinkPurpose[]>> =
  {
    // `final_price` and `late_cancel` (D-166 items 17, 18): the booking pages, order-booking's own.
    "order-booking-service": ["pin_approve", "track", "final_price", "late_cancel"],
    // `vault` (D-156 item 2): the wallet mints it when agent-orchestrator asks (`createVaultLink`).
    "wallet-payments-service": ["topup", "pay_link", "vault"],
    // `pin_reset`: "I forgot my PIN" and the change-PIN link after a typed PIN (D-075, D-128 item 2).
    "agent-orchestrator": [
      "setup",
      "privacy",
      "not_me",
      "clients",
      "unfreeze",
      "factor",
      "pin_reset",
    ],
    "notification-service": ["not_me", "factor_cancel", "factor_undo"],
    "mcp-connector-service": ["muse_link"],
  };

/**
 * How long the booking pages' links live, in minutes (D-166 items 17, 18). The final price waits
 * at most 24 hours for an answer (items 19, 21), so its page lives as long; order-booking ends the
 * wait sooner at D-165's hold deadline, after which the page's answer is INVALID_TRANSITION. A
 * cancellation is decided at once: 30 minutes, as `pay_link` and `privacy` (D-087 item 4).
 * Constants, not settings: `linkTtl` has no key for them (a settings contract change).
 */
export const BOOKING_LINK_MINUTES = { final_price: 24 * 60, late_cancel: 30 } as const;

/** Link purposes bound like `pin_approve`: to a ref, an amount and a summary hash. */
const BOUND_PURPOSES: readonly LinkPurpose[] = ["pin_approve", "final_price", "late_cancel"];

/** The booking pages' purposes: bound to a booking only (D-169 L4). */
const BOOKING_PURPOSES: readonly LinkPurpose[] = ["final_price", "late_cancel"];

/**
 * A bound link names its ref and summary hash; its amount too, except a `final_price` link whose
 * price is not higher than the amount approved: then there is no extra and nothing for the PIN to
 * approve, so it has none (D-169 M1). The booking pages' links are a booking's only.
 */
function boundAsItsPurpose(input: {
  purpose: LinkPurpose;
  refType?: string | undefined;
  refId?: string | undefined;
  amountCents?: number | undefined;
  summaryHash?: string | undefined;
}): boolean {
  if (!BOUND_PURPOSES.includes(input.purpose)) return true;
  if (input.refType === undefined || input.refId === undefined) return false;
  if (input.summaryHash === undefined) return false;
  if (BOOKING_PURPOSES.includes(input.purpose) && input.refType !== "booking") return false;
  return input.purpose === "final_price" || input.amountCents !== undefined;
}

/**
 * auth-security's entrypoint for agent-orchestrator (D-128 item 2): only these methods, and
 * `createSecureLink` only for these purposes, a subset of the agent's entry above (`privacy` and
 * `clients` stay designed, on no entrypoint, until a step needs them). Nothing on it takes a
 * payment, approves one or opens the Vault. Bound by agent-orchestrator alone
 * (infra/bindings/allow-list.json); built by composition, never by extending another entrypoint.
 */
export const AUTH_AGENT_ENTRYPOINT = {
  name: "AgentApi",
  boundBy: ["agent-orchestrator"],
  methods: [
    "createSecureLink",
    "getCommandPolicy",
    "recordCommandSignal",
    "issueActionCode",
    "verifyActionCode",
  ],
  linkPurposes: ["setup", "pin_reset", "not_me", "unfreeze", "factor"],
} as const satisfies {
  name: string;
  boundBy: readonly ServiceName[];
  methods: readonly string[];
  linkPurposes: readonly LinkPurpose[];
};

/**
 * auth-security's entrypoint for Meta Muse's connector (the owner's decision of 2026-12-23;
 * docs/ALGORITHMS.md §24): linking a customer, whether a link still works, ending one, and the
 * check of digits typed to Muse (§15, §23). It takes no PIN and no link token, and makes no link but
 * `startClientLink`'s own page. Not built yet; to be bound by mcp-connector-service alone. The
 * connector is also still a `createSecureLink` caller for `muse_link`
 * (SECURE_LINK_PURPOSES_BY_CALLER), from before this entrypoint and on none: that goes when
 * `startClientLink` is built.
 */
export const AUTH_MCP_ENTRYPOINT = {
  name: "McpApi",
  boundBy: ["mcp-connector-service"],
  methods: [
    "startClientLink",
    "redeemClientLink",
    "getClientAccess",
    "endClientLink",
    "checkSecretExposure",
  ],
} as const satisfies {
  name: string;
  boundBy: readonly ServiceName[];
  methods: readonly string[];
};

/**
 * Which vendor action link each caller may create (D-081 C10): order-booking the ready link (when
 * the vendor says the order is ready or when the alert goes out, never at acceptance),
 * vendor-service the pause link (a pause has no order).
 */
export const VENDOR_ACTION_LINKS_BY_CALLER: Partial<
  Record<ServiceName, readonly ("ready" | "pause")[]>
> = {
  "order-booking-service": ["ready"],
  "vendor-service": ["pause"],
  // The ready link in the "accepted, tell me when it's ready" text after an accept (step 17, D-125).
  "notification-service": ["ready"],
};

/** The two vendor actions confirmed by a one-tap link (D-074 item 2, docs/ALGORITHMS.md §14). */
export const VendorLinkAction = z.enum(["ready", "pause"]).meta({ id: "VendorLinkAction" });

/** Exactly one of an E.164 number or a WhatsApp BSUID. */
export const Sender = z
  .union([z.strictObject({ e164: E164 }), z.strictObject({ bsuid: Bsuid })])
  .meta({ id: "Sender" });

/** The answer per candidate (§15). A failed comparison is `unavailable`, never `none`. */
export const ExposureResult = z
  .enum(["pin", "otp", "none", "unavailable"])
  .meta({ id: "ExposureResult" });

export const ReverifyReason = z
  .enum(["inactivity", "secret_exposed", "risk_signal", "staff_request"])
  .meta({ id: "ReverifyReason" });

/** `accept` resets the run of declines: "three declines in a row" means none accepted between (D-090). */
export const CommandSignalKind = z
  .enum(["plain_decline", "unknown_ref", "accept"])
  .meta({ id: "CommandSignalKind" });

/** What a staff approval is bound to (§20). */
export const ApprovalRefType = z
  .enum(["order", "booking", "block", "chargeback", "user"])
  .meta({ id: "ApprovalRefType" });

const StaffApprovalBound = z.strictObject({
  action: StaffApprovalAction,
  refType: ApprovalRefType,
  refId: Uuid,
  amountCents: Cents.optional(),
});

export const BlockSubject = z
  .union([
    z.strictObject({ type: z.literal("user"), userId: Uuid }),
    z.strictObject({ type: z.literal("staff_phone"), phoneE164: E164 }),
  ])
  .meta({ id: "BlockSubject" });

/** Unpadded base64url, as WebAuthn's JSON encodes bytes. */
const Base64Url = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9_-]+$/);

/** The browser's WebAuthn answer, as JSON: the fields every ceremony has. */
const CredentialBase = {
  id: Base64Url.max(1366),
  rawId: Base64Url.max(1366),
  type: z.literal("public-key"),
  clientExtensionResults: z
    .record(z.string().max(64), z.unknown())
    .refine((v) => Object.keys(v).length <= 8, "At most 8 extension results"),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
};

/** How a browser may reach a passkey (WebAuthn's `AuthenticatorTransport`). */
const PasskeyTransport = z.enum(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]);

/** Letters (any script, with their accents), digits, spaces and common punctuation. */
const STORE_NAME_CHARS = /^[\p{L}\p{M}\p{Nd} '’&.,()/#!+:-]+$/u;

/**
 * A store (location) name a vendor link page shows (D-090): display text from the link's creator,
 * so it is held to what a store name looks like. Only letters, digits, spaces and common
 * punctuation (no control, bidi or zero-width character, no emoji); not blank and no leading or
 * trailing space; nothing that reads as a web address (`://`, `www.`, a dotted domain such as
 * `x.evil.ca`) or a phone number (7 digits or more). Migration 0012's CHECK refuses the same
 * hidden characters, padding, addresses and phone numbers.
 */
export const StoreName = z
  .string()
  .min(1)
  .max(80)
  .refine((v) => STORE_NAME_CHARS.test(v), "Letters, digits, spaces and common punctuation only")
  .refine(
    (v) => v === v.trim() && /[\p{L}\p{Nd}]/u.test(v),
    "Not blank, and no leading or trailing space",
  )
  .refine((v) => !looksLikeWebAddress(v), "Not a web address")
  .refine((v) => (v.match(/\p{Nd}/gu) ?? []).length < 7, "Not a phone number")
  .meta({ id: "StoreName" });

/**
 * A linked client's name ("Meta Muse") where we show it to a customer: on the page that links it and
 * in our texts (`sendClientLink`, `muse.unlinked`). The client chose it, so it is held to what a
 * store's name may hold: no web address, phone number or hidden character. 60 characters.
 */
export const ClientName = StoreName.max(60).meta({ id: "ClientName" });

const ClientScopes = z.array(McpScope).min(1).max(2);

/** SHA-256, lower-case hex, of the random cookie the connector set in the browser that began linking. */
const BrowserHash = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .meta({ id: "BrowserHash" });

/**
 * What a vendor's one-tap link page names (D-090): the action, the order's short ref (ready only)
 * and the store. Display text the caller of `createVendorActionLink` passed; never authority.
 */
const VendorActionView = z
  .strictObject({
    action: z.enum(["ready", "pause"]),
    orderRef: OrderRef.optional(),
    storeName: StoreName,
  })
  .refine((v) => (v.action === "ready") === (v.orderRef !== undefined), {
    message: "A ready link names its order's ref; a pause link names none",
    path: ["orderRef"],
  });

/** What a secure page is shown. No ids and nothing the page does not need (§8). */
export const LinkView = z.object({
  purpose: LinkPurpose,
  locale: Locale,
  firstName: text(60).optional(),
  amountCents: Cents.optional(),
  expiresAt: IsoUtc,
  /** Lets the approve page show the reset path instead of the PIN pad. */
  pinState: z.enum(["ok", "locked", "reset_required", "not_set"]),
  /** A `vendor_action` link only: "Mark order D4821 ready, Main St" or "Pause Main St" (D-090). */
  vendorAction: VendorActionView.optional(),
  /**
   * Additive (D-169 M2): the summary hash the link is bound to, on a `final_price` link. The page
   * compares it with `getFinalQuote`'s `summaryHash`; when they differ it shows "this price was
   * replaced" and offers neither the PIN nor an answer. A hash, not a secret.
   */
  summaryHash: SummaryHash.optional(),
  /** Additive (2026-12-23): on a `muse_link`, who asks to be linked and what it may then do (§24). */
  clientLink: z.object({ clientName: ClientName, scopes: ClientScopes }).optional(),
});

const LinkCreated = z.object({ linkId: Uuid, url: HttpsUrl, expiresAt: IsoUtc });

/** A sign-in's email address, as Supabase Auth and Cloudflare Access give it. */
const Email = z.email().max(320).meta({ id: "Email" });

export const authSecurityMethods = defineMethods("auth-security-service", {
  createSecureLink: {
    kind: "write",
    callers: [
      "order-booking-service",
      "wallet-payments-service",
      "agent-orchestrator",
      "notification-service",
      "mcp-connector-service",
    ],
    input: z
      .strictObject({
        purpose: LinkPurpose,
        userId: Uuid,
        refType: RefType.optional(),
        refId: Uuid.optional(),
        amountCents: PositiveCents.optional(),
        summaryHash: SummaryHash.optional(),
        /**
         * Additive (2026-12-23), a `pin_approve` link only: the linked client that started the order
         * (§24), so `verifyPin` counts it against that client's first 24 hours. Until auth-security
         * counts it, a call that names one is UNAVAILABLE.
         */
        clientId: Uuid.optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine((input) => input.clientId === undefined || input.purpose === "pin_approve", {
        message: "Only a pin_approve link names the client that started the order",
        path: ["clientId"],
      })
      .refine(boundAsItsPurpose, {
        message:
          "A pin_approve or late_cancel link is bound to refType, refId, amountCents and summaryHash; a final_price link to refType, refId and summaryHash, with amountCents only when there is an extra; final_price and late_cancel only to a booking",
        path: ["purpose"],
      }),
    output: LinkCreated,
    errors: [
      "PIN_RESET_HOLD",
      "PIN_LOCKED",
      "PIN_RESET_REQUIRED",
      "ACCOUNT_FROZEN",
      "BLOCKED",
      "FORBIDDEN",
      "NOT_FOUND",
    ],
    sensitiveOutput: ["url"],
    shape: "mixed",
    note: "Each caller may create only its own purposes (SECURE_LINK_PURPOSES_BY_CALLER). D-166, D-169: `final_price` and `late_cancel` (order-booking's) are bound to a booking (`refType: booking`) and its summary hash; they live BOOKING_LINK_MINUTES. A `final_price` link's `amountCents` is exactly the extra (the new total less what was approved), present only when the price is higher and the PIN approves it (a saved card pays: `getFinalQuote`'s `needsPin`); a link payer's link has no amount even when the price is higher, since the difference is paid by its own pay link (D-184 item 2: bookings are link-only, so today no `final_price` link carries one). With no amount its `verifyPin` is INVALID_TRANSITION. A `late_cancel` link's amount is the amount kept. Minting a `final_price` link voids that booking's earlier `final_price` links (a revised price, D-166 item 21), so only the newest price's page works; auth-security does this (its Task 3 PR). Neither is made while Frozen (ACCOUNT_FROZEN), and a freeze voids both with the other open links. The PIN states (locked, reset required, post-reset hold) do not refuse a `final_price` link, so the customer can always see and decline the price; its `verifyPin` refuses as on `pin_approve`. Each is used up once its step is answered (`consumeSecureLinks`). `clientId` (2026-12-23): until auth-security counts it against that client's first 24 hours, a call that names one is UNAVAILABLE and makes no link, so no order from Meta Muse can be confirmed without its cap.",
  },

  consumeSecureLinks: {
    kind: "write",
    // order-booking alone (D-166 item 18, D-169 M2): only it knows when a booking's price was
    // answered or its wait ended. Never web-facing; on auth-security's OrderBookingApi.
    callers: ["order-booking-service"],
    input: z.strictObject({
      userId: Uuid,
      purpose: z.literal("final_price"),
      refType: z.literal("booking"),
      refId: Uuid,
      idempotencyKey: IdempotencyKey,
    }),
    /** How many open links were used up; 0 when none was open (already used, voided or expired). */
    output: z.object({ consumed: z.int().min(0) }),
    errors: [],
    shape: "designed",
    note: "D-169 M2: marks used every open `final_price` link of that user's booking, so a price once answered (or whose wait ended) can no longer be approved, declined or PIN-approved from its page: `resolveLink` and `verifyPin` then answer LINK_USED. Idempotent by nature (a second call finds none open); keyed like every write. Nothing is sent to the customer.",
  },

  resolveLink: {
    kind: "read",
    callers: [],
    web: viaLink(
      [
        "setup",
        "pin_approve",
        "pin_reset",
        "topup",
        "pay_link",
        "track",
        "privacy",
        "not_me",
        "unfreeze",
        "muse_link",
        "clients",
        "vendor_action",
        "passkey_register",
        "email_confirm",
        "factor",
        "factor_cancel",
        "factor_undo",
        "vault",
        "final_price",
        "late_cancel",
      ],
      { supplied: ["token"], pageOutput: Object.keys(LinkView.shape) },
    ),
    input: z.strictObject({ token: LinkToken }),
    /**
     * The gateway uses `userId`, `linkId` and the ref to supply other calls, and hands the page
     * only the `LinkView` fields.
     */
    output: LinkView.extend({
      linkId: Uuid,
      /**
       * This link needs an OTP before its action: always for a privacy request or closing an account,
       * and before the first spend after 90 days without activity, a PIN exposure or a PIN reset
       * (AUTH.md §2; a card exposure needs none, D-051). `otpVerifiedAt` is set once one was verified on this link.
       */
      otpRequired: z.boolean(),
      otpVerifiedAt: IsoUtc.optional(),
      userId: Uuid,
      refType: RefType.optional(),
      refId: Uuid.optional(),
    })
      .refine((v) => (v.purpose === "vendor_action") === (v.vendorAction !== undefined), {
        message: "A vendor_action link names its action and store; no other link does",
        path: ["vendorAction"],
      })
      .refine((v) => v.clientLink === undefined || v.purpose === "muse_link", {
        message: "Only a muse_link names a client",
        path: ["clientLink"],
      }),
    errors: ["LINK_INVALID", "LINK_EXPIRED", "LINK_USED"],
    sensitive: ["token"],
    shape: "mixed",
    note: "api-gateway keeps `userId`, `linkId`, the ref and the OTP fields for itself and gives the page only the `LinkView` fields. For a `vendor_action` link (D-081 A1) `userId` is the vendor staff member the link is bound to (the subject the gateway counts requests against), `pinState` is `not_set` (a vendor link takes no PIN), the ref is the order of a ready link, `locale` is the one the link was created with and `vendorAction` names the action, the order's short ref and the store (display text from the creator, D-090); nothing acts until the page's one POST, which api-gateway turns into `useVendorActionLink`. For a `muse_link` (2026-12-23) `clientLink` names the client and what it asks for. Whoever typed a phone number opened that page, so until the texted code is verified it answers no `firstName` and the same `pinState` for every number, one without an account included. For a number with no account, `userId` is an id made for that link that belongs to nobody: the gateway keeps it to itself as any other and never shows it to the page. Nothing may tell the two cases apart: no answer, error or timing, here or in `startOtp`, `verifyOtp` and `verifyPin` on that link.",
  },

  createVendorActionLink: {
    kind: "write",
    callers: ["order-booking-service", "vendor-service", "notification-service"],
    /**
     * The vendor's one-tap action link (D-074 item 2, D-081 A1, C10; docs/ALGORITHMS.md §8, §14):
     * texted by our code only to the staff phone it is for. `ready` is bound to the order (a
     * delivery order: it books the courier) and lives until the order moves on; `pause` is bound to
     * the store's location and lives 10 minutes. One use. Refused while that number is in a
     * step-up hour or its staff phone is frozen (BLOCKED), and for a staff member auth-security
     * does not know at that vendor and location, or who may not pause (FORBIDDEN). At most 3 per
     * phone, action and target (the order, or the location for a pause) an hour: the 4th is
     * RATE_LIMITED and the live link is kept (not voided).
     */
    input: z
      .strictObject({
        action: VendorLinkAction,
        staffId: Uuid,
        vendorId: Uuid,
        locationId: Uuid,
        phoneE164: E164,
        orderId: Uuid.optional(),
        /**
         * Display only, for the link page (D-090): the order's short ref (ready only), the store
         * (location) name and the vendor's language, as the caller knows them. Never used for
         * authority: the binding is the ids above.
         */
        orderRef: OrderRef.optional(),
        storeName: StoreName,
        locale: Locale,
        idempotencyKey: IdempotencyKey,
      })
      .refine((input) => (input.action === "ready") === (input.orderId !== undefined), {
        message: "A ready link names its order; a pause link names none",
        path: ["orderId"],
      })
      .refine((input) => (input.action === "ready") === (input.orderRef !== undefined), {
        message: "A ready link names its order's ref; a pause link names none",
        path: ["orderRef"],
      }),
    output: LinkCreated,
    errors: ["BLOCKED", "FORBIDDEN", "RATE_LIMITED", "IDEMPOTENCY_KEY_REUSED"],
    sensitiveOutput: ["url"],
    shape: "designed",
    note: "Each caller may create only its own action (VENDOR_ACTION_LINKS_BY_CALLER). A retry with the same key answers with the same link even at the cap. Voided with the order's open actions on `order.*` (§17), by any staff change for that member (`vendor.updated`), and when a step-up hour starts on that number (D-081 C11).",
  },

  useVendorActionLink: {
    kind: "write",
    idempotency: "token",
    // Only the gateway, when the vendor action page's one button is tapped (behind Turnstile);
    // it then calls order-booking `markReady` or vendor-service `pauseLocation` with this actor.
    callers: ["api-gateway"],
    input: z.strictObject({ token: LinkToken }),
    /**
     * The link is used once, here. The actor is the staff member the link is bound to, with
     * today's role and locations from vendor-service's staff sync and the vendor's status from the
     * cache (never from the link), and `via: "link"` (D-081 C10).
     */
    output: z.object({
      action: VendorLinkAction,
      actor: VendorActor,
      locationId: Uuid,
      refType: z.literal("order").optional(),
      refId: Uuid.optional(),
    }),
    errors: [
      "LINK_INVALID",
      "LINK_EXPIRED",
      "LINK_USED",
      "BLOCKED",
      "FORBIDDEN",
      "VENDOR_NOT_APPROVED",
    ],
    sensitive: ["token"],
    shape: "designed",
    note: "BLOCKED during a step-up hour on the link's phone or while that staff phone is frozen (D-074 item 4, §18); FORBIDDEN when the staff member is no longer at that vendor and location, or may no longer pause; VENDOR_NOT_APPROVED when the vendor's status (auth-security's cache) is not `approved`. A refused link is not spent.",
  },

  startOtp: {
    kind: "write",
    callers: ["vendor-service"],
    // `factor`: the factor page's texted code is a `reverify` code (D-097 item 1), as auth-security
    // already accepts (LINK_OTP_PURPOSE); added to the route at step 14 (docs/overnight/step-14).
    web: viaLink(
      [
        "setup",
        "pin_reset",
        "muse_link",
        "privacy",
        "pin_approve",
        "unfreeze",
        "factor",
        "final_price",
      ],
      {
        supplied: ["token", "phoneE164"],
      },
    ),
    /** vendor-service names the phone; a secure page names its link and the code goes to that user's phone. */
    input: z
      .strictObject({
        purpose: OtpPurpose,
        phoneE164: E164.optional(),
        token: LinkToken.optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine((input) => (input.phoneE164 === undefined) !== (input.token === undefined), {
        message: "Give exactly one of phoneE164 or token",
        path: ["phoneE164"],
      }),
    output: z.object({ challengeId: Uuid, expiresAt: IsoUtc, sendsLeft: z.int().min(0).max(5) }),
    errors: ["OTP_SEND_LIMIT", "LINK_INVALID", "LINK_EXPIRED", "ACCOUNT_FROZEN"],
    sensitive: ["token"],
    shape: "mixed",
    note: "ACCOUNT_FROZEN is never returned for an `unfreeze` link: that page exists for a frozen account (D-035).",
  },

  verifyOtp: {
    kind: "write",
    idempotency: "token",
    callers: ["vendor-service"],
    web: viaLink(
      [
        "setup",
        "pin_reset",
        "muse_link",
        "privacy",
        "pin_approve",
        "unfreeze",
        "factor",
        "final_price",
      ],
      {
        supplied: ["token"],
      },
    ),
    input: z.strictObject({
      challengeId: Uuid,
      code: OtpCode,
      token: LinkToken.optional(),
      /**
       * D-106, a `setup` link only: when another account holds the number, its PIN as well as the
       * code. Checked only after the code is right (no oracle before it).
       */
      holderPin: Pin.optional(),
    }),
    /** A wrong code is the error OTP_INCORRECT (with the attempts left), never `verified: false`. */
    output: z.object({ verified: z.literal(true) }),
    errors: [
      "OTP_INCORRECT",
      "OTP_EXPIRED",
      "LINK_INVALID",
      "LINK_EXPIRED",
      "RATE_LIMITED",
      "PIN_INCORRECT",
      "PIN_LOCKED",
      "PIN_RESET_REQUIRED",
      "ACCOUNT_FROZEN",
      "FORBIDDEN",
    ],
    sensitive: ["code", "token", "holderPin"],
    note: "D-106: on a setup link whose number another account holds, the right code without that account's PIN, or with a wrong one, is PIN_INCORRECT and the code stays usable; a wrong one never touches that account's PIN lock, but 5 per number per 24 hours make this path RATE_LIMITED for the day and spend the code; that account Frozen is ACCOUNT_FROZEN, suspended or without a PIN FORBIDDEN, all before the PIN is checked.",
    shape: "designed",
  },

  setPin: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["setup", "pin_reset"], { supplied: ["token"] }),
    input: z.strictObject({
      token: LinkToken,
      pin: Pin,
      pinConfirm: Pin,
      /** A reset with a passkey: the pass `finishPasskeyCheck` gave this browser (D-093). */
      passkeyPass: OneTimeSecret.optional(),
      /**
       * A reset with the emailed code, for a person with no passkey: the pass `finishEmailCode`
       * gave this browser, with the texted code verified on the link too (D-076, D-081 C3).
       */
      emailPass: OneTimeSecret.optional(),
    }),
    /**
     * On a `setup` link, the ticket that registers one passkey on this page (D-093 item 1): only in
     * this answer, never texted; `startPasskeyRegistration` takes it as its link token.
     */
    output: z
      .object({
        ok: z.literal(true),
        registrationTicket: OneTimeSecret.optional(),
        registrationExpiresAt: IsoUtc.optional(),
      })
      .refine(
        (v) => (v.registrationTicket === undefined) === (v.registrationExpiresAt === undefined),
        { message: "A ticket comes with its expiry", path: ["registrationTicket"] },
      ),
    errors: [
      "PIN_WEAK",
      "PIN_MISMATCH",
      "PIN_REUSED",
      "LINK_INVALID",
      "LINK_EXPIRED",
      "LINK_USED",
      "FORBIDDEN",
      "PIN_INCORRECT",
      "PIN_LOCKED",
      "PIN_RESET_REQUIRED",
    ],
    sensitive: ["token", "pin", "pinConfirm", "passkeyPass", "emailPass"],
    sensitiveOutput: ["registrationTicket"],
    note: "D-147: on a `setup` link whose code is verified and whose person already has a PIN (`resolveLink` answers `pinState` other than `not_set`), the page asks for that PIN and sends it as both `pin` and `pinConfirm`. The right PIN uses the link and answers the same registration ticket a new PIN would; nothing is replaced and `pin.set` is not sent again. A wrong PIN counts toward the same lock as `verifyPin` (PIN_INCORRECT, then PIN_LOCKED); a locked or reset-required PIN is refused before any hash. A setup link never replaces an existing PIN.",
    shape: "documented",
  },

  /**
   * The passkey check on a secure page (D-076, D-081 A3, B2; D-093): the options for the browser's
   * `navigator.credentials.get`, with a fresh single-use challenge bound to this link. Discoverable
   * passkeys only: the options name no passkey, so the answer is the same whether the person has
   * one or not. User verification is always required; the relying party is this environment's
   * exact secure-pages host.
   */
  startPasskeyCheck: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["pin_reset", "unfreeze", "factor"], { supplied: ["token"] }),
    input: z.strictObject({ token: LinkToken }),
    output: z.object({
      options: z.strictObject({
        challenge: Base64Url.max(128),
        timeout: z.int().min(1000).max(600000),
        rpId: z.string().min(1).max(253),
        userVerification: z.literal("required"),
      }),
      expiresAt: IsoUtc,
    }),
    errors: ["LINK_INVALID", "LINK_EXPIRED", "LINK_USED"],
    sensitive: ["token"],
    shape: "designed",
    note: "A challenge lives 5 minutes; a link holds at most 3 live ones (a fourth start ends the oldest), so a looping caller cannot end the one a person is answering at once. On an `unfreeze` link of a person with no passkey that counts, the gateway asks for the one-time code first (`otpRequired`).",
  },

  /**
   * The browser's assertion for one of the link's live challenges (`navigator.credentials.get`, as
   * JSON). Only an assertion that verifies uses its challenge; a malformed one, an unknown passkey
   * or a failed check uses nothing. A pass answers a one-time secret, to this browser only, that
   * `setPin` (`pin_reset`) and `unfreeze` must present (D-081 C3, C5; D-093 readings, finding H1).
   */
  finishPasskeyCheck: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["pin_reset", "unfreeze", "factor"], { supplied: ["token"] }),
    input: z.strictObject({
      token: LinkToken,
      response: z.strictObject({
        ...CredentialBase,
        response: z.strictObject({
          clientDataJSON: Base64Url.max(4096),
          authenticatorData: Base64Url.max(4096),
          signature: Base64Url.max(2048),
          userHandle: Base64Url.max(128).optional(),
        }),
      }),
    }),
    output: z.object({ passkeyPass: OneTimeSecret, expiresAt: IsoUtc }),
    errors: ["LINK_INVALID", "LINK_EXPIRED", "LINK_USED"],
    sensitive: ["token"],
    sensitiveOutput: ["passkeyPass"],
    shape: "designed",
    note: "FORBIDDEN for a check that does not pass, one answer for every reason (no live challenge, no passkey or someone else's, the wrong origin or relying party, no user verification, a bad signature, a sign count that went back); the page starts a new check. The pass lives 5 minutes and is used once.",
  },

  /**
   * The emailed code on a secure page (D-076, D-081 C8, D-082 3.6, D-094): for a person with no
   * passkey, a 6-digit code emailed to their confirmed address through notification-service's
   * private method, bound to this link. The answer is the same whether or not the person has a
   * confirmed email (nothing is sent then), so the page learns nothing about the account.
   */
  startEmailCode: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["pin_reset", "unfreeze", "factor"], { supplied: ["token"] }),
    input: z.strictObject({
      token: LinkToken,
      /** Additive (D-241): one per tap of "Email me a code", as on `startOtp`. */
      idempotencyKey: IdempotencyKey.optional(),
    }),
    output: z.object({ expiresAt: IsoUtc }),
    errors: ["OTP_SEND_LIMIT", "RATE_LIMITED", "LINK_INVALID", "LINK_EXPIRED", "LINK_USED"],
    sensitive: ["token"],
    shape: "designed",
    note: "10 minutes, 5 tries, 3 sends per person per 15 minutes (OTP_SEND_LIMIT); a new code ends the link's earlier one. The same `idempotencyKey` on the same link answers the live code's `expiresAt`, and sends and counts nothing (D-241; accepted and not used until auth-security's own change). Without a key every call sends a code, as before. RATE_LIMITED while the emailed code is locked: 10 wrong codes within 24 hours, across every challenge, lock it for 24 hours (D-094 item 2); the passkey and support still work.",
  },

  /**
   * The code the person read in their mailbox. A right one, for a person whose confirmed email
   * still counts and who has no passkey (never a downgrade from a passkey, D-081), answers a
   * one-time pass to this browser only, which `setPin` (`pin_reset`) and `unfreeze` must present.
   */
  finishEmailCode: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["pin_reset", "unfreeze", "factor"], { supplied: ["token"] }),
    input: z.strictObject({ token: LinkToken, code: OtpCode }),
    output: z.object({ emailPass: OneTimeSecret, expiresAt: IsoUtc }),
    errors: [
      "OTP_INCORRECT",
      "OTP_EXPIRED",
      "RATE_LIMITED",
      "LINK_INVALID",
      "LINK_EXPIRED",
      "LINK_USED",
    ],
    sensitive: ["token", "code"],
    sensitiveOutput: ["emailPass"],
    shape: "designed",
    note: "OTP_INCORRECT for every code that does not pass, whatever the reason (wrong, no confirmed email, a passkey decides, no code sent); the fifth wrong try ends the challenge (OTP_EXPIRED after it). RATE_LIMITED while locked (D-094 item 2). The pass lives 5 minutes and is used once.",
  },

  /**
   * Registering a passkey on the setup page, right after the PIN (D-079; D-093 item 1): the token
   * is the registration ticket `setPin` answered on that page (a `passkey_register` link that is
   * never texted). Options for `navigator.credentials.create`: attestation `none`, a discoverable
   * credential, user verification required, this environment's exact relying party (D-081 B2); the
   * user handle is opaque (never a name, phone or email).
   */
  startPasskeyRegistration: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["passkey_register"], { supplied: ["token"] }),
    input: z.strictObject({ token: LinkToken }),
    output: z.object({
      options: z.strictObject({
        challenge: Base64Url.max(128),
        timeout: z.int().min(1000).max(600000),
        rp: z.strictObject({ id: z.string().min(1).max(253), name: z.literal("Hey Dovo") }),
        user: z
          .strictObject({
            id: Base64Url.max(64),
            name: Base64Url.max(64),
            displayName: z.literal("Hey Dovo"),
          })
          .refine((u) => u.name === u.id, {
            message: "The user's name is the opaque handle",
            path: ["name"],
          }),
        pubKeyCredParams: z
          .array(
            z.strictObject({
              type: z.literal("public-key"),
              alg: z.union([z.literal(-7), z.literal(-257)]),
            }),
          )
          .min(1)
          .max(2),
        attestation: z.literal("none"),
        authenticatorSelection: z.strictObject({
          residentKey: z.literal("required"),
          userVerification: z.literal("required"),
        }),
      }),
      expiresAt: IsoUtc,
    }),
    errors: ["LINK_INVALID", "LINK_EXPIRED", "LINK_USED"],
    sensitive: ["token"],
    shape: "designed",
  },

  /**
   * The browser's new passkey for one of the ticket's live challenges. A registration that
   * verifies uses the ticket (one passkey per ticket) and the passkey counts at once (a factor
   * added at setup, D-079). FORBIDDEN, one answer, for a registration that does not verify or a
   * passkey already registered.
   */
  finishPasskeyRegistration: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["passkey_register"], { supplied: ["token"] }),
    input: z.strictObject({
      token: LinkToken,
      response: z.strictObject({
        ...CredentialBase,
        response: z.strictObject({
          clientDataJSON: Base64Url.max(4096),
          attestationObject: Base64Url.max(8192),
          transports: z.array(PasskeyTransport).max(7).optional(),
        }),
      }),
    }),
    output: Ack,
    errors: ["LINK_INVALID", "LINK_EXPIRED", "LINK_USED"],
    sensitive: ["token"],
    shape: "designed",
  },

  /**
   * The email on the setup page, right after the PIN (D-079, D-081 C8, C15; D-096 item 2): the token
   * is the same registration ticket `setPin` answered on that page, so only the browser that set
   * the PIN gives the email. One email per ticket (beside its one passkey). auth-security keeps only
   * the address's keyed hash and passes the address to user-service as pending (D-095 item 1,
   * D-096 item 7); the confirm link goes to that address through notification-service's private
   * method (D-096 item 1). Nothing counts until the link's button is used.
   */
  addEmail: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["passkey_register"], { supplied: ["token"] }),
    input: z.strictObject({ token: LinkToken, email: EmailAddress }),
    output: Ack,
    errors: ["LINK_INVALID", "LINK_EXPIRED", "LINK_USED", "FORBIDDEN"],
    sensitive: ["token", "email"],
    shape: "designed",
    note: "The answer is the same whether or not the email is sent (a failed send is logged, never told to the page; the person adds it again later). FORBIDDEN while the person is Frozen, locked, reset-required, or under a SIM-change or `inactive_reset` block (as `setPin` and passkey registration answer), or when a confirmed email is already on file (changing it is the factor page's, D-079). An unconfirmed email given earlier is replaced.",
  },

  /**
   * The factor page (D-079, D-081 C19, D-096 item 4): the `factor` link, its one-time code, then
   * the current PIN; when a passkey or confirmed email counts, also that factor's pass from a check
   * on this link (`passkeyPass` when a passkey decides, else `emailPass`; never a downgrade,
   * D-081). Answers a registration ticket, as `setPin` does on a setup page, for
   * `startPasskeyRegistration` / `addEmail`; a factor added with it waits 72 hours of time without
   * a SIM-change block, PIN lock or reset-required before it counts. A first factor texts the cancel
   * link (`security.factor_added`); one added while another counts, the undo link
   * (`security.factor_changed`).
   */
  startFactorAdd: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["factor"], { supplied: ["token"] }),
    input: z.strictObject({
      token: LinkToken,
      pin: Pin,
      passkeyPass: OneTimeSecret.optional(),
      emailPass: OneTimeSecret.optional(),
    }),
    output: z.object({ registrationTicket: OneTimeSecret, registrationExpiresAt: IsoUtc }),
    errors: [
      "PIN_INCORRECT",
      "PIN_LOCKED",
      "OTP_REQUIRED",
      "RATE_LIMITED",
      "FORBIDDEN",
      "LINK_INVALID",
      "LINK_EXPIRED",
      "LINK_USED",
    ],
    sensitive: ["token", "pin", "passkeyPass", "emailPass"],
    sensitiveOutput: ["registrationTicket"],
    shape: "designed",
    note: "FORBIDDEN, before the PIN, while Frozen, locked, reset-required or under a SIM-change or `inactive_reset` block, when a passkey or confirmed email counts and its pass is missing or not valid (the pass is used before the PIN is checked: a wrong PIN needs a new check), or, for a first factor, when the number lookup reports a recent SIM change or port (support instead; a lookup that cannot answer does not refuse, D-081 C19). RATE_LIMITED: 3 factor pages per 7 days once a first factor added later was cancelled (D-081 C16). A wrong PIN counts toward the lock and leaves the link usable; a right one uses it.",
  },

  /**
   * Removing a factor on the factor page (D-079): the `factor` link, its one-time code, the
   * counting factor's pass (as `startFactorAdd`) and the current PIN. Removes every factor of that
   * kind, counting or waiting (a passkey revoked, an email removed), and texts the undo link
   * (`security.factor_changed`). With nothing that counts there is nothing to approve it: FORBIDDEN
   * (a waiting factor is cancelled with its own link).
   */
  removeFactor: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["factor"], { supplied: ["token"] }),
    input: z.strictObject({
      token: LinkToken,
      pin: Pin,
      factor: z.enum(["passkey", "email"]),
      passkeyPass: OneTimeSecret.optional(),
      emailPass: OneTimeSecret.optional(),
    }),
    output: Ack,
    errors: [
      "PIN_INCORRECT",
      "PIN_LOCKED",
      "OTP_REQUIRED",
      "FORBIDDEN",
      "LINK_INVALID",
      "LINK_EXPIRED",
      "LINK_USED",
    ],
    sensitive: ["token", "pin", "passkeyPass", "emailPass"],
    shape: "designed",
    note: "FORBIDDEN, before the PIN, while Frozen, locked, reset-required or blocked, when nothing counts, or when the counting factor's pass is missing or not valid. A wrong PIN counts toward the lock; a right one uses the link.",
  },

  /**
   * The factor-cancel page's button (D-079): cancels the person's first factors added later that
   * do not count yet, and their live registration tickets. Opening the link does nothing.
   */
  cancelFactor: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["factor_cancel"], { supplied: ["token"] }),
    input: z.strictObject({ token: LinkToken }),
    output: Ack,
    errors: ["LINK_INVALID", "LINK_EXPIRED", "LINK_USED"],
    sensitive: ["token"],
    shape: "designed",
  },

  /**
   * The email-confirm page's button (D-094 item 3; D-081 C8, C15): opening the link does nothing.
   * Uses the link once, has user-service swap the pending address in (D-096 item 7), and marks the
   * email confirmed. An email given on the setup page counts at once, since its link lives 24
   * hours (D-081 C15).
   */
  confirmEmail: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["email_confirm"], { supplied: ["token"] }),
    input: z.strictObject({ token: LinkToken }),
    output: Ack,
    errors: ["LINK_INVALID", "LINK_EXPIRED", "LINK_USED", "FORBIDDEN"],
    sensitive: ["token"],
    shape: "designed",
    note: "FORBIDDEN while the person is Frozen or blocked (as `addEmail`), or when the email was replaced or its factor cancelled (a freeze cancels a factor that does not count yet, D-079, D-096 item 5, and voids the link).",
  },

  verifyPin: {
    kind: "write",
    idempotency: "token",
    callers: [],
    web: viaLink(["pin_approve", "muse_link", "final_price", "late_cancel"], {
      supplied: ["token"],
    }),
    input: z.strictObject({
      token: LinkToken,
      pin: Pin,
      /**
       * A `pin_approve` link only (D-156 item 1, D-102): the saved card chosen on the page for this
       * order (the Vault's id, never Stripe's) and the Dovo Points used, at most 3 (D-089 item 5),
       * both carried with the approval in `pin.verified`. Optional in the schema, but a `pin_approve`
       * link refuses a call without the card (VALIDATION_FAILED, before the PIN is read; D-156 owner
       * amendment 2026-12-07, item 5). A `muse_link` refuses both (VALIDATION_FAILED).
       */
      savedCardId: Uuid.optional(),
      pointsUsed: z.int().min(0).max(3).optional(),
    }),
    /**
     * The page learns only that it worked. The approval travels in `pin.verified`, never to a
     * browser. Additive (2026-12-23), a `muse_link` only: `clientLinkResult`, the one-time result
     * the page hands to the connector to finish linking (`redeemClientLink`).
     */
    output: z
      .object({
        ok: z.literal(true),
        clientLinkResult: OneTimeSecret.optional(),
        clientLinkExpiresAt: IsoUtc.optional(),
      })
      .refine((v) => (v.clientLinkResult === undefined) === (v.clientLinkExpiresAt === undefined), {
        message: "A result comes with its expiry",
        path: ["clientLinkResult"],
      }),
    errors: [
      "PIN_INCORRECT",
      "OTP_REQUIRED",
      "PIN_LOCKED",
      "PIN_RESET_REQUIRED",
      "PIN_RESET_HOLD",
      "ACCOUNT_FROZEN",
      "BLOCKED",
      "LINK_INVALID",
      "LINK_EXPIRED",
      "LINK_USED",
      // D-169 M1: a `final_price` link without an amount (the price is not higher): nothing to approve.
      "INVALID_TRANSITION",
    ],
    sensitive: ["token", "pin"],
    sensitiveOutput: ["clientLinkResult"],
    shape: "documented",
    note: "`clientLinkResult` (2026-12-23) is on a `muse_link` only, after the texted code and the PIN: it lives 60 seconds, is used once and works only for the browser that began the linking. The page posts it to the connector and never puts it in an address. Every other link answers `ok` alone, and a `muse_link` answers UNAVAILABLE until auth-security's own step. `savedCardId` and `pointsUsed` are optional, additive fields (D-156, D-102), but on a `pin_approve` link the card is required by behaviour: a call without `savedCardId` is refused with VALIDATION_FAILED before the PIN is read, so every approval names the card the page showed and none leaves the choice to the wallet (D-156 owner amendment 2026-12-07, item 5). With points used, the approval and `pin.verified` carry the card amount (the link's amount less 100 cents a point) and the points, so neither can change after the PIN. The page offers points only once order-booking's `pin.verified` consumer reads `pointsUsed`: until then an approval with points would place no hold. D-166 (additive purposes): a `final_price` link approves a booking's final price above the amount already approved, on a saved card: the card is required as on `pin_approve`, points are refused (none on bookings, item 12), and the approval's amount is the extra the link is bound to (the wallet holds it as `part: final_extra`); the first-spend code rules apply as on `pin_approve`. D-169 M1: the PIN is taken on a `final_price` link only when its price is higher, so the link carries the extra as its `amountCents`; a link without an amount (the price is within what was approved: the page never asks for the PIN) answers INVALID_TRANSITION before the PIN is read. order-booking acts on `pin.verified` (purpose `final_price`) only when its `amountCents` equals the current price's `extraCents` and its `summaryHash` is the current price's, for the current revision; any other is dropped, nothing held. Once the price is answered, or its wait ends (24 hours, or D-165's hold deadline, whichever first), order-booking uses the link up (`consumeSecureLinks`), so this answers LINK_USED; past its 24 hours it is LINK_EXPIRED. A `late_cancel` link asks every customer for the PIN (D-079 items 2, 3), link payers included: card and points are refused (VALIDATION_FAILED), and its approval only tells order-booking to cancel with the amount kept (nothing is held or redeemed). A `late_cancel` never asks for the first-spend code (OTP_REQUIRED): nothing is spent, and `startOtp` takes no `late_cancel` link (D-169 L5). Every approval's `pin.verified` names the link's `purpose`; while the PIN is locked, reset-required or under a SIM-change block the late cancel waits or goes to support (D-081 C14).",
  },

  verifyVaultPin: {
    // No key (D-156 item 9): every try is checked and a wrong one counts, a retry included, so a
    // repeat is only ever a new try. Not "token": the vault link is not single-use.
    kind: "write",
    idempotency: "counted",
    callers: [],
    // The Vault page (D-156 item 3): the PIN to open it, and again for each change. The page gets a
    // one-time pass for that one action, which the wallet redeems before acting (`redeemVaultPass`).
    web: viaLink(["vault"], { supplied: ["token"] }),
    input: z
      .strictObject({
        token: LinkToken,
        pin: Pin,
        action: VaultAction,
        /** The card a removal or a new default is for; no other action names one. */
        cardId: Uuid.optional(),
      })
      .refine(
        (input) =>
          (VAULT_CARD_ACTIONS as readonly string[]).includes(input.action) ===
          (input.cardId !== undefined),
        { message: "Removing a card or making it the default names the card", path: ["cardId"] },
      ),
    output: z.object({ vaultPass: OneTimeSecret, expiresAt: IsoUtc }),
    errors: [
      "PIN_INCORRECT",
      "PIN_LOCKED",
      "PIN_RESET_REQUIRED",
      "PIN_RESET_HOLD",
      "ACCOUNT_FROZEN",
      "BLOCKED",
      "LINK_INVALID",
      "LINK_EXPIRED",
      "LINK_USED",
    ],
    sensitive: ["token", "pin"],
    sensitiveOutput: ["vaultPass"],
    shape: "designed",
    note: "D-156. The PIN rules of §7 (a wrong PIN counts toward the lock). `open` opens while the Vault is read-only during a freeze or the 24 hours after a PIN reset; a SIM-change block or a reset after 90+ days still waiting for support's identity check closes it, opening included (BLOCKED; D-156 items 14 and 15: its cards' last 4 and expiry are the likely answers to that check). A change is refused during a freeze (ACCOUNT_FROZEN), those two (BLOCKED) and the 24 hours after a PIN reset (PIN_RESET_HOLD); a locked PIN refuses every action (PIN_LOCKED; D-156 item 6: the Vault stays closed until the reset). The pass lives 5 minutes, is used once and is bound to the user, the action and the card; only its hash is kept. A PIN never marks a `vault` link used: it stays usable for its 15 minutes (D-091 item 2), as a `track` link does, and LINK_USED is for one voided early. Wrong tries made on a `vault` link stay in §7's count, which every link shares, until that link expires: a right PIN clears the count but not them (D-156 item 10). So a reader of the texted link gets at most 4 wrong tries per link that do not lock the PIN (a fifth is right or locks it), and links live at the same time share those 4. A PIN reset clears them (D-156 item 13), so a link still live then gives up to 4 more against the new PIN. Every try counts (D-156 item 9), as on the approve page: each call is checked in full (the PIN, the lock, the read-only state) and a wrong PIN counts toward the lock, a retry after a lost answer included; nothing derived from the PIN is kept but its argon2id hash. A right PIN mints a new pass each time.",
  },

  startPinReset: {
    kind: "write",
    callers: ["agent-orchestrator"],
    // Also from a locked approve page, where the page's own link is the proof. The page gets only
    // the expiry: the reset link is texted to the phone by our code, never returned to a browser
    // (D-074, D-080).
    web: viaLink(["pin_approve"], { supplied: ["token", "userId"], pageOutput: ["expiresAt"] }),
    input: z
      .strictObject({
        userId: Uuid.optional(),
        token: LinkToken.optional(),
        idempotencyKey: IdempotencyKey,
      })
      .refine((input) => (input.userId === undefined) !== (input.token === undefined), {
        message: "Give exactly one of userId or token",
        path: ["userId"],
      }),
    output: LinkCreated,
    errors: ["ACCOUNT_FROZEN", "BLOCKED", "RATE_LIMITED", "LINK_INVALID", "NOT_FOUND"],
    sensitive: ["token"],
    sensitiveOutput: ["url"],
    shape: "designed",
  },

  getSpendAllowance: {
    kind: "read",
    callers: ["order-booking-service"],
    /** `clientId` (additive, 2026-12-23): the linked client that started the order (§24). */
    input: z.strictObject({ userId: Uuid, clientId: Uuid.optional() }),
    /** `capped`: wallet approvals up to `remainingCents` until `until`. `blocked`: none at all. */
    output: z.object({
      walletApprovals: z.enum(["allowed", "capped", "blocked"]),
      remainingCents: Cents.optional(),
      until: IsoUtc.optional(),
      blockKind: BlockKind.optional(),
    }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "With `clientId` the answer also counts that client's first 24 hours (§24): PIN-approved card holds it started share one cap, and the smaller of the two caps is the one answered. Without it, exactly as before. auth-security refuses `clientId` (VALIDATION_FAILED) until its own step.",
  },

  redeemApproval: {
    kind: "write",
    callers: ["wallet-payments-service"],
    input: z.strictObject({
      approvalId: ApprovalId,
      bound: z.strictObject({
        userId: Uuid,
        refType: RefType,
        refId: Uuid,
        /** The card amount: the approved total less the points used (D-156). */
        amountCents: PositiveCents,
        /** The Dovo Points the PIN approved; absent means 0 (D-156, D-102). */
        pointsUsed: z.int().min(0).max(3).optional(),
        /** The saved card the PIN approved; `verifyPin` gives no approval without one (D-156, 2026-12-07). */
        savedCardId: Uuid.optional(),
      }),
      idempotencyKey: IdempotencyKey,
    }),
    /** Yes, once. Anything else is the error APPROVAL_INVALID; there is no `approved: false`. */
    output: z.object({ approved: z.literal(true) }),
    errors: ["APPROVAL_INVALID"],
    sensitive: ["approvalId"],
    shape: "documented",
    note: "`bound.pointsUsed` and `bound.savedCardId` are optional, additive fields (D-156): both are bound exactly, both ways: an approval given with points is redeemed only with the same points, and one given without points only without them (absent and 0 are the same, no points); one given for a card is redeemed only with that card, and one given without a card only without one, so neither can change after the PIN.",
  },

  redeemVaultPass: {
    kind: "write",
    callers: ["wallet-payments-service"],
    /**
     * The wallet redeems the Vault page's one-time pass before it shows or changes anything
     * (D-156 item 3), as it redeems a PIN approval before a hold. The pass is bound to the user, the
     * action and, for a removal or a new default, the card.
     */
    input: z.strictObject({
      vaultPass: OneTimeSecret,
      bound: z
        .strictObject({ userId: Uuid, action: VaultAction, cardId: Uuid.optional() })
        .refine(
          (bound) =>
            (VAULT_CARD_ACTIONS as readonly string[]).includes(bound.action) ===
            (bound.cardId !== undefined),
          { message: "Removing a card or making it the default names the card", path: ["cardId"] },
        ),
      idempotencyKey: IdempotencyKey,
    }),
    /** Yes, once. Anything else is APPROVAL_INVALID, one answer for every reason. */
    output: z.object({ approved: z.literal(true) }),
    errors: ["APPROVAL_INVALID"],
    sensitive: ["vaultPass"],
    shape: "designed",
    note: "D-156. APPROVAL_INVALID for a pass that is unknown, used under another key, past its 5 minutes, or bound to another user, action or card; for any action once the PIN is locked or needs a reset since the PIN (D-156 item 6), or was reset or changed since the PIN (D-156 item 11), or a SIM-change block or a long-inactive reset is active (the Vault closed, D-156 item 15); and for a change while the Vault became read-only since the PIN (a freeze, a block, a reset). Used once: a retry with the same key answers again within the pass's 5 minutes only as the wallet's own retry of one redemption, so the wallet keys each redemption by its own call, never by a value the page sends. A page that repeats `getVault` or `startCardSetup` therefore redeems anew and is refused; a same-key repeat of `setDefaultCard` or `removeCard` gets the wallet's stored answer, without redeeming again. Several passes may be live at once, each bound to its action and card and won by its own right PIN; none voids another.",
  },

  getVaultChangeState: {
    kind: "read",
    callers: ["wallet-payments-service"],
    /**
     * Asked by the card-saving webhook when Stripe confirms a card (D-156 item 12): whether the
     * person's Vault may still change. `since` is when the setup began (the wallet's redemption of
     * the `add_card` pass), as the wallet recorded it.
     */
    input: z.strictObject({ userId: Uuid, since: IsoUtc }),
    output: z.object({ mayChange: z.boolean() }),
    errors: [],
    shape: "designed",
    note: "D-156 item 12 and readings. `since` is when the card's setup began, taken before the wallet redeems its `add_card` pass. `mayChange` is false while the Vault is read-only right now (a freeze, a SIM-change block, a reset after 90+ days still waiting for support's identity check, the 24 hours after a PIN reset: the same states `verifyVaultPin` refuses a change in, D-156 item 14), while the PIN is locked or needs a reset, when the PIN was reset or changed at or after `since` (a reset stamped up to 5 minutes before `since` counts too: its time is taken when it begins, before the PIN's hashing, and the wallet's clock may run ahead; no setup can begin while the post-reset cap lasts, at least an hour), and when the person has no PIN; true otherwise. The wallet then saves no card and detaches the payment method at Stripe; when this read fails, the webhook answers 500 so Stripe redelivers. Whether a freeze or SIM-change block set and lifted after `since` also answers false is still open (docs/PENDING.md): today only the state right now counts.",
  },

  issueActionCode: {
    kind: "write",
    callers: ["agent-orchestrator", "notification-service"],
    /**
     * The action record for one recipient phone (§17): its button token, carried as the button id
     * on WhatsApp and RCS. No code any more (D-074, D-081 A2).
     */
    input: z.strictObject({
      phoneE164: E164,
      /** The staff member the message is for: any staff change for them voids the record (§17). */
      staffId: Uuid,
      /** The answers this message invites; one token answers any of them (D-025), for example accept and decline. */
      actions: z.array(VendorActionKind).min(1).max(2),
      refType: z.enum(["order", "booking", "location"]).optional(),
      refId: Uuid.optional(),
      idempotencyKey: IdempotencyKey,
    }),
    /** Returned once. Only its hash is stored. */
    output: z.object({ buttonToken: ButtonToken, expiresAt: IsoUtc }),
    errors: ["BLOCKED", "RATE_LIMITED", "IDEMPOTENCY_KEY_REUSED"],
    sensitiveOutput: ["buttonToken"],
    shape: "mixed",
    note: "BLOCKED only while that staff phone is frozen. A step-up hour does not stop the record: its taps are refused during the hour (`verifyActionCode`), and a token issued during it works after the hour ends; tokens issued before the hour were voided when it started (D-082 3.9). RATE_LIMITED is kept for a per-phone issue cap, not enforced yet. The record is voided when its step ends (`order.*`, `booking.*`), by any staff change for that member (`vendor.updated`), and when a step-up hour starts on that number.",
  },

  verifyActionCode: {
    kind: "write",
    idempotency: "token",
    callers: ["agent-orchestrator"],
    input: z.strictObject({
      phoneE164: E164,
      /** The button tapped; it must be one the record was issued for. */
      action: VendorActionKind,
      buttonToken: ButtonToken,
    }),
    /** The action and ref the token was issued for. The token is used once (first action wins). */
    output: z.object({
      action: VendorActionKind,
      refType: z.enum(["order", "booking", "location"]).optional(),
      refId: Uuid.optional(),
    }),
    errors: ["CODE_INCORRECT", "BLOCKED"],
    note: "CODE_INCORRECT, one answer for a token that is unknown, used, voided, expired, for another phone or for an action it was not issued for. BLOCKED during a step-up hour on that number (the vendor portal only, D-074 item 4) or while its staff phone is frozen. No reply or step-up code any more (D-074, D-081 A2).",
    sensitive: ["buttonToken"],
    shape: "mixed",
  },

  verifyStaffSession: {
    kind: "read",
    callers: ["api-gateway"],
    input: z.strictObject({ jwt: SessionJwt }),
    output: z.object({
      /** When the session last passed 2FA, for routes that need a fresh one (AUTH.md §4). */
      twoFactorAt: IsoUtc,
      staffId: AuthUserId,
      role: StaffRole,
      /** The staff member's sign-in email: api-gateway requires the Access JWT's to be the same (D-080). */
      email: Email,
    }),
    errors: ["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "FORBIDDEN"],
    sensitive: ["jwt"],
    shape: "mixed",
    note: "`email` added by D-080 so one staff member's Access sign-in cannot carry another's Supabase session.",
  },

  verifyApplicantSession: {
    kind: "read",
    // Only the gateway, for the vendor portal's sign-up routes (D-023, D-080).
    callers: ["api-gateway"],
    input: z.strictObject({ jwt: SessionJwt }),
    /**
     * An applicant: a Supabase account at AAL2 with a verified email and no vendor membership yet
     * (D-023). A session with a membership is FORBIDDEN here: it is a vendor session.
     */
    output: z.object({
      authUserId: AuthUserId,
      /** Verified; api-gateway limits sign-up per email with a hash of it, never the address. */
      email: Email,
      /** When the session last passed 2FA (AUTH.md §3: TOTP is enrolled before applying). */
      twoFactorAt: IsoUtc,
    }),
    errors: ["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "FORBIDDEN"],
    sensitive: ["jwt"],
    shape: "designed",
    note: "Added by D-080: on auth-security's VendorPortalApi entrypoint, beside verifyVendorSession.",
  },

  verifyVendorSession: {
    kind: "read",
    // Only the gateway: the wallet's payout setup takes the verified actor now (answer 3).
    callers: ["api-gateway"],
    input: z.strictObject({
      jwt: SessionJwt,
      /**
       * The vendor the person acts for (the vendor selector, D-083 item 2, D-084 item 2): a claim
       * to check, never trusted. It must be in the token's `app_metadata.vendor_ids` and have a
       * `vendor_staff_index` row, which gives the role. Without it, exactly one vendor is required.
       */
      vendorId: Uuid.optional(),
    }),
    output: z.object({
      /** When the session last passed 2FA, for routes that need a fresh one (AUTH.md §4). */
      twoFactorAt: IsoUtc,
      authUserId: AuthUserId,
      staffId: Uuid,
      vendorId: Uuid,
      role: VendorStaffRole,
      /** From vendor-service, never from the token: routes that need an approved vendor refuse the rest (D-023). */
      vendorStatus: VendorStatus,
      locationIds: z.array(Uuid).max(50),
    }),
    errors: ["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "FORBIDDEN"],
    sensitive: ["jwt"],
    shape: "mixed",
    note: "`vendorId` (optional, additive) added by D-083 item 2 and D-084 item 2: the vendor selector, so one person can be staff at two vendors (D-059). The role then comes from auth-security's vendor_staff_index; any non-empty `vendor_role` in app_metadata still counts as a membership claim. The status comes from auth-security's event-fed cache (D-083 item 1); a vendor not in it is UNAVAILABLE.",
  },

  requireReverification: {
    kind: "write",
    callers: ["wallet-payments-service", "admin-service"],
    input: z.strictObject({ userId: Uuid, reason: ReverifyReason, idempotencyKey: IdempotencyKey }),
    output: Ack,
    errors: ["NOT_FOUND"],
    shape: "mixed",
  },

  checkSecretExposure: {
    kind: "write",
    // Never retried, and its arguments never reach an error, a log or a trace (§15).
    idempotency: "token",
    callers: ["messaging-gateway", "mcp-connector-service"],
    input: z.strictObject({
      sender: Sender,
      /** At most 3 standalone runs of 4 to 6 digits. A longer run cannot be a PIN or OTP and is not sent. */
      candidates: z
        .array(z.string().regex(/^\d{4,6}$/))
        .min(1)
        .max(3),
    }),
    /** One answer per candidate, in the same order. */
    output: z.object({ results: z.array(ExposureResult).min(1).max(3) }),
    errors: ["UNAVAILABLE"],
    sensitive: ["candidates"],
    shape: "documented",
  },

  /**
   * Begins linking Meta Muse to a customer (§24). The connector's own sign-in page has the number the
   * customer typed and the client's name and scopes; the answer is our secure page (`muse_link`),
   * where that customer types the texted code and then the PIN. The connector sends the browser
   * there and gives the address to nobody else.
   */
  startClientLink: {
    kind: "write",
    callers: ["mcp-connector-service"],
    input: z.strictObject({
      phoneE164: E164,
      clientName: ClientName,
      /** What the page shows and the PIN approves: `read` alone when the customer chose Read Only. */
      scopes: ClientScopes,
      browserHash: BrowserHash,
      locale: Locale,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ url: HttpsUrl, expiresAt: IsoUtc }),
    errors: ["RATE_LIMITED"],
    sensitiveOutput: ["url"],
    shape: "designed",
    note: "The same answer whether or not the number has an account, and whatever its state (a block, a locked PIN): only the page says so, and only once the texted code is verified. A number with no account gets a page that behaves the same and no text. RATE_LIMITED counts per number and per browser.",
  },

  /**
   * Finishes linking: the connector exchanges the page's one-time result for the customer, from the
   * browser that began it. Only then does the connector issue tokens.
   */
  redeemClientLink: {
    kind: "write",
    // The result is single-use: a repeat is LINK_INVALID and the customer links again.
    idempotency: "token",
    callers: ["mcp-connector-service"],
    input: z.strictObject({ result: OneTimeSecret, browserHash: BrowserHash }),
    output: z.object({
      userId: Uuid,
      /** The link's own id: what `client.linked`, the clients page and every later call name. */
      clientId: Uuid,
      clientName: ClientName,
      scopes: ClientScopes,
      linkedAt: IsoUtc,
    }),
    errors: ["LINK_INVALID"],
    sensitive: ["result"],
    shape: "designed",
    note: "LINK_INVALID is the one answer for an unknown, used or expired result (60 seconds), one from another browser, and an account blocked since the PIN. Only the result's SHA-256 is kept.",
  },

  /** Whether a linked client may act now. The connector asks before every tool call. */
  getClientAccess: {
    kind: "read",
    callers: ["mcp-connector-service"],
    input: z.strictObject({ userId: Uuid, clientId: Uuid }),
    /**
     * `linked`: with these scopes. `paused`: not now (a frozen account, a block); the link stays.
     * `ended`: unlinked, unused for 90 days, a closed account, or never this customer's.
     */
    output: z
      .object({
        state: z.enum(["linked", "paused", "ended"]),
        scopes: ClientScopes.optional(),
      })
      .refine((v) => (v.state === "linked") === (v.scopes !== undefined), {
        message: "Scopes only while linked",
        path: ["scopes"],
      }),
    errors: [],
    shape: "designed",
    note: "Never says why: a client is not told of a freeze or a block. Marked `read` although it keeps the time of the last use (for the 90 days): asking again changes nothing else. While it cannot be answered (UNAVAILABLE) the connector refuses the tool.",
  },

  /** Ends a link. From then on `getClientAccess` answers `ended`, whatever tokens are still about. */
  endClientLink: {
    kind: "write",
    callers: ["mcp-connector-service"],
    input: z.strictObject({
      userId: Uuid,
      clientId: Uuid,
      reason: ClientUnlinkReason,
      idempotencyKey: IdempotencyKey,
    }),
    output: Ack,
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "NOT_FOUND for a client that is not that customer's. One already ended answers `ok`. Works while the account is frozen or blocked.",
  },

  getCommandPolicy: {
    kind: "read",
    callers: ["agent-orchestrator"],
    input: z.strictObject({ phoneE164: E164 }),
    /**
     * `stepUpUntil`: a step-up hour is on, so vendor actions from this number work only in the
     * vendor portal until then (D-074 item 4). `frozen`: the staff phone is frozen (§18).
     */
    output: z.object({
      stepUpUntil: IsoUtc.optional(),
      frozen: z.boolean(),
    }),
    errors: [],
    shape: "documented",
  },

  recordCommandSignal: {
    kind: "write",
    callers: ["agent-orchestrator"],
    input: z.strictObject({
      phoneE164: E164,
      kind: CommandSignalKind,
      idempotencyKey: IdempotencyKey,
    }),
    output: Ack,
    errors: [],
    shape: "documented",
    note: '`accept` is reported only for an accept that changed an order (a YES on an order that was pending), never for a YES on an unknown or settled ref; it ends a run of declines, so "three declines in a row" means none accepted between them (D-090). An accept never starts an hour, and a signal sent during an hour is not kept.',
  },

  approveStaffAction: {
    kind: "write",
    callers: [],
    // The staff session is the proof: it goes from the admin portal straight here, unchanged, and
    // to no other service (§20).
    web: viaStaffSession(["owner", "finance", "support"], {
      supplied: ["staffJwt"],
      rateLimit: "strict",
      freshTwoFactor: true,
    }),
    input: StaffApprovalBound.extend({ staffJwt: SessionJwt, idempotencyKey: IdempotencyKey }),
    output: z.object({ approvalId: ApprovalId, expiresAt: IsoUtc }),
    errors: ["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "FORBIDDEN", "NOT_FOUND"],
    sensitive: ["staffJwt"],
    sensitiveOutput: ["approvalId"],
    shape: "mixed",
    note: "Requires a fresh 2FA (within 10 minutes) on the staff session (AUTH.md §4). `close_wallet` as an approval action and `block`, `chargeback`, `user` as ref types are designed: §20 lists four actions and does not say what a lift, an evidence pack or a wallet closing is bound to.",
  },

  redeemStaffApprovals: {
    kind: "write",
    callers: ["wallet-payments-service"],
    input: z.strictObject({
      approvalIds: z.array(ApprovalId).min(1).max(2),
      bound: StaffApprovalBound,
      idempotencyKey: IdempotencyKey,
    }),
    /** Yes only if every id is live, bound to exactly this, from different staff, and enough for the amount. */
    output: z.object({ approved: z.literal(true), staffIds: z.array(AuthUserId).min(1).max(2) }),
    errors: ["APPROVAL_INVALID", "STAFF_APPROVAL_REQUIRED"],
    sensitive: ["approvalIds"],
    shape: "documented",
    note: "Also counts what each staff member approved alone in the last 24 hours: past `refundStaffDailyCapCents`, one approval is not enough (STAFF_APPROVAL_REQUIRED, D-026).",
  },

  listBlocks: {
    kind: "read",
    callers: [],
    web: viaStaffSession(["owner", "support", "finance", "ops"], { supplied: ["staffJwt"] }),
    input: z.strictObject({ staffJwt: SessionJwt, subject: BlockSubject }),
    output: z.object({
      blocks: z
        .array(
          z.object({
            blockId: Uuid,
            kind: BlockKind,
            setAt: IsoUtc,
            until: IsoUtc.optional(),
            liftedAt: IsoUtc.optional(),
            /** False for the post-reset cap, which nobody can lift (§18). */
            liftable: z.boolean(),
            needsSecondApproval: z.boolean(),
          }),
        )
        .max(50),
    }),
    errors: ["SESSION_INVALID", "TWO_FACTOR_REQUIRED", "FORBIDDEN"],
    sensitive: ["staffJwt"],
    shape: "mixed",
  },

  liftBlock: {
    kind: "write",
    callers: [],
    // A lift needs a 2FA within the last 10 minutes, like an approval (D-088 item 4).
    web: viaStaffSession(["owner", "support", "finance"], {
      supplied: ["staffJwt"],
      rateLimit: "strict",
      freshTwoFactor: true,
    }),
    input: z.strictObject({
      staffJwt: SessionJwt,
      blockId: Uuid,
      reason: text(500),
      /** The result of the identity check. The list of accepted checks is still [CONFIRM] (§18). */
      identityCheck: z.strictObject({
        passed: z.boolean(),
        checks: z.array(text(80)).min(1).max(10),
      }),
      /** A second staff member's approval, where §18 asks for one. */
      approvalIds: z.array(ApprovalId).min(1).max(2).optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: Ack,
    errors: [
      "BLOCK_NOT_LIFTABLE",
      "STAFF_APPROVAL_REQUIRED",
      "APPROVAL_INVALID",
      "SESSION_INVALID",
      "TWO_FACTOR_REQUIRED",
      "FORBIDDEN",
      "NOT_FOUND",
    ],
    sensitive: ["staffJwt", "approvalIds"],
    shape: "mixed",
  },

  freeze: {
    kind: "write",
    idempotency: "token",
    callers: ["agent-orchestrator"],
    // "That wasn't me" (D-035 as changed by D-074): the `not_me` page's own link, or a button tap
    // whose token reaches our code [Q6]. No typed alert code any more (D-081 A2). A freeze blocks
    // wallet spending and voids open PIN and payment links; "yes, it was me" never unlocks anything.
    // The factor-cancel page also offers the freeze (D-079 readings), and it is the factor-undo
    // page's only action (D-082 3.7): both staff-only freezes.
    web: viaLink(["not_me", "factor_cancel", "factor_undo"], {
      supplied: ["linkToken", "buttonToken"],
    }),
    input: z
      .strictObject({
        linkToken: LinkToken.optional(),
        buttonToken: ButtonToken.optional(),
      })
      .refine((input) => (input.linkToken === undefined) !== (input.buttonToken === undefined), {
        message: "Give exactly one of linkToken or buttonToken",
        path: ["linkToken"],
      }),
    output: z.object({ frozen: z.enum(["account", "staff_phone"]) }),
    errors: ["LINK_INVALID", "LINK_EXPIRED", "LINK_USED"],
    sensitive: ["linkToken", "buttonToken"],
    shape: "mixed",
  },

  unfreeze: {
    kind: "write",
    idempotency: "token",
    callers: [],
    // The owner unfreezes their own account (answer 1b): the `unfreeze` link, confirmed with an
    // OTP, then the PIN. Only a freeze the owner set with "That wasn't me" can be lifted this way;
    // any other freeze (staff, a lost chargeback) is BLOCK_NOT_LIFTABLE here and staff lift it
    // (liftBlock). Staff can always lift a freeze too.
    // D-093 item 2 (D-082 3.10): with a passkey that counts, the passkey's pass and the PIN, no
    // texted code; without one, the code as before. auth-security says which on the link
    // (`otpRequired`), so the route has no `stepUp` of its own, and checks it again here.
    web: viaLink(["unfreeze"], { supplied: ["token"] }),
    // D-081 C5, D-094: without a passkey but with a confirmed email, the emailed code's pass as
    // well as the texted code and the PIN.
    input: z.strictObject({
      token: LinkToken,
      pin: Pin,
      passkeyPass: OneTimeSecret.optional(),
      emailPass: OneTimeSecret.optional(),
    }),
    output: Ack,
    errors: [
      "PIN_INCORRECT",
      "PIN_LOCKED",
      "OTP_REQUIRED",
      "BLOCK_NOT_LIFTABLE",
      "LINK_INVALID",
      "LINK_EXPIRED",
      "LINK_USED",
    ],
    sensitive: ["token", "pin", "passkeyPass", "emailPass"],
    shape: "designed",
    note: "Also BLOCK_NOT_LIFTABLE while a PIN-reset cooldown or a SIM-change block is active on the account: after a SIM swap the link, the OTP and the new PIN can all be the attacker's, so only staff lift it then (D-047).",
  },

  verifyStepUp: {
    kind: "read",
    callers: ["wallet-payments-service"],
    /**
     * The wallet confirms the OTP step itself before closing a wallet, without ever seeing a link
     * token (answer 5): when an OTP is verified on a `privacy` link, this service records a
     * step-up for that user, valid for `closeWalletStepUpMinutes` (default 10), and answers it here. An OTP on
     * the same privacy page counts for an export and a closing alike: same person, same check.
     */
    // Goes with closeWallet (D-089, D-156) once the wallet no longer asks.
    input: z.strictObject({ userId: Uuid, purpose: z.enum(["close_wallet"]) }),
    output: z.object({ verifiedAt: IsoUtc }),
    errors: ["OTP_REQUIRED"],
    shape: "designed",
  },

  listStepUpCodes: {
    kind: "read",
    callers: [],
    // The vendor portal shows the step-up codes it may: a staff member their own number's, an owner
    // or manager every number at their locations (answer 1a). Superseded by D-074 (no step-up code)
    // and approved for removal (D-081 A2), but kept until api-gateway can bind auth-security's
    // VendorPortalApi without a web route on it: it is the only one there, and the gateway hangs
    // `verifyVendorSession` on that binding. auth-security does not serve it.
    web: viaVendorSession(["owner", "manager", "staff"], { supplied: ["actor"] }),
    input: z.strictObject({ actor: VendorActor }),
    output: z.object({
      codes: z
        .array(
          z.object({
            staffId: Uuid,
            phoneLast4: z.string().regex(/^\d{4}$/),
            code: ActionCode,
            until: IsoUtc,
          }),
        )
        .max(50),
    }),
    errors: ["FORBIDDEN"],
    sensitiveOutput: ["codes"],
    shape: "designed",
  },
});
