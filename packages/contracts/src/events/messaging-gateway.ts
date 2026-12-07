import { z } from "zod";

import { Channel, RedactionKind, SecretKind } from "../common/domain";
import {
  Bsuid,
  E164,
  HttpsUrl,
  Locale,
  Point,
  SignedCents,
  text,
  Uuid,
} from "../common/primitives";
import { defineEvents } from "./define";

/**
 * Messages in and out of Telnyx, and of Blooio's iMessage line (D-162) (services/messaging-gateway/CLAUDE.md,
 * docs/ALGORITHMS.md §15).
 * No event here ever carries raw inbound text, a PIN, an OTP, a card number or a link token.
 */

/** The kind of inbound message (`inbound_messages.type`). */
export const InboundMessageType = z
  .enum(["text", "button", "list", "location", "media", "flow"])
  .meta({ id: "InboundMessageType" });

/**
 * The channel that actually delivered an outbound message (`outbound_messages.channel_delivered`).
 * `imessage`: delivered as an iMessage from the Blooio line (D-162).
 */
export const DeliveredChannel = z
  .enum(["rcs", "sms", "mms", "whatsapp", "imessage"])
  .meta({ id: "DeliveredChannel" });

/**
 * "high": one-time codes and vendor alerts go first. "normal": replies and order updates.
 * "low": non-essential, never sent to a number that opted out.
 */
export const MessagePriority = z.enum(["high", "normal", "low"]).meta({ id: "MessagePriority" });

/** A private R2 key of a media file. Never a provider URL. */
const MediaRef = text(300);
/** A button or list-row id, for example `confirm:<summaryHash>` or `va:<buttonToken>`. */
const ReplyId = text(200);
const TemplateKey = z
  .string()
  .regex(/^[a-z][a-z_]*(\.[a-z][a-z_]*)+$/)
  .max(80);
const VarName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/);
/** A provider error code, never a provider message (which can echo the recipient). */
const ErrorCode = z.string().regex(/^[A-Za-z0-9_.:-]{1,60}$/);

const exactlyOne = (a: unknown, b: unknown) => (a === undefined) !== (b === undefined);

const producers = ["messaging-gateway"] as const;

