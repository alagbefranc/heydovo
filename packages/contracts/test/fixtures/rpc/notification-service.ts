import type { notificationMethods } from "../../../src/rpc/notification-service";
import { sample } from "../sample";
import type { RpcFixtures } from "../types";

/** A made-up, patterned hash: never a real address's. */
const addressHash = "ab".repeat(32);

/** The email-confirm message: a patterned, made-up link token. */
const confirmMessage = {
  userId: sample.userId,
  pendingId: sample.orderId,
  addressHash,
  addressKeyVersion: 1,
  confirmUrl: "https://heydovo.com/l/EcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcE",
  expiresAt: sample.later,
  locale: "en" as const,
  idempotencyKey: "email-confirm-1",
};

/** The text with the link Meta Muse asked for: a patterned, made-up link token. */
const clientLink = {
  userId: sample.userId,
  clientName: "Meta Muse",
  purpose: "order" as const,
  ref: sample.orderRef,
  url: "https://heydovo.com/l/EcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcEcE",
  expiresAt: sample.later,
  idempotencyKey: "client-link-1",
};

/** A signed-in vendor staff member, as api-gateway builds it (made-up ids). */
const vendorActor = {
  kind: "vendor" as const,
  id: sample.userId,
  vendorId: sample.vendorId,
  role: "manager" as const,
  locationIds: [sample.orderId],
  vendorStatus: "approved" as const,
  via: "portal" as const,
};

/** A made-up browser subscription: a patterned key and auth secret of the RFC 8291 sizes. */
const subscription = {
  endpoint: "https://push.example.com/send/made-up-endpoint",
  keys: { p256dh: `B${"A".repeat(86)}`, auth: "Q".repeat(22) },
};

export const notificationRpcFixtures: RpcFixtures<typeof notificationMethods> = {
  sendSecurityCode: {
    input: {
      valid: [
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 1,
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 1,
          purpose: "unfreeze",
          code: "000000",
          expiresAt: sample.later,
          locale: "fr",
          idempotencyKey: "email-code-2",
        },
      ],
      invalid: [
        {},
        // The key version that made the hash is required (D-095 item 2), 1 to 9.
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 10,
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 0,
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        {
          userId: sample.userId,
          addressHash,
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        // An address instead of its hash.
        {
          userId: sample.userId,
          addressHash: "person@example.com",
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        // Upper-case hex is not the canonical form.
        {
          userId: sample.userId,
          addressHash: "AB".repeat(32),
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 1,
          purpose: "setup",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        {
          userId: sample.userId,
          addressHash,
          addressKeyVersion: 1,
          purpose: "pin_reset",
          code: "12345",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
        // The address itself is never a field.
        {
          userId: sample.userId,
          addressHash,
          address: "person@example.com",
          purpose: "pin_reset",
          code: "123456",
          expiresAt: sample.later,
          locale: "en",
          idempotencyKey: "email-code-1",
        },
      ],
    },
    output: {
      valid: [{ sent: true }],
      invalid: [{}, { sent: false }],
    },
  },
  sendEmailConfirm: {
    input: {
      valid: [confirmMessage, { ...confirmMessage, locale: "fr", addressKeyVersion: 9 }],
      invalid: [
        {},
        { ...confirmMessage, pendingId: undefined },
        { ...confirmMessage, addressKeyVersion: 10 },
        // Only an https link.
        { ...confirmMessage, confirmUrl: "http://heydovo.com/l/abc" },
        // An address instead of its hash, or the address as a field.
        { ...confirmMessage, addressHash: "person@example.com" },
        { ...confirmMessage, email: "person@example.com" },
        // No code rides on the confirm email.
        { ...confirmMessage, code: "123456" },
      ],
    },
    output: {
      valid: [{ sent: true }],
      invalid: [{}, { sent: false }],
    },
  },
  sendClientLink: {
    input: {
      valid: [
        clientLink,
        { ...clientLink, purpose: "booking", ref: sample.bookingRef },
        {
          ...clientLink,
          purpose: "cancel",
          url: clientLink.url.replace("heydovo.com", "staging.heydovo.com"),
        },
      ],
      invalid: [
        // The caller names the person, never a number.
        { ...clientLink, userId: undefined, phoneE164: sample.phone },
        { ...clientLink, phoneE164: sample.phone },
        // Only one of our own link pages, whole.
        { ...clientLink, url: "https://evil.example/l/abc" },
        { ...clientLink, url: `${clientLink.url}?next=x` },
        { ...clientLink, purpose: "topup" },
        { ...clientLink, ref: undefined },
        { ...clientLink, idempotencyKey: undefined },
      ],
    },
    output: {
      valid: [{ sent: true, phoneLast2: "21" }],
      invalid: [
        { sent: true },
        { sent: false, phoneLast2: "21" },
        { sent: true, phoneLast2: "0121" },
      ],
    },
  },

  savePushSubscription: {
    input: {
      valid: [{ actor: vendorActor, subscription, idempotencyKey: "push-sub-1" }],
      invalid: [
        {},
        // Only an https push service, and keys of the exact RFC 8291 sizes.
        {
          actor: vendorActor,
          subscription: { ...subscription, endpoint: "http://push.example.com/x" },
          idempotencyKey: "push-sub-1",
        },
        {
          actor: vendorActor,
          subscription: { ...subscription, keys: { ...subscription.keys, auth: "short" } },
          idempotencyKey: "push-sub-1",
        },
        // The actor is the gateway's, never a customer.
        {
          actor: { kind: "user", id: sample.userId, via: "link" },
          subscription,
          idempotencyKey: "push-sub-1",
        },
      ],
    },
    output: { valid: [{ saved: true }], invalid: [{}, { saved: false }] },
  },
  deletePushSubscription: {
    input: {
      valid: [
        { actor: vendorActor, endpoint: subscription.endpoint, idempotencyKey: "push-del-1" },
      ],
      invalid: [{}, { actor: vendorActor, endpoint: "not a url", idempotencyKey: "push-del-1" }],
    },
    output: { valid: [{ deleted: true }, { deleted: false }], invalid: [{}] },
  },
  getPreferences: {
    input: { valid: [{ actor: vendorActor }], invalid: [{}, { actor: vendorActor, extra: 1 }] },
    output: {
      valid: [{ items: [{ channel: "push", kind: "new_order", enabled: true }] }],
      invalid: [{ items: [{ channel: "text", kind: "new_order", enabled: true }] }],
    },
  },
  setPreference: {
    input: {
      valid: [
        {
          actor: vendorActor,
          channel: "push",
          kind: "payout",
          enabled: false,
          idempotencyKey: "preference-1",
        },
      ],
      invalid: [
        {},
        {
          actor: vendorActor,
          channel: "email",
          kind: "payout",
          enabled: false,
          idempotencyKey: "preference-1",
        },
        {
          actor: vendorActor,
          channel: "push",
          kind: "marketing",
          enabled: false,
          idempotencyKey: "preference-1",
        },
      ],
    },
    output: {
      valid: [{ channel: "push", kind: "payout", enabled: false }],
      invalid: [{ channel: "push", kind: "payout" }],
    },
  },
};
