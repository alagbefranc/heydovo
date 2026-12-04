import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, delivery-service), checked at start-up (rule 8). The Uber
 * Direct secrets are optional: without all three the Worker serves everything else and quote and
 * book answer UNAVAILABLE (src/index.ts). Never logged.
 */
export const Config = BaseEnv.extend({
  UBER_DIRECT_CLIENT_ID: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,200}$/)
    .optional(),
  UBER_DIRECT_CLIENT_SECRET: z.string().min(8).max(500).optional(),
  UBER_DIRECT_CUSTOMER_ID: z.uuid().optional(),
});

export type Config = z.output<typeof Config>;
