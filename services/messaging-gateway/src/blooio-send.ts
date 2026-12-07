import { z } from "zod";

import type { Fetch, Outgoing, SendOutcome } from "./telnyx-send";
import { plainText } from "./telnyx-send";

/**
 * Sending on the Blooio iMessage line (D-162 reading 3; Blooio v4 `POST /messages`): the complete
 * plain text (link included, as for SMS: an iMessage line has no buttons) from our channel id to
 * the number. The key (BLOOIO_LINE_API_KEY) goes only to api.blooio.com; 10 s timeout; no
 * redirects. Our outbound row id is Blooio's `Idempotency-Key`, so a retry after no answer returns
 * the first result instead of sending twice (Blooio keeps a key 24 hours, far longer than our
 * retries): no answer and a 5xx are `transient`. A 2xx is sent, with Blooio's id when it reads (a
 * 2xx without one was still taken, so it is never sent again). Blooio's own opt-out refusal
 * (`recipient_opted_out`) is a STOP: recorded, and never sent by another channel (D-162 reading 4).
 * Any 4xx (Blooio's conversation and safety limits are 403, 409 and 429 that a timer never clears)
 * is final, and the caller falls back to Telnyx. Only Blooio's machine code is kept, never its
 * message (which can name the recipient).
 */

const BLOOIO_MESSAGES = "https://api.blooio.com/v4/messages";
const TIMEOUT_MS = 10_000;

export interface LineSender {
  imessage(message: Outgoing, id: string): Promise<SendOutcome>;
}

const Sent = z.looseObject({ id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) });
const Refusal = z.looseObject({
  error: z.looseObject({ code: z.string().regex(/^[a-z][a-z0-9_]{0,40}$/) }),
});

export function blooioSender(
  config: { apiKey: string; channelId: string },
  fetcher: Fetch,
): LineSender {
  return {
    async imessage(message, id) {
      let response: Response;
      try {
        response = await fetcher(BLOOIO_MESSAGES, {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.apiKey}`,
            "content-type": "application/json",
            accept: "application/json",
            "idempotency-key": id,
          },
          body: JSON.stringify({
            from: config.channelId,
            to: message.to,
            text: plainText(message),
          }),
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch {
        return { ok: false, code: "network", transient: true };
      }
      const body: unknown = await response.json().catch(() => undefined);
      if (response.status >= 200 && response.status < 300) {
        const sent = Sent.safeParse(body);
        if (!sent.success) return { ok: true, channel: "imessage" };
        return { ok: true, providerMessageId: sent.data.id, channel: "imessage" };
      }
      if (response.status >= 500)
        return { ok: false, code: `http_${response.status}`, transient: true };
      const refusal = Refusal.safeParse(body);
      const code = refusal.success ? refusal.data.error.code : `http_${response.status}`;
      if (code === "recipient_opted_out") return { ok: false, code, transient: false, stop: true };
      return { ok: false, code, transient: false };
    },
  };
}
