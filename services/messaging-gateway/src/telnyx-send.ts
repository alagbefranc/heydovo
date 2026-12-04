import type { DeliveredChannel } from "./store";

/**
 * Sending through Telnyx with fetch (no SDK; D-110 item 6, the samples adapted):
 * - SMS: `POST /v2/messages` (`send-sms-notifications-nodejs`).
 * - RCS: `POST /v2/messages/rcs` with `agent_message.content_message` (text and suggestions) and
 *   `sms_fallback` (Telnyx's RCS guide, "Automatic SMS fallback"; suggestions as in
 *   `rcs-rich-card-product-catalog-python`): a phone without RCS gets the plain text by SMS, and
 *   Telnyx's answer says which it used (`data.type` RCS or SMS).
 * - WhatsApp: `POST /v2/messages/whatsapp` with `whatsapp_message` (`whatsapp-grocery-delivery-
 *   nodejs` whatsapp.js: text, interactive button and list; cta_url, location request, template
 *   and `biz_opaque_callback_data` from Telnyx's WhatsApp guide).
 * The key goes only to api.telnyx.com. Every call has a 10 s timeout. An answer is reduced to the
 * provider's id, the channel and an error code: Telnyx's error text can echo the number, so it is
 * never kept (its title is only tested for STOP, below).
 * - Retried later (`transient`): 429 and 503, which mean Telnyx did not take the message.
 * - `ambiguous`: no answer (a timeout, a lost connection) or another 5xx. Telnyx may have sent it,
 *   and `POST /v2/messages` documents no idempotency key (only the WhatsApp assistant-template
 *   endpoint takes `Idempotency-Key`), so it is never sent again automatically.
 * - `stop`: a 40300 whose title is Telnyx's STOP refusal ("Blocked due to STOP message"); Telnyx's
 *   docs also use 40300 for a number not on the messaging profile, which is not an opt-out.
 */

export const TELNYX_API = "https://api.telnyx.com/v2";
const TIMEOUT_MS = 10_000;

export interface SenderConfig {
  apiKey: string;
  from: string;
  messagingProfileId: string;
  /** Empty: no approved RCS agent, so texts go by SMS. */
  rcsAgentId: string;
}

export type SendOutcome =
  /** No `providerMessageId`: accepted, but its receipts cannot be matched. */
  | { ok: true; providerMessageId?: string | undefined; channel: DeliveredChannel }
  | {
      ok: false;
      code: string;
      /** Telnyx did not take it (429, 503): worth another try later. */
      transient: boolean;
      /** No answer or another 5xx: it may have been sent; never sent again automatically. */
      ambiguous?: true;
      /** A synchronous 40300 that Telnyx titles as a STOP opt-out. */
      stop?: true;
    };

export interface Reply {
  id: string;
  label: string;
}

export interface Outgoing {
  to: string;
  /** The complete plain text: it must work alone on SMS, link included. */
  text: string;
  buttons?: readonly Reply[] | undefined;
  linkButton?: { label: string; url: string } | undefined;
  list?:
    | {
        buttonLabel: string;
        rows: readonly { id: string; title: string; description?: string | undefined }[];
      }
    | undefined;
  locationRequest?: boolean | undefined;
}

export interface WhatsAppTemplate {
  name: string;
  language: "en" | "fr";
  params: readonly string[];
}

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

const CHANNELS: Record<string, DeliveredChannel> = {
  SMS: "sms",
  MMS: "mms",
  RCS: "rcs",
  WHATSAPP: "whatsapp",
};

/** WhatsApp limits: interactive body 1024 characters (text messages 4096). */
const INTERACTIVE_BODY = 1024;

export interface Sender {
  sms(message: Outgoing): Promise<SendOutcome>;
  rcs(message: Outgoing): Promise<SendOutcome>;
  whatsapp(message: Outgoing, callbackId: string): Promise<SendOutcome>;
  whatsappTemplate(
    to: string,
    template: WhatsAppTemplate,
    callbackId: string,
  ): Promise<SendOutcome>;
}

/**
 * The plain text with the link button's URL added when the text lacks it, so a fallback SMS is
 * always complete (D-074: the one-tap link on ready and pause).
 */
export function plainText(message: Outgoing): string {
  const link = message.linkButton;
  if (link === undefined || message.text.includes(link.url)) return message.text;
  return `${message.text}\n${link.label}: ${link.url}`;
}

