import type { authSecurityMethods } from "../../../src/rpc/auth-security-service";
import { id, sample } from "../sample";
import type { RpcFixtures } from "../types";

const key = sample.idempotencyKey;
const token = sample.linkToken;
const jwt = sample.sessionJwt;
/** The one-time pass of a PIN on the Vault page (D-156): 43 base64url characters. */
const vaultPass = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const staffId = "3b241101-e2bb-4255-8caf-4136c566a962";
const created = { linkId: id(50), url: `https://heydovo.com/l/${token}`, expiresAt: sample.later };
const approveLink = {
  purpose: "pin_approve",
  userId: sample.userId,
  refType: "order",
  refId: sample.orderId,
  amountCents: 3564,
  summaryHash: sample.summaryHash,
  idempotencyKey: key,
} as const;
const view = {
  purpose: "pin_approve",
  locale: "en",
  firstName: "Francis",
  amountCents: 3564,
  expiresAt: sample.later,
  pinState: "ok",
  otpRequired: false,
  linkId: id(50),
  userId: sample.userId,
  refType: "order",
  refId: sample.orderId,
} as const;
const passkeyChallenge = "ChChChChChChChChChChChChChChChChChChChChChC";
const credentialId = "AQIDBAUGBwgJCgsMDQ4PEA";
const passkeyAssertion = {
  id: credentialId,
  rawId: credentialId,
  type: "public-key",
  response: {
    clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
    authenticatorData: "AdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAdAA",
    signature: "MEUCIQDx",
  },
  clientExtensionResults: {},
} as const;
const passkeyPass = "PpPpPpPpPpPpPpPpPpPpPpPpPpPpPpPpPpPpPpPpPp_";
const checkOptions = {
  challenge: passkeyChallenge,
  timeout: 300000,
  rpId: "secure.heydovo.com",
  userVerification: "required",
} as const;
const registerOptions = {
  challenge: passkeyChallenge,
  timeout: 300000,
  rp: { id: "secure.heydovo.com", name: "Hey Dovo" },
  user: { id: "AZOlsHw-fSqfQQAAAAAAAQ", name: "AZOlsHw-fSqfQQAAAAAAAQ", displayName: "Hey Dovo" },
  pubKeyCredParams: [
    { type: "public-key", alg: -7 },
    { type: "public-key", alg: -257 },
  ] as { type: "public-key"; alg: -7 | -257 }[],
  attestation: "none",
  authenticatorSelection: { residentKey: "required", userVerification: "required" },
} as const satisfies Record<string, unknown>;
const passkeyAttestation = {
  id: credentialId,
  rawId: credentialId,
  type: "public-key",
  response: {
    clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0",
    attestationObject: "o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YVg",
  },
  clientExtensionResults: {},
} as const;
const bound = {
  userId: sample.userId,
  refType: "order",
  refId: sample.orderId,
  amountCents: 3564,
} as const;
const staffBound = {
  action: "refund",
  refType: "order",
  refId: sample.orderId,
  amountCents: 749,
} as const;
const sessionErrors = [{ jwt: "not-a-jwt" }, {}, { jwt, role: "owner" }];

/** The one-time result of linking Meta Muse: patterned, never a real one. */
const linkResult = "D".repeat(43);
const startLink = {
  phoneE164: sample.phone,
  clientName: "Meta Muse",
  scopes: ["read", "order"] as ("read" | "order")[],
  browserHash: "ab".repeat(32),
  locale: "en" as const,
  idempotencyKey: key,
};

