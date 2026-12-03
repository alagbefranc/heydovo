import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, user-service), checked at start-up (rule 8).
 * - MAPS_API_KEY: the Mapbox access token for geocoding (D-103), a Worker secret held by this
 *   Worker only. A Mapbox token's shape (`pk.` or `sk.`, then its body), so a malformed value
 *   refuses to serve. Without it the Worker serves everything else and only `addAddress` answers
 *   UNAVAILABLE (src/index.ts). Never logged, never in a logged URL (src/mapbox.ts).
 */
export const Config = BaseEnv.extend({
  MAPS_API_KEY: z
    .string()
    .regex(/^[ps]k\.[A-Za-z0-9._-]{20,500}$/)
    .optional(),
});

export type Config = z.output<typeof Config>;
