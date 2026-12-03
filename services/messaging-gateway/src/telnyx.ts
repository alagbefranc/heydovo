import { E164 } from "@heydovo/contracts";
import { z } from "zod";

import type { Channel, InboundType } from "./store";

/**
 * Reads a verified Telnyx messaging-profile webhook (fields from the telnyx-messaging-javascript
 * skill's inbound-message reference). Only `message.received` with `direction: inbound` is a
 * message: delivery receipts of our own sends arrive on the same webhook and are dropped here
 * (slice 2 handles them). Replies, from Telnyx's answers (docs/design/telnyx-assistant.md Q6):
 * RCS taps in `payload.body.suggestion_response.postback_data` (`rcs-rich-card-product-catalog`
 * sends them); WhatsApp buttons and lists in `payload.body.interactive.button_reply.id` /
 * `list_reply.id` (adapted from `whatsapp-grocery-delivery-nodejs`, which reads the same fields).
 */

const MAX_TEXT = 4096;

const Reply = z.looseObject({
  id: z.string().min(1).max(200),
  title: z.string().max(MAX_TEXT).optional(),
});

const Payload = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9-]{1,128}$/),
  direction: z.literal("inbound"),
  type: z.enum(["SMS", "MMS", "RCS", "WHATSAPP"]),
  from: z.looseObject({ phone_number: E164 }),
  text: z.string().max(MAX_TEXT).nullish(),
  media: z.array(z.unknown()).max(10).nullish(),
  autoresponse_type: z.string().max(40).nullish(),
  body: z
    .looseObject({
      type: z.string().max(40).optional(),
      text: z.looseObject({ body: z.string().max(MAX_TEXT) }).optional(),
      interactive: z
        .looseObject({ button_reply: Reply.optional(), list_reply: Reply.optional() })
        .optional(),
      suggestion_response: z
        .looseObject({
          postback_data: z.string().min(1).max(200),
          text: z.string().max(MAX_TEXT).optional(),
        })
        .optional(),
    })
    .nullish(),
});

const Event = z.looseObject({
  data: z.looseObject({ event_type: z.string(), payload: z.unknown() }),
});

const CHANNELS: Record<z.infer<typeof Payload>["type"], Channel> = {
  SMS: "sms",
  MMS: "sms",
  RCS: "rcs",
  WHATSAPP: "whatsapp",
};

export interface InboundMessage {
  providerMessageId: string;
  fromE164: string;
  channel: Channel;
  type: InboundType;
  /** The person's words (or the tapped reply's label), before masking. */
  text: string;
  buttonId?: string;
  listRowId?: string;
  /** Telnyx's `autoresponse_type`: set when Telnyx matched a keyword itself. */
  autoresponse?: string;
}

/**
 * `not_inbound`: a receipt or another event (expected). The rest are warnings: `unreadable` (not a
 * Telnyx event), `invalid_payload` (a message failing the schema), `unsupported_type` (a WhatsApp
 * location, sticker, audio, reaction or other kind slice 2 types, or a message with no words).
 */
export type IgnoreReason = "not_inbound" | "unreadable" | "invalid_payload" | "unsupported_type";

/** WhatsApp body types read in slice 1; anything else is dropped until slice 2 types it. */
const WHATSAPP_TYPES = new Set(["text", "interactive", "image", "video", "document"]);

export type Parsed =
  { kind: "ignore"; reason: IgnoreReason } | { kind: "message"; message: InboundMessage };

export function parseInbound(json: unknown): Parsed {
  const event = Event.safeParse(json);
  if (!event.success) return { kind: "ignore", reason: "unreadable" };
  const { event_type: type, payload } = event.data.data;
  const direction = (payload as { direction?: unknown } | null)?.direction;
  if (type !== "message.received" || direction !== "inbound") {
    return { kind: "ignore", reason: "not_inbound" };
  }
  const parsed = Payload.safeParse(payload);
  if (!parsed.success) return { kind: "ignore", reason: "invalid_payload" };
  const p = parsed.data;
  const bodyType = p.body?.type;
  if (p.type === "WHATSAPP" && bodyType !== undefined && !WHATSAPP_TYPES.has(bodyType)) {
    return { kind: "ignore", reason: "unsupported_type" };
  }
  const tap = p.body?.suggestion_response;
  const button = p.body?.interactive?.button_reply;
  const row = p.body?.interactive?.list_reply;
  const base = {
    providerMessageId: p.id,
    fromE164: p.from.phone_number,
    channel: CHANNELS[p.type],
    ...(p.autoresponse_type ? { autoresponse: p.autoresponse_type } : {}),
  };
  let message: InboundMessage;
  if (tap !== undefined) {
    message = { ...base, type: "button", buttonId: tap.postback_data, text: tap.text ?? "" };
  } else if (button !== undefined) {
    message = { ...base, type: "button", buttonId: button.id, text: button.title ?? "" };
  } else if (row !== undefined) {
    message = { ...base, type: "list", listRowId: row.id, text: row.title ?? "" };
  } else {
    // Media is copied to R2 in slice 2; until then a photo arrives as its caption, typed media.
    const media = (p.media?.length ?? 0) > 0;
    const text = p.text ?? p.body?.text?.body ?? "";
    if (!media && text.trim() === "") return { kind: "ignore", reason: "unsupported_type" };
    message = { ...base, type: media ? "media" : "text", text };
  }
  return { kind: "message", message };
}
