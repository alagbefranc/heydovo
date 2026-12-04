import type { z } from "zod";

import { BaseEnv } from "./lib/env";

/** This Worker's variables (docs/ENV.md, order-booking-service), checked at start-up (rule 8). */
export const Config = BaseEnv;

export type Config = z.output<typeof Config>;
