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
 * - PIN_RESET_EMAIL, READY_PROMPTS ("on" | "off", default "off"): the PIN-reset email and the
 *   "accepted, tell me when it's ready" text. Kept off until auth-security's links are bound here.
 * - VAPID_PUBLIC_KEY (var), VAPID_PRIVATE_KEY (secret, PKCS#8), VAPID_SUBJECT (var): Web Push
 *   (RFC 8292), all three or none; without them no push is sent.
 * - EMAIL_EVENTS_QUEUE (var): the queue Email Service's event subscription (bounces, complaints)
 *   delivers to; a batch from it is read as Email Service events, never as our own events. Unset:
 *   no batch is read as one.
 * The From addresses are fixed in packages/contracts (`EMAIL_SENDERS`); the EMAIL binding names no
 * address (infra/bindings/allow-list.json).
 */
const HashKey = z
  .string()
  .regex(/^[\x21-\x7e]{32,512}$/)
  .optional();

const Flag = z.enum(["on", "off"]).default("off");

export const Config = BaseEnv.extend({
  /** The feature flags (src/deps.ts Flags); another value refuses to serve. */
  NEW_ORDER_ALERTS: Flag,
  PIN_RESET_EMAIL: Flag,
  READY_PROMPTS: Flag,
  VAPID_PUBLIC_KEY: z
    .string()
    .regex(/^B[A-Za-z0-9_-]{86}$/)
    .optional(),
  VAPID_PRIVATE_KEY: z
    .string()
    .regex(/^[A-Za-z0-9_-]{150,250}$/)
    .optional(),
  VAPID_SUBJECT: z
    .string()
    .regex(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/)
    .max(200)
    .optional(),
  EMAIL_EVENTS_QUEUE: z
    .string()
    .regex(/^[a-z0-9-]{1,63}$/)
    .optional(),
  EMAIL_HASH_KEY_V1: HashKey,
  EMAIL_HASH_KEY_V2: HashKey,
  EMAIL_HASH_KEY_V3: HashKey,
  EMAIL_HASH_KEY_V4: HashKey,
  EMAIL_HASH_KEY_V5: HashKey,
  EMAIL_HASH_KEY_V6: HashKey,
  EMAIL_HASH_KEY_V7: HashKey,
  EMAIL_HASH_KEY_V8: HashKey,
  EMAIL_HASH_KEY_V9: HashKey,
}).refine(
  (env) =>
    [env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY, env.VAPID_SUBJECT].every(
      (v) => v === undefined,
    ) ||
    [env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY, env.VAPID_SUBJECT].every((v) => v !== undefined),
  {
    message: "VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT: all three or none",
    path: ["VAPID_PUBLIC_KEY"],
  },
);

export type Config = z.output<typeof Config>;
