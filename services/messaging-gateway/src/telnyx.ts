import { E164 } from "@heydovo/contracts";
import { z } from "zod";

import type { Channel, DeliveredChannel, InboundType, OutboundStatus } from "./store";

/**
 * Reads a verified Telnyx messaging-profile webhook (fields from the telnyx-messaging-javascript
 * skill's inbound-message reference). Only `message.received` with `direction: inbound` is a
 * message; `message.sent` and `message.finalized` with `direction: outbound` are receipts of our
 * own sends (slice 2; the skill's delivery-update reference and Telnyx's RCS webhook guide:
 * `to[0].status`, `errors[0].code`, `payload.type` the channel that carried it). Never both: our
 * own sends are never read as a person's message. Replies, from Telnyx's answers (docs/design/telnyx-assistant.md Q6):
 * RCS taps in `payload.body.suggestion_response.postback_data` (`rcs-rich-card-product-catalog`
 * sends them); WhatsApp buttons and lists in `payload.body.interactive.button_reply.id` /
 * `list_reply.id` (adapted from `whatsapp-grocery-delivery-nodejs`, which reads the same fields).
 */

const MAX_TEXT = 4096;

const Reply = z.looseObject({
  id: z.string().min(1).max(200),
  title: z.string().max(MAX_TEXT).optional(),
});

/** A photo's place in the webhook: MMS `media[]`, WhatsApp `body.<type>`, RCS `body.user_file`. */
const MmsMedia = z.looseObject({
  url: z.string().max(2048).optional(),
  content_type: z.string().max(100).nullish(),
  size: z.number().nullish(),
});
const WhatsAppMedia = z.looseObject({
  url: z.string().max(2048).optional(),
  id: z.string().max(128).optional(),
  mime_type: z.string().max(100).optional(),
});
const RcsFile = z.looseObject({
  payload: z.looseObject({
    file_uri: z.string().max(2048),
    mime_type: z.string().max(100).optional(),
    file_size_bytes: z.number().optional(),
  }),
});

const Payload = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9-]{1,128}$/),
  direction: z.literal("inbound"),
  type: z.enum(["SMS", "MMS", "RCS", "WHATSAPP"]),
  from: z.looseObject({ phone_number: E164 }),
  text: z.string().max(MAX_TEXT).nullish(),
  media: z.array(MmsMedia).max(10).nullish(),
  autoresponse_type: z.string().max(40).nullish(),
  body: z
    .looseObject({
      type: z.string().max(40).optional(),
      // WhatsApp `text.body`; RCS `text` is the string itself (Telnyx's RCS webhook guide).
      text: z
        .union([z.string().max(MAX_TEXT), z.looseObject({ body: z.string().max(MAX_TEXT) })])
        .optional(),
      image: WhatsAppMedia.optional(),
      video: WhatsAppMedia.optional(),
      document: WhatsAppMedia.optional(),
      user_file: RcsFile.optional(),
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

const Receipt = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9-]{1,128}$/),
  direction: z.literal("outbound"),
  type: z.string().max(20).optional(),
  to: z
    .array(z.looseObject({ status: z.string().max(40).optional() }))
    .max(10)
    .optional(),
  errors: z
    .array(z.looseObject({ code: z.unknown() }))
    .max(20)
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

/** A photo to copy into R2: a Telnyx-hosted URL, or a WhatsApp media id to fetch by. */
export interface MediaItem {
  url?: string | undefined;
  whatsappId?: string | undefined;
  contentType?: string | undefined;
  size?: number | undefined;
}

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
  /** Provider locations of the photos, held in memory only (copied to R2, never stored). */
  media: MediaItem[];
}

/** A receipt of one of our sends. */
export interface ReceiptEvent {
  providerMessageId: string;
  status: OutboundStatus;
  channel?: DeliveredChannel | undefined;
  /** Telnyx's error code (digits), never its text. */
  errorCode?: string | undefined;
}

const DELIVERED: Record<string, DeliveredChannel> = {
  SMS: "sms",
  MMS: "mms",
  RCS: "rcs",
  WHATSAPP: "whatsapp",
};

