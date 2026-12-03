import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, messaging-gateway), checked at start-up (rule 8): a
 * missing or malformed one refuses to serve, naming the variable, never its value.
 * - TELNYX_PUBLIC_KEY: Telnyx's webhook public key (Ed25519, base64 of 32 bytes), a var.
 * - OPT_OUT_HASH_KEY: the key of the opt-outs' keyed hash (docs/ALGORITHMS.md §22), a secret;
 *   the same shape as auth-security's peppers (32 to 512 printable ASCII characters, no space).
 *   Changing it forgets every opt-out, so it is never rotated without re-hashing.
 */
export const Config = BaseEnv.extend({
  TELNYX_PUBLIC_KEY: z.string().regex(/^[A-Za-z0-9+/]{43}=$/),
  OPT_OUT_HASH_KEY: z.string().regex(/^[\x21-\x7e]{32,512}$/),
});

export type Config = z.output<typeof Config>;
