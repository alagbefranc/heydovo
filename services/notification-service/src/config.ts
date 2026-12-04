import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, notification-service), checked at start-up (rule 8).
 * - EMAIL_HASH_KEY_V1 … EMAIL_HASH_KEY_V9 (D-094 item 1, D-095 item 2): the keys of the email
 *   address's keyed hash, Worker secrets held only by auth-security and this service, the same
 *   shape as auth-security's (32 to 512 printable ASCII characters, no space). A malformed value
 *   refuses to serve; with none set the Worker serves everything else and only the two security
 *   emails answer UNAVAILABLE. Rollout: a new version is set here first, then on auth-security.
 * - NEW_ORDER_ALERTS ("on" | "off", default "off"): the vendor's new-order alert and reminder
 *   (§17). Kept off until auth-security's action tokens are bound to this Worker.
 * The From addresses are fixed in packages/contracts (`EMAIL_SENDERS`); the EMAIL binding names no
 * address (infra/bindings/allow-list.json).
 */
const HashKey = z
  .string()
  .regex(/^[\x21-\x7e]{32,512}$/)
  .optional();

export const Config = BaseEnv.extend({
  /** The new-order alerts' feature flag (src/deps.ts Flags); another value refuses to serve. */
  NEW_ORDER_ALERTS: z.enum(["on", "off"]).default("off"),
  EMAIL_HASH_KEY_V1: HashKey,
  EMAIL_HASH_KEY_V2: HashKey,
  EMAIL_HASH_KEY_V3: HashKey,
  EMAIL_HASH_KEY_V4: HashKey,
  EMAIL_HASH_KEY_V5: HashKey,
  EMAIL_HASH_KEY_V6: HashKey,
  EMAIL_HASH_KEY_V7: HashKey,
  EMAIL_HASH_KEY_V8: HashKey,
  EMAIL_HASH_KEY_V9: HashKey,
});

export type Config = z.output<typeof Config>;