export function telnyxSender(config: SenderConfig, fetcher: Fetch): Sender {
  const post = async (path: string, body: unknown): Promise<SendOutcome> => {
    let response: Response;
    try {
      response = await fetcher(`${TELNYX_API}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        // Never follow: the number, text and key go only to api.telnyx.com; a 3xx is a plain
        // failure ("error" is not supported by workerd).
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return { ok: false, code: "provider_unreachable", transient: false, ambiguous: true };
    }
    const answer = (await response.json().catch(() => undefined)) as
      | {
          data?: { id?: unknown; type?: unknown };
          errors?: { code?: unknown; title?: unknown }[];
        }
      | undefined;
    if (response.ok) {
      const id = answer?.data?.id;
      const type = answer?.data?.type;
      const channel = typeof type === "string" ? CHANNELS[type.toUpperCase()] : undefined;
      return {
        ok: true,
        providerMessageId:
          typeof id === "string" && /^[A-Za-z0-9-]{1,128}$/.test(id) ? id : undefined,
        channel: channel ?? fallbackChannel(path),
      };
    }
    const raw = answer?.errors?.[0]?.code;
    const code =
      typeof raw === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(raw)
        ? raw
        : `http_${String(response.status)}`;
    if (response.status === 429 || response.status === 503)
      return { ok: false, code, transient: true };
    if (response.status >= 500) return { ok: false, code, transient: false, ambiguous: true };
    const title = answer?.errors?.[0]?.title;
    const stop = code === "40300" && typeof title === "string" && /\bSTOP\b/.test(title);
    return stop
      ? { ok: false, code, transient: false, stop: true }
      : { ok: false, code, transient: false };
  };

  const fallbackChannel = (path: string): DeliveredChannel =>
    path.endsWith("/rcs") ? "rcs" : path.endsWith("/whatsapp") ? "whatsapp" : "sms";

  const sms = (message: Outgoing) =>
    post("/messages", {
      from: config.from,
      to: message.to,
      text: plainText(message),
      messaging_profile_id: config.messagingProfileId,
    });

  return {
    sms,
    rcs(message) {
      if (config.rcsAgentId === "") return sms(message);
      const suggestions = [
        ...(message.buttons ?? []).map((b) => ({ reply: { text: b.label, postback_data: b.id } })),
        ...(message.linkButton === undefined
          ? []
          : [
              {
                action: {
                  text: message.linkButton.label,
                  postback_data: "open_link",
                  open_url_action: { url: message.linkButton.url },
                },
              },
            ]),
      ];
      return post("/messages/rcs", {
        agent_id: config.rcsAgentId,
        to: message.to,
        messaging_profile_id: config.messagingProfileId,
        agent_message: {
          content_message: {
            text: plainText(message),
            ...(suggestions.length > 0 ? { suggestions } : {}),
          },
        },
        sms_fallback: { from: config.from, text: plainText(message) },
      });
    },
    whatsapp(message, callbackId) {
      return post("/messages/whatsapp", {
        from: config.from,
        to: message.to,
        messaging_profile_id: config.messagingProfileId,
        whatsapp_message: { ...whatsappBody(message), biz_opaque_callback_data: callbackId },
      });
    },
    whatsappTemplate(to, template, callbackId) {
      return post("/messages/whatsapp", {
        from: config.from,
        to,
        messaging_profile_id: config.messagingProfileId,
        whatsapp_message: {
          type: "template",
          biz_opaque_callback_data: callbackId,
          template: {
            name: template.name,
            language: { policy: "deterministic", code: template.language },
            components:
              template.params.length === 0
                ? []
                : [
                    {
                      type: "body",
                      parameters: template.params.map((text) => ({ type: "text", text })),
                    },
                  ],
          },
        },
      });
    },
  };
}

/**
 * Our generic message as one WhatsApp message (CLAUDE.md "Interactive messages"). WhatsApp takes
 * one interactive kind per message: reply buttons first (their taps reach our code), then a list,
 * a location request, a link button; the text always carries the link too. A text too long for an
 * interactive body goes as plain text.
 */
function whatsappBody(message: Outgoing): Record<string, unknown> {
  const text = plainText(message);
  const interactive = (body: Record<string, unknown>) => ({
    type: "interactive",
    interactive: { body: { text }, ...body },
  });
  if (text.length <= INTERACTIVE_BODY) {
    if (message.buttons !== undefined && message.buttons.length > 0) {
      return interactive({
        type: "button",
        action: {
          buttons: message.buttons
            .slice(0, 3)
            .map((b) => ({ type: "reply", reply: { id: b.id, title: b.label } })),
        },
      });
    }
    if (message.list !== undefined) {
      return interactive({
        type: "list",
        action: {
          button: message.list.buttonLabel,
          sections: [
            {
              rows: message.list.rows.map((r) => ({
                id: r.id,
                title: r.title,
                ...(r.description === undefined ? {} : { description: r.description }),
              })),
            },
          ],
        },
      });
    }
    if (message.locationRequest === true) {
      return interactive({ type: "location_request_message", action: { name: "send_location" } });
    }
    if (message.linkButton !== undefined) {
      return interactive({
        type: "cta_url",
        action: {
          name: "cta_url",
          parameters: { display_text: message.linkButton.label, url: message.linkButton.url },
        },
      });
    }
  }
  return { type: "text", text: { body: text } };
}
