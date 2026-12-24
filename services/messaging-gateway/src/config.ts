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
 * - IMESSAGE_ENABLED (D-162): "true" or "false" (the default), a var. Off, the three Blooio values
 *   are optional; on, each is required. BLOOIO_LINE_API_KEY and BLOOIO_WEBHOOK_SECRET are secrets
 *   (the line's own key, never the build tool's `BLOOIO_API_KEY`, D-160; on staging, by the owner's
 *   choice, that same test key until D-162 reading 7's gate); BLOOIO_CHANNEL_ID, the
 *   line's `ch_…` id, a var. With the flag off and the secret set, the route verifies and takes
 *   nothing; without the secret it answers 404.
 * - BLOOIO_LINE_NUMBER_E164: the line's own number, optional, so Dovo never talks to itself
 *   (`ownNumbers` below). Unset, only that check is skipped (src/index.ts says so once).
 */
const BLOOIO_REQUIRED = [
  "BLOOIO_LINE_API_KEY",
  "BLOOIO_WEBHOOK_SECRET",
  "BLOOIO_CHANNEL_ID",
] as const;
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

/** An optional value where `""` (a placeholder) counts as unset, so it never stops the Worker. */
const unsetIfEmpty = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema.optional());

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
  IMESSAGE_ENABLED: z.enum(["true", "false"]).default("false"),
  BLOOIO_LINE_API_KEY: unsetIfEmpty(z.string().regex(/^[\x21-\x7e]{20,512}$/)),
  BLOOIO_WEBHOOK_SECRET: unsetIfEmpty(z.string().regex(/^[\x21-\x7e]{16,512}$/)),
  BLOOIO_CHANNEL_ID: unsetIfEmpty(z.string().regex(/^ch_[A-Za-z0-9_-]{1,120}$/)),
  BLOOIO_LINE_NUMBER_E164: unsetIfEmpty(E164),
}).superRefine((env, ctx) => {
  if (env.IMESSAGE_ENABLED !== "true") return;
  for (const name of BLOOIO_REQUIRED) {
    if (env[name] === undefined) ctx.addIssue({ code: "custom", path: [name], message: "missing" });
  }
});

export type Config = z.output<typeof Config>;

/** Dovo's own numbers: nothing from them is taken and nothing is sent to them. */
export function ownNumbers(config: Config): readonly string[] {
  const line = config.BLOOIO_LINE_NUMBER_E164;
  return line === undefined ? [config.HEYDOVO_NUMBER_E164] : [config.HEYDOVO_NUMBER_E164, line];
}
