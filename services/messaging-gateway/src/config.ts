import { E164 } from "@heydovo/contracts";
import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, messaging-gateway), checked at start-up (rule 8): a
 * missing or malformed one refuses to serve, naming the variable, never its value.
 * - TELNYX_PUBLIC_KEY: Telnyx's webhook public key (Ed25519, base64 of 32 bytes), a var.
 * - OPT_OUT_HASH_KEY: the key of the opt-outs' keyed hash (docs/ALGORITHMS.md §22), a secret;
 *   the same shape as auth-security's peppers (32 to 512 printable ASCII characters, no space).
 *   Changing it forgets every opt-out, so it is never rotated without re-hashing.
 * - TELNYX_API_KEY: the only Telnyx key (D-078 rule 1), a secret.
 * - HEYDOVO_NUMBER_E164, TELNYX_MESSAGING_PROFILE_ID: the sender and its profile, vars.
 * - TELNYX_RCS_AGENT_ID: the RCS agent, a var; empty until the agent is approved, and then texts
 *   go by SMS.
 * - WHATSAPP_TEMPLATES: the approved WhatsApp templates, a var (JSON): template key → language →
 *   `{ name, vars }`, `vars` naming message.send's templateVars in the template's order. Empty
 *   (`{}`) until Meta approves one; then no template is sent.
 */
const TemplateRef = z.object({
  name: z.string().regex(/^[a-z0-9_]{1,512}$/),
  vars: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,39}$/)).max(20),
});

export const WhatsAppTemplates = z.record(
  z.string().regex(/^[a-z][a-z_]*(\.[a-z][a-z_]*)+$/),
  z.object({ en: TemplateRef.optional(), fr: TemplateRef.optional() }),
);
export type WhatsAppTemplates = z.output<typeof WhatsAppTemplates>;

const json = <T extends z.ZodType>(schema: T) =>
  z
    .string()
    .transform((text, ctx) => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        ctx.addIssue({ code: "custom", message: "not JSON" });
        return z.NEVER;
      }
    })
    .pipe(schema);

export const Config = BaseEnv.extend({
  TELNYX_PUBLIC_KEY: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
  OPT_OUT_HASH_KEY: z.string().regex(/^[\x21-\x7e]{32,512}$/),
  TELNYX_API_KEY: z.string().regex(/^[\x21-\x7e]{20,512}$/),
  HEYDOVO_NUMBER_E164: E164,
  TELNYX_MESSAGING_PROFILE_ID: z.uuid(),
  TELNYX_RCS_AGENT_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]{0,128}$/)
    .default(""),
  WHATSAPP_TEMPLATES: json(WhatsAppTemplates).default({}),
});

export type Config = z.output<typeof Config>;
