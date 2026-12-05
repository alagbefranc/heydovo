import { Province } from "@heydovo/contracts";
import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, user-service), checked at start-up (rule 8).
 * - MAPS_API_KEY: the Mapbox access token for geocoding (D-103), a Worker secret held by this
 *   Worker only. A Mapbox token's shape (`pk.` or `sk.`, then its body), so a malformed value
 *   refuses to serve. Without it the Worker serves everything else and only `addAddress` answers
 *   UNAVAILABLE (src/index.ts). Never logged, never in a logged URL (src/mapbox.ts).
 * - SERVED_CITIES_STAGING (D-141): the cities served on staging, comma-separated `PROVINCE:city`
 *   (city in lower case, as delivery-service's regions), e.g. `ON:toronto`. Read only when
 *   ENVIRONMENT is staging (src/deps.ts `servedAreaFor`); a malformed value refuses to serve.
 */
// Words of lower-case letters joined by one separator (". " too), so no entry has a stray space.
const CITY = `(?:${Province.options.join("|")}):\\p{Ll}+(?:(?:\\. |[ .'-])\\p{Ll}+)*`;

export const Config = BaseEnv.extend({
  MAPS_API_KEY: z
    .string()
    .regex(/^[ps]k\.[A-Za-z0-9._-]{20,500}$/)
    .optional(),
  SERVED_CITIES_STAGING: z
    .string()
    .max(2000)
    .regex(new RegExp(`^${CITY}(?:,${CITY})*$`, "u"))
    .transform((value) => value.split(","))
    .optional(),
});

export type Config = z.output<typeof Config>;
