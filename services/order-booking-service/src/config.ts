import { z } from "zod";

import { BaseEnv } from "./lib/env";
import { UnconfirmedTaxTable } from "./tax";

/** This Worker's variables (docs/ENV.md, order-booking-service), checked at start-up (rule 8). */
export const Config = BaseEnv.extend({
  // A Worker secret (docs/ENV.md), at least 32 printable characters; never logged.
  PICKUP_ATTEMPT_KEY: z
    .string()
    .regex(/^[\x21-\x7e]{32,512}$/)
    .optional(),
  // D-138 item 1: the unconfirmed tax table (JSON, src/tax.ts); never in production.
  TAX_RATES_UNCONFIRMED: z
    .string()
    .transform((text, ctx) => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        ctx.addIssue({ code: "custom", message: "invalid" });
        return z.NEVER;
      }
    })
    .pipe(UnconfirmedTaxTable)
    .optional(),
  // D-156 (step 6): the Vault's default card decides a PIN plan; "false" keeps every order on a
  // payment link (docs/ENV.md). On for staging only. Any other value stops the Worker here.
  VAULT_ENABLED: z.enum(["true", "false"]).default("false"),
  // Step 6 (the owner, 2026-12-07; D-159): an approval with Dovo Points confirms an order only when
  // "true". Off everywhere, staging included, until the wallet's partial paths take points right.
  POINTS_ENABLED: z.enum(["true", "false"]).default("false"),
  // Trades bookings' lifecycle (the design doc's flag; D-173): a new booking (its draft and YES), a
  // booking's cancel, the hold deadline and erasure for bookings only when "true". Payment safety
  // (the slot checked before BOOKED, a paid booking never expired, every refund) and the slot's
  // release run whatever its value.
  BOOKINGS_LIFECYCLE_ENABLED: z.enum(["true", "false"]).default("false"),
  // D-241 (D-264): pickup or a refund offered when the couriers keep refusing a ready order, what
  // answers and ends that offer, and staff's `cause: "no_courier"`, only when "true". Off everywhere.
  NO_COURIER_OFFER_ENABLED: z.enum(["true", "false"]).default("false"),
  // D-141: staging's sample shops that accept on their own (comma-separated vendor ids, src/auto.ts);
  // ignored anywhere but staging, refused in production.
  AUTO_ACCEPT_VENDOR_IDS: z
    .string()
    .transform((text) => text.split(",").map((id) => id.trim()))
    .pipe(z.array(z.uuid()).min(1).max(20))
    .optional(),
})
  .refine((env) => env.ENVIRONMENT !== "prod" || env.TAX_RATES_UNCONFIRMED === undefined, {
    path: ["TAX_RATES_UNCONFIRMED"],
    message: "not in production",
  })
  .refine((env) => env.ENVIRONMENT !== "prod" || env.AUTO_ACCEPT_VENDOR_IDS === undefined, {
    path: ["AUTO_ACCEPT_VENDOR_IDS"],
    message: "not in production",
  });

export type Config = z.output<typeof Config>;
