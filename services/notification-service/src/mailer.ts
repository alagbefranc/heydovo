import type { Email, Mailer } from "./deps";

/**
 * Cloudflare Email Service through the Worker's `send_email` binding (EMAIL), never Telnyx
 * (D-076). The builder form, so the platform writes the MIME message and its headers: nothing we
 * pass can add a header. The subject is still kept to one line, and the recipient to one address.
 * A definite refusal (ours, a malformed argument, or one of Email Service's codes below) throws
 * `MailRefused`: the email was not taken. Anything else (a timeout, `E_INTERNAL_SERVER_ERROR`,
 * `E_DELIVERY_FAILED`) is rethrown as is: Email Service may have taken it. Neither the address nor
 * the text is ever put in an error or a log.
 */

const ONE_ADDRESS = /^[^\s<>",;]+@[^\s<>",;@]+$/;

/** Email Service's codes for a send it refused (developers.cloudflare.com/email-service, Workers API). */
const REFUSALS = new Set([
  "E_VALIDATION_ERROR",
  "E_FIELD_MISSING",
  "E_TOO_MANY_RECIPIENTS",
  "E_TOO_MANY_ATTACHMENTS",
  "E_SENDER_NOT_VERIFIED",
  "E_SENDER_DOMAIN_NOT_AVAILABLE",
  "E_SENDER_DOMAIN_NOT_CONFIGURED",
  "E_EMAIL_SENDING_NOT_READY",
  "E_RECIPIENT_NOT_ALLOWED",
  "E_RECIPIENT_PLAN_RESTRICTED",
  "E_RECIPIENT_SUPPRESSED",
  "E_ACCOUNT_SUSPENDED",
  "E_CONTENT_TOO_LARGE",
  "E_RATE_LIMIT_EXCEEDED",
  "E_DAILY_LIMIT_EXCEEDED",
  "E_HEADER_NOT_ALLOWED",
  "E_HEADER_USE_API_FIELD",
  "E_HEADER_VALUE_INVALID",
  "E_HEADER_VALUE_TOO_LONG",
  "E_HEADER_NAME_INVALID",
  "E_HEADERS_TOO_LARGE",
  "E_HEADERS_TOO_MANY",
]);

/** The email was definitely not taken: a retry with the same key may send. */
export class MailRefused extends Error {
  override name = "MailRefused";
}

export function cloudflareMailer(binding: SendEmail): Mailer {
  return {
    async send(email: Email) {
      if (!ONE_ADDRESS.test(email.to) || /[\r\n]/.test(email.subject)) {
        throw new MailRefused("malformed recipient or subject");
      }
      try {
        const result = await binding.send({
          from: { email: email.from, name: "Hey Dovo" },
          to: email.to,
          subject: email.subject,
          text: email.text,
        });
        return { messageId: result.messageId };
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (error instanceof TypeError || (typeof code === "string" && REFUSALS.has(code))) {
          throw new MailRefused(typeof code === "string" ? code : "malformed argument");
        }
        throw error;
      }
    },
  };
}
