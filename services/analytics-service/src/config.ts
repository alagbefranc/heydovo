import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * Enough different characters, and not one piece over and over: a random key of 32 hexadecimal
 * digits, the least varied one that fits, has 8 or more but for once in tens of millions.
 */
const looksRandom = (key: string): boolean => new Set(key).size >= 8 && !/^(.+?)\1+$/.test(key);

/**
 * This Worker's variables (docs/ENV.md, analytics-service), checked at start-up (rule 8).
 * - PSEUDONYM_KEY_V1 … PSEUDONYM_KEY_V9: the keys of the pseudonyms (src/pseudonym.ts), Worker
 *   secrets held by this service alone, versioned like EMAIL_HASH_KEY (D-095 item 2): 32 to 512
 *   printable ASCII characters, no space, and not a placeholder (`looksRandom`). A malformed value
 *   refuses to serve, and so does having none: without a key no fact can be stored. Rotation: add
 *   the next version and keep the old one until the facts from before have aged out (CLAUDE.md).
 */
const Key = z
  .string()
  .regex(/^[\x21-\x7e]{32,512}$/)
  .refine(looksRandom, { message: "not a random key" })
  .optional();

export const Config = BaseEnv.extend({
  PSEUDONYM_KEY_V1: Key,
  PSEUDONYM_KEY_V2: Key,
  PSEUDONYM_KEY_V3: Key,
  PSEUDONYM_KEY_V4: Key,
  PSEUDONYM_KEY_V5: Key,
  PSEUDONYM_KEY_V6: Key,
  PSEUDONYM_KEY_V7: Key,
  PSEUDONYM_KEY_V8: Key,
  PSEUDONYM_KEY_V9: Key,
}).refine(
  (env) => Object.entries(env).some(([k, v]) => k.startsWith("PSEUDONYM_KEY_") && v !== undefined),
  { message: "at least one PSEUDONYM_KEY_V1 … V9", path: ["PSEUDONYM_KEY_V1"] },
);

export type Config = z.output<typeof Config>;