/** Telnyx's per-recipient status → ours; `read`, `queued`, `sending` and the rest move nothing. */
const STATUS: Record<string, OutboundStatus> = {
  sent: "sent",
  delivered: "delivered",
  delivery_failed: "failed",
  sending_failed: "failed",
  delivery_unconfirmed: "unconfirmed",
};

/**
 * `not_inbound`: a receipt or another event (expected). The rest are warnings: `unreadable` (not a
 * Telnyx event), `invalid_payload` (a message failing the schema), `unsupported_type` (a WhatsApp
 * location, sticker, audio, reaction or other kind slice 2 types, or a message with no words).
 */
export type IgnoreReason =
  "not_inbound" | "unreadable" | "invalid_payload" | "unsupported_type" | "no_status";

/** WhatsApp body types read in slice 1; anything else is dropped until slice 2 types it. */
const WHATSAPP_TYPES = new Set(["text", "interactive", "image", "video", "document"]);

export type Parsed =
  | { kind: "ignore"; reason: IgnoreReason }
  | { kind: "message"; message: InboundMessage }
  | { kind: "receipt"; receipt: ReceiptEvent };

function parseReceipt(payload: unknown): Parsed {
  const parsed = Receipt.safeParse(payload);
  if (!parsed.success) return { kind: "ignore", reason: "invalid_payload" };
  const p = parsed.data;
  const status = STATUS[p.to?.[0]?.status ?? ""];
  if (status === undefined) return { kind: "ignore", reason: "no_status" };
  const code = p.errors?.[0]?.code;
  return {
    kind: "receipt",
    receipt: {
      providerMessageId: p.id,
      status,
      channel: DELIVERED[(p.type ?? "").toUpperCase()],
      errorCode: typeof code === "string" && /^\d{1,10}$/.test(code) ? code : undefined,
    },
  };
}

const PHOTO_BODIES = ["image", "video", "document"] as const;

export function parseInbound(json: unknown): Parsed {
  const event = Event.safeParse(json);
  if (!event.success) return { kind: "ignore", reason: "unreadable" };
  const { event_type: type, payload } = event.data.data;
  const direction = (payload as { direction?: unknown } | null)?.direction;
  if ((type === "message.sent" || type === "message.finalized") && direction === "outbound") {
    return parseReceipt(payload);
  }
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
    media: [] as MediaItem[],
  };
  let message: InboundMessage;
  if (tap !== undefined) {
    message = { ...base, type: "button", buttonId: tap.postback_data, text: tap.text ?? "" };
  } else if (button !== undefined) {
    message = { ...base, type: "button", buttonId: button.id, text: button.title ?? "" };
  } else if (row !== undefined) {
    message = { ...base, type: "list", listRowId: row.id, text: row.title ?? "" };
  } else {
    const media: MediaItem[] = (p.media ?? []).map((m) => ({
      url: m.url,
      contentType: m.content_type ?? undefined,
      size: m.size ?? undefined,
    }));
    for (const kind of PHOTO_BODIES) {
      const item = p.body?.[kind];
      if (item !== undefined) {
        media.push({ url: item.url, whatsappId: item.id, contentType: item.mime_type });
      }
    }
    const file = p.body?.user_file?.payload;
    if (file !== undefined) {
      media.push({ url: file.file_uri, contentType: file.mime_type, size: file.file_size_bytes });
    }
    const bodyText = p.body?.text;
    let captions: string | undefined;
    for (const kind of PHOTO_BODIES) {
      const caption: unknown = p.body?.[kind]?.["caption"];
      if (captions === undefined && typeof caption === "string") captions = caption;
    }
    const text =
      p.text ??
      (typeof bodyText === "string" ? bodyText : bodyText?.body) ??
      captions?.slice(0, MAX_TEXT) ??
      "";
    if (media.length === 0 && text.trim() === "") {
      return { kind: "ignore", reason: "unsupported_type" };
    }
    message = { ...base, type: media.length > 0 ? "media" : "text", text, media };
  }
  return { kind: "message", message };
}
