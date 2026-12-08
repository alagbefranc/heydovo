import { z } from "zod";

import { VendorActor } from "../common/domain";
import {
  EmailAddressHash,
  EmailKeyVersion,
  HttpsUrl,
  IdempotencyKey,
  IsoUtc,
  Locale,
  OtpCode,
  Uuid,
} from "../common/primitives";
import { defineMethods, viaVendorSession } from "./define";

/**
 * notification-service: messages outside the customer's chat thread. Its RPC methods are the private
 * sends of an emailed security code (D-076, D-081 C8, D-094 items 1 and 4) and of the email-confirm
 * link (D-096 item 1), on their own entrypoint that only auth-security binds (infra/bindings/allow-list.json). Everything else it
 * sends comes from events.
 */

/** The entrypoint auth-security binds; no other Worker may (the allow-list's row, D-094 item 4). */
export const NOTIFICATION_SECURITY_ENTRYPOINT = "AuthSecurityEmailApi";

/** Which page the emailed code is for: the wording of the email, never what the code unlocks. */
export const EmailCodePurpose = z
  .enum(["pin_reset", "unfreeze", "factor"])
  .meta({ id: "EmailCodePurpose" });

/** A browser's push subscription (RFC 8030 endpoint, RFC 8291 keys), as PushManager gives it. */
const base64url = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);
export const PushSubscriptionInput = z
  .strictObject({
    endpoint: HttpsUrl,
    keys: z.strictObject({
      /** The browser's P-256 public key, uncompressed (65 bytes): 87 base64url characters. */
      p256dh: base64url(87, 87),
      /** The 16-byte auth secret: 22 base64url characters. */
      auth: base64url(22, 22),
    }),
  })
  .meta({ id: "PushSubscriptionInput" });

/** The kinds of message a portal user may turn off, per channel (step 17; push only for now). */
export const NotificationPrefKind = z
  .enum(["new_order", "security", "payout", "document"])
  .meta({ id: "NotificationPrefKind" });

const Preference = z.object({
  channel: z.literal("push"),
  kind: NotificationPrefKind,
  enabled: z.boolean(),
});

export const notificationMethods = defineMethods("notification-service", {
  /**
   * Emails a one-time code auth-security made (D-081 C8) to the person's counting address. The
   * address is user-service's (D-094 item 1): notification-service reads the confirmed and the
   * previous one, computes their keyed hashes (`EmailAddressHash`) and sends to the one equal to
   * `addressHash` (during a change the old address still counts, D-100 item 1), so an address
   * changed elsewhere never receives a reset code. Sent straight to Cloudflare Email Service: never
   * through an event, a queue, its outbox or a retry queue, never through Telnyx, and nothing of
   * the code kept or logged.
   */
  sendSecurityCode: {
    kind: "write",
    callers: ["auth-security-service"],
    input: z.strictObject({
      userId: Uuid,
      addressHash: EmailAddressHash,
      /** The `EMAIL_HASH_KEY` version that made `addressHash` (D-095 item 2). */
      addressKeyVersion: EmailKeyVersion,
      purpose: EmailCodePurpose,
      code: OtpCode,
      expiresAt: IsoUtc,
      locale: Locale,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ sent: z.literal(true) }),
    errors: ["FORBIDDEN", "NOT_FOUND"],
    sensitive: ["code", "addressHash"],
    shape: "designed",
    note: "notification-service hashes the stored address with the key of `addressKeyVersion` (an unknown version is FORBIDDEN). FORBIDDEN when the stored address's hash is not `addressHash`; NOT_FOUND when the person has no address. A retry with the same key sends nothing new and answers the same. Built at notification-service's own step (D-094 Status); auth-security calls it through a binding its tests fake.",
  },

  /**
   * Emails the email-confirm link (D-094 item 3, D-096 item 1) to the address being added: the
   * pending address user-service keeps beside any confirmed one (`getSecurityEmail` with
   * `which: "pending"` and this `pendingId`, D-096 items 7 and 8). Its own method, not
   * `sendSecurityCode` widened, on the same entrypoint only auth-security binds. Sent only when
   * the pending address's keyed hash equals `addressHash`; straight to Email Service, never
   * through an event, a queue or its outbox, and the link never kept or logged.
   */
  sendEmailConfirm: {
    kind: "write",
    callers: ["auth-security-service"],
    input: z.strictObject({
      userId: Uuid,
      /** The pending address's id in user-service: the email factor's id (D-096 item 7). */
      pendingId: Uuid,
      addressHash: EmailAddressHash,
      addressKeyVersion: EmailKeyVersion,
      confirmUrl: HttpsUrl,
      expiresAt: IsoUtc,
      locale: Locale,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ sent: z.literal(true) }),
    errors: ["FORBIDDEN", "NOT_FOUND"],
    sensitive: ["confirmUrl", "addressHash"],
    shape: "designed",
    note: "FORBIDDEN when the pending address's hash (with the key of `addressKeyVersion`; an unknown version is FORBIDDEN) is not `addressHash`; NOT_FOUND when no such pending address exists. A retry with the same key sends nothing new and answers the same. Built at notification-service's own step; auth-security calls it through a binding its tests fake.",
  },

  /**
   * Saves this browser's push subscription for the signed-in vendor staff member (step 17, D-125):
   * a new-order push with the alert sound. The endpoint is a capability URL: kept, never logged or
   * returned. One subscription per endpoint; saving it again moves it to this staff member.
   */
  savePushSubscription: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager", "staff"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      subscription: PushSubscriptionInput,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ saved: z.literal(true) }),
    errors: ["FORBIDDEN"],
    sensitive: ["subscription"],
    shape: "designed",
    note: "On notification-service's `VendorPortalApi` entrypoint, bound by api-gateway (an allow-list row first). At most 10 subscriptions per staff member: the oldest goes. FORBIDDEN for an actor that is not a vendor staff member.",
  },

  /** Forgets this browser's push subscription (signing out, or push turned off in the browser). */
  deletePushSubscription: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager", "staff"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      endpoint: HttpsUrl,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ deleted: z.boolean() }),
    errors: ["FORBIDDEN"],
    sensitive: ["endpoint"],
    shape: "designed",
    note: "Only the actor's own subscription is deleted; another person's endpoint answers `deleted: false`.",
  },

  /** The signed-in staff member's notification choices: every kind, on by default. */
  getPreferences: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager", "staff"], { supplied: ["actor"] }),
    input: z.strictObject({ actor: VendorActor }),
    output: z.object({ items: z.array(Preference).max(8) }),
    errors: ["FORBIDDEN"],
    shape: "designed",
  },

  /**
   * Turns one kind of push on or off for the signed-in staff member. Security pushes cannot be
   * turned off (the step-up hour, D-074): VALIDATION_FAILED.
   */
  setPreference: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager", "staff"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      channel: z.literal("push"),
      kind: NotificationPrefKind,
      enabled: z.boolean(),
      idempotencyKey: IdempotencyKey,
    }),
    output: Preference,
    errors: ["FORBIDDEN"],
    shape: "designed",
  },
});
