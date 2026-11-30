/**
 * A plain-text email as the raw RFC 5322 message Cloudflare's send_email binding takes. Alerts are
 * ASCII only, and every header value is cleaned of line breaks, so no text in a subject (a hostname,
 * an extension name) can add a header.
 */

const clean = (value: string): string =>
  value
    .replace(/[\r\n]+/g, " ")
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, 200);

export interface RawMessage {
  from: string;
  to: string;
  subject: string;
  lines: readonly string[];
  now: Date;
  messageId: string;
}

export function buildRaw({ from, to, subject, lines, now, messageId }: RawMessage): string {
  const body = lines.map(clean).join("\r\n");
  return [
    `From: Hey Dovo monitor <${clean(from)}>`,
    `To: <${clean(to)}>`,
    `Subject: [Hey Dovo staging] ${clean(subject)}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: <${clean(messageId)}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=us-ascii",
    "Content-Transfer-Encoding: 7bit",
    "",
    body,
    "",
  ].join("\r\n");
}
