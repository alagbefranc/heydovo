import { z } from "zod";

import { BaseEnv } from "./lib/env";

/** This Worker's variables (docs/ENV.md, order-booking-service), checked at start-up (rule 8). */
export const Config = BaseEnv.extend({
  // A Worker secret (docs/ENV.md), at least 32 printable characters; never logged.
  PICKUP_ATTEMPT_KEY: z
    .string()
    .regex(/^[\x21-\x7e]{32,512}$/)
    .optional(),
});

export type Config = z.output<typeof Config>;
