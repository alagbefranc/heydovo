import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, vendor-service), checked at start-up (rule 8).
 * - SUPABASE_URL: the project's base URL (an origin, no path); https outside local development.
 * - SUPABASE_SECRET_KEY: the server-side key (`sb_secret_…`) that writes a new vendor owner's
 *   `app_metadata` (docs/AUTH.md §3, D-023) and reads the owner's confirmed email for
 *   `getPayoutContact` (D-128 item 5). A Worker secret, sent only to SUPABASE_URL, never logged.
 *   Both or neither: without them the Worker serves everything else and only `apply` and
 *   `getPayoutContact` answer UNAVAILABLE.
 */
export const Config = BaseEnv.extend({
  SUPABASE_URL: z
    .url({ protocol: /^https?$/ })
    .refine((url) => {
      const parsed = new URL(url);
      return parsed.pathname === "/" && parsed.search === "" && parsed.hash === "";
    })
    .optional(),
  SUPABASE_SECRET_KEY: z
    .string()
    .regex(/^sb_secret_[A-Za-z0-9_-]{8,200}$/)
    .optional(),
}).superRefine((env, ctx) => {
  if ((env.SUPABASE_URL === undefined) !== (env.SUPABASE_SECRET_KEY === undefined)) {
    ctx.addIssue({ code: "custom", path: ["SUPABASE_SECRET_KEY"], message: "both or neither" });
  }
  if (env.ENVIRONMENT !== "local" && env.SUPABASE_URL?.startsWith("http://") === true) {
    ctx.addIssue({ code: "custom", path: ["SUPABASE_URL"], message: "https only" });
  }
});

export type Config = z.output<typeof Config>;