export const authSecurityRpcFixtures: RpcFixtures<typeof authSecurityMethods> = {
  createSecureLink: {
    input: {
      valid: [
        approveLink,
        // An order Meta Muse started names its linked client (2026-12-23).
        { ...approveLink, clientId: id(41) },
        { purpose: "setup", userId: sample.userId, idempotencyKey: key },
        { ...approveLink, purpose: "final_price", refType: "booking", refId: sample.bookingId },
        { ...approveLink, purpose: "late_cancel", refType: "booking", refId: sample.bookingId },
        // D-169 M1: a final price within what was approved has no extra, so no amount.
        {
          ...approveLink,
          purpose: "final_price",
          refType: "booking",
          refId: sample.bookingId,
          amountCents: undefined,
        },
        {
          purpose: "track",
          userId: sample.userId,
          refType: "order",
          refId: sample.orderId,
          idempotencyKey: key,
        },
      ],
      invalid: [
        { purpose: "pin_approve", userId: sample.userId, idempotencyKey: key },
        { purpose: "final_price", userId: sample.userId, idempotencyKey: key },
        { ...approveLink, purpose: "late_cancel", summaryHash: undefined },
        // D-169 L4: the booking pages' links are a booking's only.
        { ...approveLink, purpose: "final_price" },
        {
          ...approveLink,
          purpose: "late_cancel",
          refType: "booking",
          refId: sample.bookingId,
          amountCents: undefined,
        },
        { ...approveLink, summaryHash: undefined },
        { ...approveLink, amountCents: 0 },
        { purpose: "admin", userId: sample.userId, idempotencyKey: key },
        { purpose: "setup", userId: sample.userId },
        // Only an approval is counted against a client.
        { purpose: "setup", userId: sample.userId, clientId: id(41), idempotencyKey: key },
      ],
    },
    output: {
      valid: [created],
      invalid: [{ ...created, url: "http://heydovo.com/l/x" }, { url: created.url }],
    },
  },
  consumeSecureLinks: {
    input: {
      valid: [
        {
          userId: sample.userId,
          purpose: "final_price",
          refType: "booking",
          refId: sample.bookingId,
          idempotencyKey: key,
        },
      ],
      invalid: [
        {
          userId: sample.userId,
          purpose: "pin_approve",
          refType: "booking",
          refId: sample.bookingId,
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          purpose: "final_price",
          refType: "order",
          refId: sample.orderId,
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          purpose: "final_price",
          refType: "booking",
          refId: sample.bookingId,
        },
      ],
    },
    output: { valid: [{ consumed: 0 }, { consumed: 1 }], invalid: [{ consumed: -1 }, {}] },
  },
  resolveLink: {
    input: { valid: [{ token }], invalid: [{}, { token: "abc" }, { token, purpose: "topup" }] },
    output: {
      valid: [
        view,
        {
          ...view,
          purpose: "setup",
          pinState: "not_set",
          otpRequired: true,
          otpVerifiedAt: sample.time,
          firstName: undefined,
          amountCents: undefined,
          refType: undefined,
          refId: undefined,
        },
        {
          ...view,
          purpose: "vendor_action",
          locale: "fr",
          pinState: "not_set",
          firstName: undefined,
          amountCents: undefined,
          userId: sample.staffId,
          vendorAction: { action: "ready", orderRef: "D4821", storeName: "Main St" },
        },
        {
          ...view,
          purpose: "vendor_action",
          pinState: "not_set",
          firstName: undefined,
          amountCents: undefined,
          refType: undefined,
          refId: undefined,
          userId: sample.staffId,
          vendorAction: { action: "pause", storeName: "Main St" },
        },
        {
          ...view,
          purpose: "muse_link",
          amountCents: undefined,
          refType: undefined,
          refId: undefined,
          clientLink: { clientName: "Meta Muse", scopes: ["read", "order"] },
        },
      ],
      invalid: [
        { ...view, clientLink: { clientName: "Meta Muse", scopes: ["read"] } },
        { ...view, purpose: "muse_link", clientLink: { clientName: "Meta Muse", scopes: [] } },
        { ...view, vendorAction: { action: "accept", storeName: "Main St" } },
        // vendorAction exactly for a vendor_action link.
        { ...view, vendorAction: { action: "pause", storeName: "Main St" } },
        {
          ...view,
          purpose: "vendor_action",
          pinState: "not_set",
          firstName: undefined,
          amountCents: undefined,
          userId: sample.staffId,
        },
        {
          ...view,
          purpose: "vendor_action",
          pinState: "not_set",
          firstName: undefined,
          amountCents: undefined,
          userId: sample.staffId,
          vendorAction: { action: "pause", storeName: "Main St\n" },
        },
        { ...view, vendorAction: { action: "ready", storeName: "Main St" } },
        { ...view, vendorAction: { action: "pause", orderRef: "D4821", storeName: "Main St" } },
        { ...view, vendorAction: { action: "ready", orderRef: "X1", storeName: "Main St" } },
        { ...view, pinState: "fine" },
        { ...view, otpRequired: undefined },
        { ...view, userId: undefined },
        { ...view, purpose: "login" },
      ],
    },
  },
  createVendorActionLink: {
    input: {
      valid: [
        {
          action: "ready",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          orderId: sample.orderId,
          orderRef: "D4821",
          storeName: "Main St",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main St",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Épicerie Côté & Fils",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "St. Laurent Market",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main St.",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Store #12 (Queen/Bathurst)",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "金山超市",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "O’Brien's Grocery",
          locale: "en",
          idempotencyKey: key,
        },
      ],
      invalid: [
        // A store name: letters, digits, spaces and common punctuation only; no hidden
        // characters, padding, web address or phone number.
        // a newline
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main\nSt",
          locale: "en",
          idempotencyKey: key,
        },
        // a tab
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main\tSt",
          locale: "en",
          idempotencyKey: key,
        },
        // a control character
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main\u0007St",
          locale: "en",
          idempotencyKey: key,
        },
        // a bidi override
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "\u202eMain St",
          locale: "en",
          idempotencyKey: key,
        },
        // a bidi isolate
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main\u2066St",
          locale: "en",
          idempotencyKey: key,
        },
        // a zero-width space
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main\u200bSt",
          locale: "en",
          idempotencyKey: key,
        },
        // a zero-width joiner
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main\u200dSt",
          locale: "en",
          idempotencyKey: key,
        },
        // a byte-order mark
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "\ufeffMain St",
          locale: "en",
          idempotencyKey: key,
        },
        // a word joiner
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main\u2060St",
          locale: "en",
          idempotencyKey: key,
        },
        // blank
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "   ",
          locale: "en",
          idempotencyKey: key,
        },
        // a leading space
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: " Main St",
          locale: "en",
          idempotencyKey: key,
        },
        // a trailing space
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main St ",
          locale: "en",
          idempotencyKey: key,
        },
        // a character outside the set
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main <St>",
          locale: "en",
          idempotencyKey: key,
        },
        // an emoji
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main St 🍎",
          locale: "en",
          idempotencyKey: key,
        },
        // a URL scheme
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main St https://x",
          locale: "en",
          idempotencyKey: key,
        },
        // www.
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "www.mainst",
          locale: "en",
          idempotencyKey: key,
        },
        // a dotted domain
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "x.evil.ca",
          locale: "en",
          idempotencyKey: key,
        },
        // a phone number
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Call 416 555 0101",
          locale: "en",
          idempotencyKey: key,
        },
        // seven digits
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Store 1234567",
          locale: "en",
          idempotencyKey: key,
        },
        // D-090: display text the page shows, never authority; a ready link names its order's ref.
        {
          action: "ready",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          orderId: sample.orderId,
          storeName: "Main St",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          orderRef: "D4821",
          storeName: "Main St",
          locale: "fr",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main St",
          locale: "de",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          idempotencyKey: key,
        },
        {
          action: "ready",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main St",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          orderId: sample.orderId,
          orderRef: "D4821",
          storeName: "Main St",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "accept",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          orderId: sample.orderId,
          orderRef: "D4821",
          storeName: "Main St",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: "4165550167",
          storeName: "Main St",
          locale: "en",
          idempotencyKey: key,
        },
        {
          action: "pause",
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          locationId: sample.locationId,
          phoneE164: sample.vendorPhone,
          storeName: "Main St",
          locale: "en",
        },
      ],
    },
    output: {
      valid: [created],
      invalid: [{ linkId: id(50) }, { ...created, url: "http://heydovo.com/l/x" }],
    },
  },
  useVendorActionLink: {
    input: { valid: [{ token }], invalid: [{}, { token: "abc" }, { token, action: "pause" }] },
    output: {
      valid: [
        {
          action: "ready",
          actor: { ...sample.portalActor, via: "link" },
          locationId: sample.locationId,
          refType: "order",
          refId: sample.orderId,
        },
        {
          action: "pause",
          actor: { ...sample.portalActor, via: "link" },
          locationId: sample.locationId,
        },
      ],
      invalid: [
        { action: "accept", actor: sample.portalActor, locationId: sample.locationId },
        { action: "pause", locationId: sample.locationId },
        {
          action: "pause",
          actor: { ...sample.portalActor, via: "email" },
          locationId: sample.locationId,
        },
      ],
    },
  },
  startOtp: {
    input: {
      valid: [
        { purpose: "vendor_staff_phone", phoneE164: sample.vendorPhone, idempotencyKey: key },
        { purpose: "setup", token, idempotencyKey: key },
      ],
      invalid: [
        { purpose: "setup", idempotencyKey: key },
        { purpose: "setup", token, phoneE164: sample.phone, idempotencyKey: key },
        { purpose: "login", phoneE164: sample.phone, idempotencyKey: key },
        { purpose: "setup", token },
      ],
    },
    output: {
      valid: [{ challengeId: id(51), expiresAt: sample.later, sendsLeft: 2 }],
      invalid: [
        { challengeId: id(51), expiresAt: sample.later, sendsLeft: -1 },
        { challengeId: id(51), code: "482193" },
      ],
    },
  },
  verifyOtp: {
    input: {
      valid: [
        { challengeId: id(51), code: "482193" },
        { challengeId: id(51), code: "482193", token },
      ],
      invalid: [
        { challengeId: id(51), code: "4821" },
        { code: "482193" },
        { challengeId: id(51), code: 482193 },
      ],
    },
    output: { valid: [{ verified: true }], invalid: [{ verified: false }, {}] },
  },
  setPin: {
    input: {
      valid: [
        { token, pin: "4821", pinConfirm: "4821" },
        { token, pin: "482193", pinConfirm: "482193" },
        // A reset with a passkey presents the check's one-time pass (D-093 readings).
        { token, pin: "482193", pinConfirm: "482193", passkeyPass },
        { token, pin: "482193", pinConfirm: "482193", emailPass: passkeyPass },
      ],
      invalid: [
        { token, pin: "4821" },
        { token, pin: "482", pinConfirm: "482" },
        { token, pin: "48a1", pinConfirm: "48a1" },
        { userId: sample.userId, pin: "4821", pinConfirm: "4821" },
        { token, pin: "4821", pinConfirm: "4821", passkeyPass: "short" },
      ],
    },
    output: {
      valid: [
        { ok: true },
        // On a `setup` link: the one-time ticket that registers one passkey (D-093 item 1).
        { ok: true, registrationTicket: passkeyPass, registrationExpiresAt: sample.later },
      ],
      invalid: [
        { ok: false },
        { pin: "4821" },
        { ok: true, registrationTicket: passkeyPass },
        { ok: true, registrationExpiresAt: sample.later },
        { ok: true, registrationTicket: "short", registrationExpiresAt: sample.later },
      ],
    },
  },
  startPasskeyCheck: {
    input: {
      valid: [{ token }],
      invalid: [{}, { token, userId: sample.userId }, { token: "short" }],
    },
    output: {
      valid: [{ options: checkOptions, expiresAt: sample.later }],
      invalid: [
        // User verification is always required (D-081 B2).
        { options: { ...checkOptions, userVerification: "preferred" }, expiresAt: sample.later },
        // Discoverable passkeys only: the answer never names the person's passkeys, so it says
        // nothing about whether one exists.
        {
          options: {
            ...checkOptions,
            allowCredentials: [{ id: credentialId, type: "public-key" }],
          },
          expiresAt: sample.later,
        },
        { options: { ...checkOptions, challenge: "not base64url!" }, expiresAt: sample.later },
        { expiresAt: sample.later },
      ],
    },
  },
  finishPasskeyCheck: {
    input: {
      valid: [
        { token, response: passkeyAssertion },
        {
          token,
          response: {
            ...passkeyAssertion,
            authenticatorAttachment: "platform",
            response: { ...passkeyAssertion.response, userHandle: "dXNlcg" },
          },
        },
      ],
      invalid: [
        { token },
        { response: passkeyAssertion },
        { token, response: { ...passkeyAssertion, type: "password" } },
        { token, response: { ...passkeyAssertion, id: "has spaces" } },
        {
          token,
          response: {
            ...passkeyAssertion,
            response: { ...passkeyAssertion.response, signature: "x".repeat(2049) },
          },
        },
        { token, response: { ...passkeyAssertion, extra: true } },
        { token, response: passkeyAssertion, userId: sample.userId },
      ],
    },
    output: {
      valid: [{ passkeyPass, expiresAt: sample.later }],
      invalid: [{ ok: true }, { passkeyPass }, { passkeyPass: "short", expiresAt: sample.later }],
    },
  },
  startEmailCode: {
    input: {
      // Without a key, as every page sends it today (D-241).
      valid: [{ token }, { token, idempotencyKey: key }],
      invalid: [
        {},
        { token, userId: sample.userId },
        { token, email: "person@example.com" },
        { token, idempotencyKey: "" },
        { idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ expiresAt: sample.later }],
      invalid: [{}, { expiresAt: "tomorrow" }],
    },
  },
  finishEmailCode: {
    input: {
      valid: [{ token, code: "123456" }],
      invalid: [
        { token },
        { token, code: "12345" },
        { token, code: "123456", userId: sample.userId },
      ],
    },
    output: {
      valid: [{ emailPass: passkeyPass, expiresAt: sample.later }],
      invalid: [{ emailPass: passkeyPass }, { emailPass: "short", expiresAt: sample.later }, {}],
    },
  },
  startPasskeyRegistration: {
    input: {
      valid: [{ token }],
      invalid: [{}, { token, userId: sample.userId }],
    },
    output: {
      valid: [{ options: registerOptions, expiresAt: sample.later }],
      invalid: [
        { options: { ...registerOptions, attestation: "direct" }, expiresAt: sample.later },
        {
          options: {
            ...registerOptions,
            authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
          },
          expiresAt: sample.later,
        },
        {
          options: {
            ...registerOptions,
            authenticatorSelection: { residentKey: "discouraged", userVerification: "required" },
          },
          expiresAt: sample.later,
        },
        { options: { ...registerOptions, pubKeyCredParams: [] }, expiresAt: sample.later },
        // The user handle is opaque: never a name, phone or email.
        {
          options: { ...registerOptions, user: { ...registerOptions.user, name: "Francis" } },
          expiresAt: sample.later,
        },
      ],
    },
  },
  finishPasskeyRegistration: {
    input: {
      valid: [
        { token, response: passkeyAttestation },
        {
          token,
          response: {
            ...passkeyAttestation,
            authenticatorAttachment: "platform",
            response: { ...passkeyAttestation.response, transports: ["internal", "hybrid"] },
          },
        },
      ],
      invalid: [
        { token },
        { response: passkeyAttestation },
        { token, response: { ...passkeyAttestation, type: "password" } },
        {
          token,
          response: {
            ...passkeyAttestation,
            response: { ...passkeyAttestation.response, transports: ["telepathy"] },
          },
        },
        {
          token,
          response: {
            ...passkeyAttestation,
            response: { ...passkeyAttestation.response, attestationObject: "x".repeat(8193) },
          },
        },
        { token, response: passkeyAttestation, userId: sample.userId },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{ ok: false }, {}] },
  },
  addEmail: {
    input: {
      valid: [
        { token, email: "person@example.com" },
        { token, email: "  Person.Name+dovo@Example.CA  " },
      ],
      invalid: [
        { token },
        { email: "person@example.com" },
        { token, email: "not-an-address" },
        { token, email: "person@example.com, other@example.com" },
        { token, email: "Person <person@example.com>" },
        { token, email: "person@example.com", userId: sample.userId },
        { token, email: "person@example.com", pin: "4821" },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{ ok: false }, {}] },
  },
  startFactorAdd: {
    input: {
      valid: [
        { token, pin: "4821" },
        { token, pin: "4821", passkeyPass },
        { token, pin: "4821", emailPass: passkeyPass },
      ],
      invalid: [
        { token },
        { pin: "4821" },
        { token, pin: "482" },
        { token, pin: "4821", passkeyPass: "short" },
        { token, pin: "4821", userId: sample.userId },
      ],
    },
    output: {
      valid: [{ registrationTicket: passkeyPass, registrationExpiresAt: sample.later }],
      invalid: [{ registrationTicket: "short", registrationExpiresAt: sample.later }, {}],
    },
  },
  removeFactor: {
    input: {
      valid: [
        { token, pin: "4821", factor: "passkey", passkeyPass },
        { token, pin: "4821", factor: "email", emailPass: passkeyPass },
      ],
      invalid: [
        { token, pin: "4821" },
        { token, pin: "4821", factor: "pin" },
        { token, factor: "email" },
        { token, pin: "4821", factor: "email", emailPass: "short" },
        { token, pin: "4821", factor: "email", userId: sample.userId },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{ ok: false }, {}] },
  },
  cancelFactor: {
    input: {
      valid: [{ token }],
      invalid: [{}, { token: "short" }, { token, userId: sample.userId }],
    },
    output: { valid: [{ ok: true }], invalid: [{ ok: false }, {}] },
  },
  confirmEmail: {
    input: {
      valid: [{ token }],
      invalid: [{}, { token: "short" }, { token, userId: sample.userId }],
    },
    output: { valid: [{ ok: true }], invalid: [{ ok: false }, {}] },
  },
  verifyPin: {
    input: {
      valid: [
        { token, pin: "4821" },
        { token, pin: "4821", savedCardId: id(22), pointsUsed: 2 },
      ],
      invalid: [
        { token },
        { pin: "4821" },
        { token, pin: "4821937" },
        { token, pin: "4821", amountCents: 1 },
        { token, pin: "4821", pointsUsed: 4 },
        { token, pin: "4821", savedCardId: "pm_123" },
      ],
    },
    output: {
      valid: [
        { ok: true },
        // A muse_link only (2026-12-23).
        { ok: true, clientLinkResult: linkResult, clientLinkExpiresAt: sample.later },
      ],
      invalid: [
        {},
        { approvalId: sample.approvalId },
        { ok: true, clientLinkResult: linkResult },
        { ok: true, clientLinkResult: "short", clientLinkExpiresAt: sample.later },
      ],
    },
  },
  verifyVaultPin: {
    input: {
      valid: [
        { token, pin: "4821", action: "open" },
        { token, pin: "4821", action: "add_card" },
        { token, pin: "4821", action: "set_default", cardId: id(22) },
        { token, pin: "4821", action: "remove_card", cardId: id(22) },
      ],
      invalid: [
        { token, pin: "4821" },
        { token, pin: "4821", action: "open", idempotencyKey: key },
        { token, pin: "4821", action: "remove_card" },
        { token, pin: "4821", action: "open", cardId: id(22) },
        { token, pin: "4821", action: "pay" },
        { pin: "4821", action: "open" },
      ],
    },
    output: {
      valid: [{ vaultPass, expiresAt: sample.later }],
      invalid: [{ vaultPass: "short", expiresAt: sample.later }, { expiresAt: sample.later }],
    },
  },
  startPinReset: {
    input: {
      valid: [
        { userId: sample.userId, idempotencyKey: key },
        { token, idempotencyKey: key },
      ],
      invalid: [
        { idempotencyKey: key },
        { userId: sample.userId, token, idempotencyKey: key },
        { userId: sample.userId },
      ],
    },
    output: { valid: [created], invalid: [{}, { ...created, expiresAt: "soon" }] },
  },
  getSpendAllowance: {
    input: {
      valid: [{ userId: sample.userId }, { userId: sample.userId, clientId: id(41) }],
      invalid: [{}, { userId: sample.phone }, { userId: sample.userId, clientId: "muse" }],
    },
    output: {
      valid: [
        { walletApprovals: "allowed" },
        {
          walletApprovals: "capped",
          remainingCents: 5000,
          until: sample.later,
          blockKind: "post_reset_cap",
        },
        { walletApprovals: "blocked", until: sample.later, blockKind: "sim_change" },
      ],
      invalid: [
        { walletApprovals: "maybe" },
        { walletApprovals: "capped", remainingCents: -1 },
        {},
      ],
    },
  },
  redeemApproval: {
    input: {
      valid: [
        { approvalId: sample.approvalId, bound, idempotencyKey: key },
        { approvalId: sample.approvalId, bound: { ...bound, pointsUsed: 3 }, idempotencyKey: key },
        {
          approvalId: sample.approvalId,
          bound: { ...bound, pointsUsed: 1, savedCardId: id(22) },
          idempotencyKey: key,
        },
      ],
      invalid: [
        { approvalId: sample.approvalId, bound },
        {
          approvalId: sample.approvalId,
          bound: { ...bound, amountCents: undefined },
          idempotencyKey: key,
        },
        {
          approvalId: sample.approvalId,
          bound: { ...bound, summaryHash: sample.summaryHash },
          idempotencyKey: key,
        },
        { approvalId: "x", bound, idempotencyKey: key },
        { bound, idempotencyKey: key },
        { approvalId: sample.approvalId, bound: { ...bound, pointsUsed: 4 }, idempotencyKey: key },
        {
          approvalId: sample.approvalId,
          bound: { ...bound, savedCardId: "pm_1Abc" },
          idempotencyKey: key,
        },
      ],
    },
    output: { valid: [{ approved: true }], invalid: [{ approved: false }, {}] },
  },
  redeemVaultPass: {
    input: {
      valid: [
        { vaultPass, bound: { userId: sample.userId, action: "open" }, idempotencyKey: key },
        {
          vaultPass,
          bound: { userId: sample.userId, action: "remove_card", cardId: id(22) },
          idempotencyKey: key,
        },
      ],
      invalid: [
        { vaultPass, bound: { userId: sample.userId, action: "open" } },
        { vaultPass, bound: { userId: sample.userId, action: "set_default" }, idempotencyKey: key },
        {
          vaultPass,
          bound: { userId: sample.userId, action: "add_card", cardId: id(22) },
          idempotencyKey: key,
        },
        { bound: { userId: sample.userId, action: "open" }, idempotencyKey: key },
      ],
    },
    output: { valid: [{ approved: true }], invalid: [{ approved: false }, {}] },
  },
  getVaultChangeState: {
    input: {
      valid: [{ userId: sample.userId, since: sample.time }],
      invalid: [
        { userId: sample.userId },
        { userId: sample.userId, since: "yesterday" },
        { userId: sample.userId, since: sample.time, idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ mayChange: true }, { mayChange: false }],
      invalid: [{}, { mayChange: "no" }],
    },
  },

  issueActionCode: {
    input: {
      valid: [
        {
          phoneE164: sample.vendorPhone,
          staffId: sample.staffId,
          actions: ["accept", "decline"],
          refType: "order",
          refId: sample.orderId,
          idempotencyKey: key,
        },
        {
          phoneE164: sample.vendorPhone,
          staffId: sample.staffId,
          actions: ["pause"],
          refType: "location",
          refId: sample.locationId,
          idempotencyKey: key,
        },
      ],
      invalid: [
        // No staff member: a record is always for one (§17's voiding needs it).
        {
          phoneE164: sample.vendorPhone,
          actions: ["accept"],
          refType: "order",
          refId: sample.orderId,
          idempotencyKey: key,
        },
        {
          phoneE164: sample.vendorPhone,
          staffId: "not-a-uuid",
          actions: ["accept"],
          idempotencyKey: key,
        },
        {
          phoneE164: sample.vendorPhone,
          staffId: sample.staffId,
          actions: [],
          idempotencyKey: key,
        },
        {
          phoneE164: sample.phone,
          actions: ["not_me"],
          refType: "alert",
          refId: id(70),
          idempotencyKey: key,
        },
        {
          phoneE164: sample.vendorPhone,
          actions: ["accept", "decline", "ready"],
          idempotencyKey: key,
        },
        { phoneE164: sample.vendorPhone, actions: ["refund"], idempotencyKey: key },
        { phoneE164: "4165550167", actions: ["ready"], idempotencyKey: key },
        { phoneE164: sample.vendorPhone, action: "ready" },
      ],
    },
    output: {
      valid: [{ buttonToken: sample.buttonToken, expiresAt: sample.later }],
      invalid: [{ buttonToken: "short", expiresAt: sample.later }, { expiresAt: sample.later }],
    },
  },
  verifyActionCode: {
    input: {
      valid: [{ phoneE164: sample.vendorPhone, action: "accept", buttonToken: sample.buttonToken }],
      invalid: [
        { phoneE164: sample.vendorPhone, action: "accept", code: sample.actionCode },
        { phoneE164: sample.vendorPhone, action: "refund", buttonToken: sample.buttonToken },
        { phoneE164: sample.vendorPhone, action: "accept" },
        {
          phoneE164: sample.vendorPhone,
          action: "accept",
          code: sample.actionCode,
          buttonToken: sample.buttonToken,
        },
        { action: "accept", buttonToken: sample.buttonToken },
      ],
    },
    output: {
      valid: [
        { action: "ready", refType: "order", refId: sample.orderId },
        { action: "pause", refType: "location", refId: sample.locationId },
        { action: "accept" },
      ],
      invalid: [{ action: "refund" }, {}, { action: "not_me", refType: "alert", refId: id(70) }],
    },
  },
  verifyStaffSession: {
    input: { valid: [{ jwt }], invalid: sessionErrors },
    output: {
      valid: [
        { twoFactorAt: sample.time, staffId, role: "finance", email: "finance@heydovo.test" },
      ],
      invalid: [
        { twoFactorAt: sample.time, staffId, role: "intern", email: "finance@heydovo.test" },
        { twoFactorAt: sample.time, role: "finance", email: "finance@heydovo.test" },
        { staffId, role: "finance", email: "finance@heydovo.test" },
        { twoFactorAt: sample.time, staffId, role: "finance" },
        { twoFactorAt: sample.time, staffId, role: "finance", email: "not-an-email" },
      ],
    },
  },
  verifyApplicantSession: {
    input: { valid: [{ jwt }], invalid: sessionErrors },
    output: {
      valid: [{ authUserId: staffId, email: "owner@shop.test", twoFactorAt: sample.time }],
      invalid: [
        { authUserId: staffId, twoFactorAt: sample.time },
        { authUserId: staffId, email: "owner@shop.test" },
        { email: "owner@shop.test", twoFactorAt: sample.time },
        { authUserId: staffId, email: "owner", twoFactorAt: sample.time },
      ],
    },
  },
  verifyVendorSession: {
    input: {
      // The vendor selector (D-083, D-084) is optional.
      valid: [{ jwt }, { jwt, vendorId: sample.vendorId }],
      invalid: [...sessionErrors, { jwt, vendorId: "not-a-uuid" }, { jwt, vendorId: null }],
    },
    output: {
      valid: [
        {
          twoFactorAt: sample.time,
          authUserId: staffId,
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          role: "manager",
          locationIds: [sample.locationId],
          vendorStatus: "approved",
        },
        {
          twoFactorAt: sample.time,
          authUserId: staffId,
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          role: "owner",
          locationIds: [],
          vendorStatus: "applied",
        },
      ],
      invalid: [
        {
          authUserId: staffId,
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          role: "owner",
          locationIds: [],
          vendorStatus: "approved",
        },
        {
          twoFactorAt: sample.time,
          authUserId: staffId,
          staffId: sample.staffId,
          vendorId: sample.vendorId,
          role: "admin",
          locationIds: [],
          vendorStatus: "approved",
        },
        { staffId: sample.staffId },
      ],
    },
  },
  requireReverification: {
    input: {
      valid: [{ userId: sample.userId, reason: "risk_signal", idempotencyKey: key }],
      invalid: [
        { userId: sample.userId, reason: "risk_signal" },
        { userId: sample.userId, reason: "because", idempotencyKey: key },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{}, { ok: "yes" }] },
  },
  checkSecretExposure: {
    input: {
      valid: [
        { sender: { e164: sample.phone }, candidates: ["4821"] },
        { sender: { bsuid: "CA.1234567890" }, candidates: ["4821", "482193", "12500"] },
      ],
      invalid: [
        { sender: { e164: sample.phone, bsuid: "CA.1234567890" }, candidates: ["4821"] },
        { sender: {}, candidates: ["4821"] },
        { sender: { e164: sample.phone }, candidates: [] },
        { sender: { e164: sample.phone }, candidates: ["4821", "4822", "4823", "4824"] },
        { sender: { e164: sample.phone }, candidates: ["48213579"] },
        { sender: { e164: sample.phone }, candidates: ["482"] },
        { sender: { e164: sample.phone }, candidates: ["4821"], idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ results: ["none"] }, { results: ["pin", "unavailable", "otp"] }],
      invalid: [
        { results: [] },
        { results: ["match"] },
        { results: ["none", "none", "none", "none"] },
      ],
    },
  },
  startClientLink: {
    input: {
      valid: [startLink, { ...startLink, scopes: ["read"], locale: "fr" }],
      invalid: [
        { ...startLink, phoneE164: "416-555-0121" },
        { ...startLink, scopes: [] },
        { ...startLink, scopes: ["admin"] },
        { ...startLink, browserHash: undefined },
        { ...startLink, clientName: "Muse at evil.example" },
        { ...startLink, idempotencyKey: undefined },
        // Linking never starts from a customer's id: the connector does not know it yet.
        { ...startLink, userId: sample.userId },
      ],
    },
    output: {
      valid: [{ url: created.url, expiresAt: sample.later }],
      invalid: [{ expiresAt: sample.later }, { url: created.url }],
    },
  },
  redeemClientLink: {
    input: {
      valid: [{ result: linkResult, browserHash: startLink.browserHash }],
      invalid: [
        { result: linkResult },
        { browserHash: startLink.browserHash },
        { result: "short", browserHash: startLink.browserHash },
        { result: linkResult, browserHash: startLink.browserHash, userId: sample.userId },
      ],
    },
    output: {
      valid: [
        {
          userId: sample.userId,
          clientId: id(41),
          clientName: "Meta Muse",
          scopes: ["read", "order"],
          linkedAt: sample.time,
        },
      ],
      invalid: [{}, { userId: sample.userId, clientId: id(41) }],
    },
  },
  getClientAccess: {
    input: {
      valid: [{ userId: sample.userId, clientId: id(41) }],
      invalid: [{ userId: sample.userId }, { clientId: id(41) }],
    },
    output: {
      valid: [{ state: "linked", scopes: ["read"] }, { state: "paused" }, { state: "ended" }],
      invalid: [{ state: "linked" }, { state: "ended", scopes: ["read"] }, { state: "frozen" }],
    },
  },
  endClientLink: {
    input: {
      valid: [
        { userId: sample.userId, clientId: id(41), reason: "owner", idempotencyKey: key },
        { userId: sample.userId, clientId: id(41), reason: "erasure", idempotencyKey: key },
      ],
      invalid: [
        { clientId: id(41), reason: "owner", idempotencyKey: key },
        { userId: sample.userId, clientId: id(41), reason: "bored", idempotencyKey: key },
        { userId: sample.userId, clientId: id(41), reason: "owner" },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{}, { ok: false }] },
  },
  getCommandPolicy: {
    input: { valid: [{ phoneE164: sample.vendorPhone }], invalid: [{}, { phoneE164: "0167" }] },
    output: {
      valid: [{ frozen: false }, { stepUpUntil: sample.later, frozen: true }],
      invalid: [{}, { frozen: "no" }, { stepUpUntil: "in an hour", frozen: false }],
    },
  },
  recordCommandSignal: {
    input: {
      valid: [
        { phoneE164: sample.vendorPhone, kind: "plain_decline", idempotencyKey: key },
        { phoneE164: sample.vendorPhone, kind: "unknown_ref", idempotencyKey: key },
        // D-090: an accept resets the run of declines.
        { phoneE164: sample.vendorPhone, kind: "accept", idempotencyKey: key },
      ],
      invalid: [
        { phoneE164: sample.vendorPhone, kind: "rude", idempotencyKey: key },
        { phoneE164: sample.vendorPhone, kind: "plain_decline" },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{}] },
  },
  approveStaffAction: {
    input: {
      valid: [
        { ...staffBound, staffJwt: jwt, idempotencyKey: key },
        {
          action: "lift_block",
          refType: "block",
          refId: id(60),
          staffJwt: jwt,
          idempotencyKey: key,
        },
      ],
      invalid: [
        { ...staffBound, idempotencyKey: key },
        { ...staffBound, action: "payout", staffJwt: jwt, idempotencyKey: key },
        { ...staffBound, staffJwt: jwt },
        { ...staffBound, staffId, staffJwt: jwt, idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ approvalId: sample.approvalId, expiresAt: sample.later }],
      invalid: [{ approvalId: "a1", expiresAt: sample.later }, {}],
    },
  },
  redeemStaffApprovals: {
    input: {
      valid: [
        { approvalIds: [sample.approvalId], bound: staffBound, idempotencyKey: key },
        {
          approvalIds: [sample.approvalId, "Yk3Jq8sVb2Lk9XwYt5RzPa"],
          bound: staffBound,
          idempotencyKey: key,
        },
      ],
      invalid: [
        { approvalIds: [], bound: staffBound, idempotencyKey: key },
        {
          approvalIds: [sample.approvalId],
          bound: { ...staffBound, action: "anything" },
          idempotencyKey: key,
        },
        { approvalIds: [sample.approvalId], bound: staffBound },
        { bound: staffBound, idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ approved: true, staffIds: [staffId] }],
      invalid: [
        { approved: false, staffIds: [staffId] },
        { approved: true, staffIds: [] },
      ],
    },
  },
  listBlocks: {
    input: {
      valid: [
        { staffJwt: jwt, subject: { type: "user", userId: sample.userId } },
        { staffJwt: jwt, subject: { type: "staff_phone", phoneE164: sample.vendorPhone } },
      ],
      invalid: [
        { subject: { type: "user", userId: sample.userId } },
        { staffJwt: jwt, subject: { type: "vendor", vendorId: sample.vendorId } },
        { staffJwt: jwt },
      ],
    },
    output: {
      valid: [
        { blocks: [] },
        {
          blocks: [
            {
              blockId: id(60),
              kind: "post_reset_cap",
              setAt: sample.time,
              until: sample.later,
              liftable: false,
              needsSecondApproval: false,
            },
          ],
        },
      ],
      invalid: [
        {},
        {
          blocks: [
            {
              blockId: id(60),
              kind: "banned",
              setAt: sample.time,
              liftable: true,
              needsSecondApproval: false,
            },
          ],
        },
      ],
    },
  },
  liftBlock: {
    input: {
      valid: [
        {
          staffJwt: jwt,
          blockId: id(60),
          reason: "Identity confirmed by phone and email",
          identityCheck: { passed: true, checks: ["last top-up amount", "email link"] },
          idempotencyKey: key,
        },
        {
          staffJwt: jwt,
          blockId: id(60),
          reason: "Second approval attached",
          identityCheck: { passed: true, checks: ["recent order"] },
          approvalIds: [sample.approvalId],
          idempotencyKey: key,
        },
      ],
      invalid: [
        {
          staffJwt: jwt,
          blockId: id(60),
          identityCheck: { passed: true, checks: ["x"] },
          idempotencyKey: key,
        },
        { staffJwt: jwt, blockId: id(60), reason: "ok", idempotencyKey: key },
        {
          staffJwt: jwt,
          blockId: id(60),
          reason: "ok",
          identityCheck: { passed: true, checks: [] },
          idempotencyKey: key,
        },
        {
          blockId: id(60),
          reason: "ok",
          identityCheck: { passed: true, checks: ["x"] },
          idempotencyKey: key,
        },
        {
          staffJwt: jwt,
          blockId: id(60),
          reason: "ok",
          identityCheck: { passed: true, checks: ["x"] },
        },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{}] },
  },
  freeze: {
    input: {
      valid: [{ linkToken: token }, { buttonToken: sample.buttonToken }],
      invalid: [
        {},
        { linkToken: token, buttonToken: sample.buttonToken },
        { phoneE164: sample.phone, code: sample.actionCode },
        { phoneE164: sample.phone },
        { code: sample.actionCode },
        { text: "this wasn't me" },
      ],
    },
    output: {
      valid: [{ frozen: "account" }, { frozen: "staff_phone" }],
      invalid: [{ frozen: true }, {}],
    },
  },
  unfreeze: {
    input: {
      valid: [
        { token, pin: "4821" },
        { token, pin: "4821", passkeyPass },
        { token, pin: "4821", emailPass: passkeyPass },
      ],
      invalid: [
        { token },
        { pin: "4821" },
        { token, pin: "48" },
        { token, pin: "4821", userId: sample.userId },
        { token, pin: "4821", passkeyPass: "x" },
        { token, pin: "4821", emailPass: "x" },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{}] },
  },
  verifyStepUp: {
    input: {
      valid: [{ userId: sample.userId, purpose: "close_wallet" }],
      invalid: [
        { userId: sample.userId },
        { userId: sample.userId, purpose: "close_account" },
        { userId: sample.userId, purpose: "close_wallet", token },
      ],
    },
    output: { valid: [{ verifiedAt: sample.time }], invalid: [{}, { verifiedAt: "yesterday" }] },
  },
  listStepUpCodes: {
    input: {
      valid: [{ actor: sample.portalActor }],
      invalid: [{}, { actor: sample.portalActor, vendorId: sample.vendorId }],
    },
    output: {
      valid: [
        { codes: [] },
        {
          codes: [
            {
              staffId: sample.staffId,
              phoneLast4: "0167",
              code: sample.actionCode,
              until: sample.later,
            },
          ],
        },
      ],
      invalid: [
        {},
        {
          codes: [
            {
              staffId: sample.staffId,
              phoneLast4: sample.vendorPhone,
              code: sample.actionCode,
              until: sample.later,
            },
          ],
        },
      ],
    },
  },
};
