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
 * - PIN_PEPPER_V1 … PIN_PEPPER_V9 (slice 2): the PIN peppers, Worker secrets (docs/ENV.md), versioned;
 *   new hashes use the highest set, and a hash keeps the version it was made with (`pins.pepper_version`).
 *   Staging has its own, separate from production's (D-082 item 4). Each is 32 to 512 printable ASCII
 *   characters with no space (for example 32 random bytes in base64), so an empty or truncated value
 *   refuses to serve. With none set the Worker still serves everything else; only the PIN methods
 *   answer UNAVAILABLE (logged at error), as slice 1b did for the publishable key (src/index.ts).
 * - OTP_PEPPER (slice 3): the key one-time codes are hashed with (HMAC-SHA256 over the challenge id
 *   and the code, src/otp.ts), a Worker secret, the same shape as a PIN pepper. Without it the
 *   Worker serves everything else and only `startOtp`, `verifyOtp`, `startEmailCode` and
 *   `finishEmailCode` answer UNAVAILABLE. Not versioned: a texted code lives 5 minutes and an
 *   emailed one 10, so a rotation only ends the codes in flight.
 * - EMAIL_HASH_KEY_V1 … EMAIL_HASH_KEY_V9 (slice 6 parts 2 and 3, D-094 item 1, D-095 item 2): the
 *   keys of the email address's keyed hash (src/email-hash.ts), Worker secrets held only by this
 *   service and notification-service, the same shape as a pepper, versioned like the PIN peppers:
 *   new hashes use the highest set and each keeps its version (`email_factors.key_version`). A
 *   malformed value refuses to serve.
 * - SECURE_LINK_BASE_URL (slice 3): where a link's token is appended (`https://heydovo.com/l/` in
 *   production, docs/ENV.md); https in every environment (the contract's `url` is an HttpsUrl),
 *   ending in `/l/`, no query or fragment. Without it only `createSecureLink` answers UNAVAILABLE.
 * - WEBAUTHN_ORIGIN and WEBAUTHN_RP_ID (slice 6, D-081 B2, D-092): where passkeys are checked, the
 *   secure pages' exact origin (https, no path) and its own host as the relying-party id, separate
 *   for staging and production (both are under heydovo.com, so never the bare domain). Both or
 *   neither: without them only the passkey methods answer UNAVAILABLE. http only for localhost in
 *   local development.
 * Plain http is allowed only for a local Supabase in local development. TURNSTILE_SECRET_KEY is
 * not read here: api-gateway checks Turnstile on every secure-page POST (D-080).
 */
const SupabaseOrigin = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  return url.origin === value && url.username === "" && url.password === "";
}, "must be an origin without a path");

const Pepper = z
  .string()
  .regex(/^[\x21-\x7e]{32,512}$/)
  .optional();

const PEPPERS = {
  PIN_PEPPER_V1: Pepper,
  PIN_PEPPER_V2: Pepper,
  PIN_PEPPER_V3: Pepper,
  PIN_PEPPER_V4: Pepper,
  PIN_PEPPER_V5: Pepper,
  PIN_PEPPER_V6: Pepper,
  PIN_PEPPER_V7: Pepper,
  PIN_PEPPER_V8: Pepper,
  PIN_PEPPER_V9: Pepper,
};

const LinkBase = z
  .url({ protocol: /^https$/ })
  .refine((value) => {
    // zod runs this even when the URL check failed, so an unparseable value must answer false.
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return false;
    }
    return (
      url.href === value &&
      url.pathname.endsWith("/l/") &&
      url.search === "" &&
      url.hash === "" &&
      url.username === "" &&
      url.password === ""
    );
  }, "must end in /l/ with no query or fragment")
  .optional();

export const Config = BaseEnv.extend({
  ...PEPPERS,
  OTP_PEPPER: Pepper,
  EMAIL_HASH_KEY_V1: Pepper,
  EMAIL_HASH_KEY_V2: Pepper,
  EMAIL_HASH_KEY_V3: Pepper,
  EMAIL_HASH_KEY_V4: Pepper,
  EMAIL_HASH_KEY_V5: Pepper,
  EMAIL_HASH_KEY_V6: Pepper,
  EMAIL_HASH_KEY_V7: Pepper,
  EMAIL_HASH_KEY_V8: Pepper,
  EMAIL_HASH_KEY_V9: Pepper,
  SECURE_LINK_BASE_URL: LinkBase,
  SUPABASE_URL: SupabaseOrigin,
  SUPABASE_JWKS_URL: z.url({ protocol: /^https?$/ }),
  SUPABASE_PUBLISHABLE_KEY: z
    .string()
    .regex(/^sb_publishable_[A-Za-z0-9_-]{8,200}$/)
    .optional(),
  WEBAUTHN_ORIGIN: z.string().min(1).max(300).optional(),
  WEBAUTHN_RP_ID: z
    .string()
    .regex(/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/)
    .optional(),
}).superRefine((env, ctx) => {
  const local = env.ENVIRONMENT === "local";
  if ((env.WEBAUTHN_ORIGIN === undefined) !== (env.WEBAUTHN_RP_ID === undefined)) {
    ctx.addIssue({ code: "custom", path: ["WEBAUTHN_ORIGIN"], message: "set both or neither" });
  } else if (env.WEBAUTHN_ORIGIN !== undefined) {
    let origin: URL | undefined;
    try {
      origin = new URL(env.WEBAUTHN_ORIGIN);
    } catch {
      origin = undefined;
    }
    const plainLocal = local && origin?.protocol === "http:" && origin.hostname === "localhost";
    if (
      origin?.origin !== env.WEBAUTHN_ORIGIN ||
      (origin.protocol !== "https:" && !plainLocal) ||
      origin.hostname !== env.WEBAUTHN_RP_ID
    ) {
      ctx.addIssue({ code: "custom", path: ["WEBAUTHN_ORIGIN"], message: "invalid" });
    }
    // The bare apex would be one relying party for staging and production alike: a passkey made
    // on one would answer the other (D-093 review). Only an environment's own host.
    if (!local && env.WEBAUTHN_RP_ID === "heydovo.com") {
      ctx.addIssue({ code: "custom", path: ["WEBAUTHN_RP_ID"], message: "invalid" });
    }
  }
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
