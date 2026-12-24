import { z } from "zod";

import { IsoUtc, Locale, text, Uuid } from "../common/primitives";
import { ConsentKind, UserCloseMode, UserProfileField } from "../rpc/user-service";
import { defineEvents } from "./define";

/** Only user-service publishes these. No event carries a phone number, a name or an address. */
const producers = ["user-service"] as const;
const consumers = ["agent-orchestrator", "analytics-service", "notification-service"] as const;

export const userServiceEvents = defineEvents({
  "user.registered": {
    producers,
    consumers,
    data: z.object({ userId: Uuid, language: Locale.optional() }),
    shape: "mixed",
  },
  "user.updated": {
    producers,
    consumers,
    data: z.object({ userId: Uuid, changedFields: z.array(UserProfileField).min(1).max(6) }),
    shape: "mixed",
    note: "changedFields names fields only, never their values.",
  },
  "user.verified": {
    producers,
    consumers,
    data: z.object({ userId: Uuid, verifiedAt: IsoUtc }),
    shape: "mixed",
  },
  /**
   * A WhatsApp identity linked to an account that already held the verified number, with its PIN
   * (D-106): notification-service texts the account's own number an alert with a "That wasn't me"
   * link (`not_me`) it asks auth-security for; using it freezes the account (cause `not_me`), and
   * user-service then removes the link. Carries no BSUID and no number.
   */
  "user.whatsapp_linked": {
    producers,
    consumers: ["notification-service"],
    data: z.object({ userId: Uuid, linkedAt: IsoUtc }),
    shape: "designed",
  },
  "user.closed": {
    producers,
    // Every service that holds personal data erases its part and answers
    // `privacy.erasure_completed` (docs/ALGORITHMS.md §22). mcp-connector-service joins them the day
    // it is a Worker (D-241; test/events.test.ts fails until it does).
    consumers: [
      "agent-orchestrator",
      "analytics-service",
      "notification-service",
      "messaging-gateway",
      "auth-security-service",
      "order-booking-service",
      "wallet-payments-service",
      "delivery-service",
      "reviews-disputes-service",
      "catalogue-quotes-service",
    ],
    data: z.object({
      userId: Uuid,
      mode: UserCloseMode,
      closedAt: IsoUtc,
      erasureDueAt: IsoUtc,
    }),
    shape: "mixed",
    note: "Consumers widened from the events table to every service in the §22 erasure table.",
  },
  "consent.changed": {
    producers,
    consumers: ["notification-service", "analytics-service"],
    data: z.object({
      userId: Uuid,
      kind: ConsentKind,
      granted: z.boolean(),
      version: text(20),
    }),
    shape: "documented",
  },
});
