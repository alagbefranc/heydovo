import { z } from "zod";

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
import { defineMethods } from "./define";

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
});
