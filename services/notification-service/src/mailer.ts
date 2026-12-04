import type { Email, Mailer } from "./deps";

/**
 * Cloudflare Email Service through the Worker's `send_email` binding (EMAIL), never Telnyx
 * (D-076). The builder form, so the platform writes the MIME message and its headers: nothing we
 * pass can add a header. The subject is still kept to one line, and the recipient to one address.
 * A refusal or failure throws: the caller treats the email as not sent. Neither the address nor
 * the text is ever put in an error or a log.
 */

const ONE_ADDRESS = /^[^\s<>",;]+@[^\s<>",;@]+$/;

export function cloudflareMailer(binding: SendEmail): Mailer {
  return {
    async send(email: Email) {
      if (!ONE_ADDRESS.test(email.to) || /[\r\n]/.test(email.subject)) {
        throw new Error("refused: malformed recipient or subject");
      }
      const result = await binding.send({
        from: { email: email.from, name: "Hey Dovo" },
        to: email.to,
        subject: email.subject,
        text: email.text,
      });
      return { messageId: result.messageId };
    },
  };
}
