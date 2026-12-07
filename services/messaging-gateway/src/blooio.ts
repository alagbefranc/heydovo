import { E164 } from "@heydovo/contracts";
import { z } from "zod";

import type { OutboundStatus } from "./store";
import type { InboundMessage, ReceiptEvent } from "./telnyx";

/**
 * Reads a verified Blooio v4 webhook (D-162; fields from Blooio's "Message fields reference (v4)"
 * and its webhook examples). Only one thing is a message: `message.received`, inbound, on our
 * line's channel id, carried as an iMessage (`protocol: imessage`), from a sender that is exactly
 * an E.164 number, not in a group, of type text or media. Everything else is ignored with a reason
 * and never answered (D-162 readings 1 and 2): an SMS or RCS message to the line (anyone can spoof
 * one with a customer's number), a group, an Apple ID email, reactions, stickers, app bubbles,
 * locations, typing and safety events. Receipts of our own sends on the line (`message.sent`,
 * `.delivered`, `.read`, `.failed`, outbound, on our channel) are read as receipts: `read` counts as
 * delivered; the channel is `imessage`, or `sms` when Blooio's line fell back to SMS itself; only
 * Blooio's error code is kept. Photos are not copied yet: a photo is a `media` message with no
 * photo (its caption kept).
 */

/** Blooio's ids are letters, digits, `_` and `-` (`msg_…`); 100 at most keeps our event keys short. */
const BlooioId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
/** Longer than any message we keep: the text is masked, then cut to 4096 (src/webhook.ts). */
const MAX_TEXT = 64 * 1024;

const Attachment = z.looseObject({ url: z.string().max(4096).optional() });

const Received = z.looseObject({
  message_id: BlooioId,
  channel_id: z.string().max(200),
  channel_type: z.literal("blooio"),
  direction: z.literal("inbound"),
  protocol: z.literal("imessage"),
  message_type: z.enum(["text", "media"]),
  text: z.string().max(MAX_TEXT).nullish(),
  sender: E164,
  // Always present in Blooio's payload: null in a 1:1 chat. Absent is not taken (fail closed).
  group: z.null(),
  attachments: z.array(Attachment).max(10).nullish(),
});

const Envelope = z.looseObject({
  type: z.string().max(100),
  api_version: z.string().max(40).optional(),
  data: z.unknown(),
});

/** The payload version this parser reads; the owner creates the webhook with it (docs/PENDING.md). */
export const BLOOIO_API_VERSION = "2026-10-01";

/** Reasons that mean Blooio's payload no longer reads as written: logged as warnings. */
export const DRIFT_REASONS: ReadonlySet<string> = new Set([
  "invalid_payload",
  "api_version",
  "invalid_receipt",
]);

const RECEIPT_STATUS: Readonly<Record<string, OutboundStatus>> = {
  "message.sent": "sent",
  "message.delivered": "delivered",
  "message.read": "delivered",
  "message.failed": "failed",
};

const Receipt = z.looseObject({
  message_id: BlooioId,
  channel_id: z.string().max(200),
  channel_type: z.literal("blooio"),
  direction: z.literal("outbound"),
  protocol: z.string().max(40).nullish(),
  error: z.looseObject({ code: z.string().max(100).optional() }).nullish(),
});

export type BlooioEvent =
  | { kind: "message"; message: InboundMessage }
  | { kind: "receipt"; receipt: ReceiptEvent; fellBackToSms: boolean }
  | { kind: "ignore"; reason: string };

/** Why a `message.received` was not taken: the first rule it broke, never its content. */
function reasonFor(data: unknown, channelId: string): string {
  const d = (data ?? {}) as Record<string, unknown>;
  if (d["channel_id"] !== channelId) return "other_channel";
  if (d["channel_type"] !== "blooio") return "other_channel_type";
  if (d["direction"] !== "inbound") return "not_inbound";
  if (d["protocol"] !== "imessage") return "not_imessage";
  if (d["group"] !== null) return "group";
  if (typeof d["sender"] !== "string" || !E164.safeParse(d["sender"]).success) {
    return "sender_not_phone";
  }
  if (d["message_type"] !== "text" && d["message_type"] !== "media") return "unsupported_type";
  if (!BlooioId.safeParse(d["message_id"]).success) return "bad_id";
  return "invalid_payload";
}

export function parseBlooioEvent(body: unknown, channelId: string): BlooioEvent {
  const envelope = Envelope.safeParse(body);
  if (!envelope.success) return { kind: "ignore", reason: "invalid_payload" };
  const receiptStatus = Object.hasOwn(RECEIPT_STATUS, envelope.data.type)
    ? RECEIPT_STATUS[envelope.data.type]
    : undefined;
  if (envelope.data.type !== "message.received" && receiptStatus === undefined) {
    return { kind: "ignore", reason: "not_a_message" };
  }
  if (envelope.data.api_version !== BLOOIO_API_VERSION) {
    return { kind: "ignore", reason: "api_version" };
  }
  if (receiptStatus !== undefined) {
    const receipt = Receipt.safeParse(envelope.data.data);
    if (!receipt.success) return { kind: "ignore", reason: "invalid_receipt" };
    if (receipt.data.channel_id !== channelId) return { kind: "ignore", reason: "other_channel" };
    const { protocol } = receipt.data;
    const code = receipt.data.error?.code;
    return {
      kind: "receipt",
      receipt: {
        providerMessageId: receipt.data.message_id,
        status: receiptStatus,
        channel:
          protocol === "imessage"
            ? "imessage"
            : protocol === "sms"
              ? "sms"
              : protocol === "rcs"
                ? "rcs"
                : undefined,
        errorCode: code !== undefined && /^[a-z][a-z0-9_]{0,40}$/.test(code) ? code : undefined,
      },
      fellBackToSms: protocol === "sms",
    };
  }
  const parsed = Received.safeParse(envelope.data.data);
  if (!parsed.success || parsed.data.channel_id !== channelId) {
    return { kind: "ignore", reason: reasonFor(envelope.data.data, channelId) };
  }
  const data = parsed.data;
  const hasMedia = (data.attachments ?? []).length > 0 || data.message_type === "media";
  return {
    kind: "message",
    message: {
      providerMessageId: data.message_id,
      fromE164: data.sender,
      channel: "imessage",
      type: hasMedia ? "media" : "text",
      text: data.text ?? "",
      // shortcut: copying a photo from Blooio into R2 is not built (docs/PENDING.md, D-162).
      media: [],
    },
  };
}