export const messagingGatewayEvents = defineEvents({
  "message.received": {
    producers,
    consumers: ["agent-orchestrator", "analytics-service"],
    data: z
      .object({
        fromE164: E164.optional(),
        /** A WhatsApp user who hides their number arrives with a BSUID instead. */
        fromBsuid: Bsuid.optional(),
        channel: Channel,
        type: InboundMessageType,
        /** The text after masking (§15, §23). Empty for a message with no text. */
        textRedacted: z.string().max(4096),
        /** What was hidden, kinds only. Never the digits. */
        redactions: z.array(RedactionKind).max(10),
        buttonId: ReplyId.optional(),
        listRowId: ReplyId.optional(),
        location: z.object({ point: Point, label: text(200).optional() }).optional(),
        mediaRefs: z.array(MediaRef).max(10),
        providerMessageId: text(128),
      })
      .refine((d) => exactlyOne(d.fromE164, d.fromBsuid), {
        message: "Exactly one of fromE164 or fromBsuid",
        path: ["fromE164"],
      })
      .refine((d) => d.type !== "button" || d.buttonId !== undefined, {
        message: "A button reply carries buttonId",
        path: ["buttonId"],
      })
      .refine((d) => d.type !== "list" || d.listRowId !== undefined, {
        message: "A list reply carries listRowId",
        path: ["listRowId"],
      })
      .refine((d) => d.type !== "location" || d.location !== undefined, {
        message: "A location message carries location",
        path: ["location"],
      }),
    // A vendor button id is `va:<buttonToken>`: a live token until auth-security verifies it.
    sensitive: ["buttonId"],
    shape: "mixed",
    note: "Fields as documented; bounds, the message types and the location shape are designed. There is deliberately no raw-text field.",
  },

  "message.send": {
    producers: ["agent-orchestrator", "notification-service", "auth-security-service"],
    consumers: ["messaging-gateway"],
    data: z
      .object({
        toE164: E164.optional(),
        toBsuid: Bsuid.optional(),
        /** Omit to follow the routing rule (the channel the user last wrote from). */
        channel: Channel.optional(),
        /** The complete plain-text version: it must work alone on SMS, link included. */
        text: text(4096),
        buttons: z
          .array(z.object({ id: ReplyId, label: text(20) }))
          .min(1)
          .max(3)
          .optional(),
        linkButton: z.object({ label: text(20), url: HttpsUrl }).optional(),
        list: z
          .object({
            buttonLabel: text(20),
            rows: z
              .array(z.object({ id: ReplyId, title: text(24), description: text(72).optional() }))
              .min(1)
              .max(10),
          })
          .optional(),
        locationRequest: z.literal(true).optional(),
        /** For a WhatsApp template outside the 24-hour window. */
        templateKey: TemplateKey.optional(),
        templateVars: z
          // A number is an amount: whole cents, within the money bounds.
          .record(VarName, z.union([z.string().max(500), SignedCents]))
          .refine((vars) => Object.keys(vars).length <= 20, "At most 20 template variables")
          .optional(),
        /** Picks the approved WhatsApp template's language. */
        locale: Locale.optional(),
        mediaRefs: z.array(MediaRef).max(10).optional(),
        priority: MessagePriority,
      })
      .refine((d) => exactlyOne(d.toE164, d.toBsuid), {
        message: "Exactly one of toE164 or toBsuid",
        path: ["toE164"],
      })
      .refine((d) => d.templateVars === undefined || d.templateKey !== undefined, {
        message: "templateVars need a templateKey",
        path: ["templateVars"],
      }),
    // An outgoing text can hold a one-time code, a reply code, a pickup code or a link token; a
    // button id can be `va:<buttonToken>` and a link button's URL carries the link token.
    sensitive: ["text", "templateVars", "buttons", "linkButton"],
    shape: "mixed",
    note: "auth-security-service produces it for one-time codes. `locale` and the priority values are designed [CONFIRM]. Open question: admin-service also sends staff takeover replies as message.send (services/agent-orchestrator/CLAUDE.md), but the producer table does not list it; add it once confirmed.",
  },

  "message.delivered": {
    producers,
    consumers: ["agent-orchestrator", "notification-service"],
    data: z.object({
      /** The `id` of the message.send event this reports on. */
      messageId: Uuid,
      channel: DeliveredChannel,
    }),
    shape: "mixed",
  },

  "message.failed": {
    producers,
    consumers: ["agent-orchestrator", "notification-service"],
    data: z.object({ messageId: Uuid, error: ErrorCode }),
    shape: "mixed",
    note: "`messageId` is the id of the message.send event. `error` is a code only, never a provider message.",
  },

  "messaging.opted_out": {
    producers,
    // agent-orchestrator and order-booking-service: any opt-out during an open over-cap choice
    // cancels that order; order-booking cancels, the agent closes the choice (D-060, D-111, D-112).
    consumers: [
      "user-service",
      "notification-service",
      "agent-orchestrator",
      "order-booking-service",
    ],
    data: z.object({ phoneE164: E164, keyword: text(20) }),
    shape: "documented",
    note: "Open question: an opt-out from a WhatsApp BSUID with no phone number has no field here.",
  },

  "messaging.opted_in": {
    producers,
    consumers: ["user-service", "notification-service"],
    data: z.object({ phoneE164: E164, keyword: text(20) }),
    shape: "documented",
  },

  "security.secret_exposed": {
    producers,
    consumers: ["auth-security-service", "agent-orchestrator"],
    data: z
      .object({ phoneE164: E164.optional(), bsuid: Bsuid.optional(), kind: SecretKind })
      .refine((d) => exactlyOne(d.phoneE164, d.bsuid), {
        message: "Exactly one of phoneE164 or bsuid",
        path: ["phoneE164"],
      }),
    shape: "documented",
    note: 'Never the digits. Open question: §23 masks Meta Muse tool arguments "as in §15", which would make mcp-connector-service a producer too; the table lists only messaging-gateway.',
  },
});
