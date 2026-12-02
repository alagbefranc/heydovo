import { z } from "zod";

import { BaseEnv } from "./lib/env";

/**
 * This Worker's variables (docs/ENV.md, auth-security-service), checked at start-up (rule 8).
 * - SUPABASE_URL: the project's base URL (an origin, no path). The session checks require a JWT's
 *   `iss` to be `<SUPABASE_URL>/auth/v1`.
 * - SUPABASE_JWKS_URL: the project's public signing keys; on the same origin as SUPABASE_URL, so a
 *   misconfiguration cannot point the key fetch somewhere else.
 * - SUPABASE_PUBLISHABLE_KEY: the project's publishable key (`sb_publishable_…`), a public value,
 *   sent as `apikey` with the live-session check (src/live-session.ts; D-083 item 3, D-084 item 1).
 *   Only that shape is accepted, so a secret key (`sb_secret_…`) put here by mistake refuses to
 *   serve. When it is absent the Worker still serves `resolveLink`; only the session checks need
 *   it, and they answer UNAVAILABLE (logged at error) until it is set (src/index.ts).
 * Plain http is allowed only for a local Supabase in local development. Slices 1 and 1b read no secret:
 * PIN_PEPPER_V1, OTP_PEPPER and TURNSTILE_SECRET_KEY join this schema with the code that uses them.
 */
const SupabaseOrigin = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  return url.origin === value && url.username === "" && url.password === "";
}, "must be an origin without a path");

export const Config = BaseEnv.extend({
  SUPABASE_URL: SupabaseOrigin,
  SUPABASE_JWKS_URL: z.url({ protocol: /^https?$/ }),
  SUPABASE_PUBLISHABLE_KEY: z
    .string()
    .regex(/^sb_publishable_[A-Za-z0-9_-]{8,200}$/)
    .optional(),
}).superRefine((env, ctx) => {
  const local = env.ENVIRONMENT === "local";
  if (!local && !env.SUPABASE_URL.startsWith("https://")) {
    ctx.addIssue({ code: "custom", path: ["SUPABASE_URL"], message: "https only" });
  }
  let jwks: URL | undefined;
  try {
    jwks = new URL(env.SUPABASE_JWKS_URL);
  } catch {
    jwks = undefined;
  }
  if (
    jwks?.origin !== env.SUPABASE_URL ||
    (!local && jwks.protocol !== "https:") ||
    jwks.search !== "" ||
    jwks.hash !== ""
  ) {
    ctx.addIssue({ code: "custom", path: ["SUPABASE_JWKS_URL"], message: "invalid" });
  }
});

export type Config = z.output<typeof Config>;
