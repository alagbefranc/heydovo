import type { WebApp } from "@heydovo/contracts";
import { z } from "zod";

import { BaseEnv } from "./lib/env";
import { LIMITER_BINDINGS } from "./ratelimit";
import { BINDINGS } from "./routes";
import { TURNSTILE_TEST_SECRET } from "./turnstile";

/**
 * api-gateway's environment (docs/ENV.md, api-gateway rows). It is checked on the first request
 * and then once per env object (src/lib/env.ts): a missing or malformed variable or binding makes
 * the Worker answer every request, `/health` included, with a generic 503 and log only the
 * variable's name (docs/ENV.md rule 8, fail closed).
 * - ACCESS_TEAM_DOMAIN, ACCESS_AUD: the Zero Trust Access team and the admin portal application's
 *   audience tag (infra output `admin_access.aud`). A placeholder tag (one character repeated, as
 *   in the local config) is refused outside local development.
 * - ALLOWED_ORIGINS: each app's origin, `app=origin` pairs separated by commas, the app being
 *   `secure_pages`, `vendor_portal` or `admin_portal` and the origin exactly `scheme://host[:port]`
 *   (https outside local development); an origin belongs to one app only.
 * - TURNSTILE_SECRET_KEY (secret): Turnstile's siteverify secret. Cloudflare's dummy test secrets
 *   are allowed only in local development; staging and production refuse them, so a test key can
 *   never switch Turnstile off on a deployed gateway.
 * - RATE_LIMIT_STANDARD / _STRICT / _SIGNUP: Workers rate limiting bindings, one per class.
 * - One service binding per service and web app (src/routes.ts `BINDINGS`).
 */

const MAX_ORIGINS = 10;
/** A placeholder audience tag: one character repeated (the local config uses zeros). */
const PLACEHOLDER_AUD = /^(.)\1{63}$/;

const APP_KEYS: Readonly<Record<string, WebApp>> = {
  secure_pages: "secure-pages",
  vendor_portal: "vendor-portal",
  admin_portal: "admin-portal",
};

/** `secure_pages=https://…,vendor_portal=…` → each origin and the app it belongs to. */
export function parseOrigins(
  value: string,
  environment: BaseEnv["ENVIRONMENT"],
): Map<string, WebApp> {
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 0 || entries.length > MAX_ORIGINS) throw new Error("origin count");
  const origins = new Map<string, WebApp>();
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    const app = APP_KEYS[entry.slice(0, equals)];
    const origin = entry.slice(equals + 1);
    if (equals < 1 || app === undefined || !Object.hasOwn(APP_KEYS, entry.slice(0, equals))) {
      throw new Error("not app=origin");
    }
    const url = new URL(origin);
    if (url.origin !== origin) throw new Error("not an origin");
    if (url.protocol !== "https:" && !(environment === "local" && url.protocol === "http:")) {
      throw new Error("not https");
    }
    if (origins.has(origin)) throw new Error("an origin for two apps");
    origins.set(origin, app);
  }
  return origins;
}

/** The hosts each app is served from: Turnstile tokens must have been solved on one of them. */
export function hostsByApp(origins: ReadonlyMap<string, WebApp>): Map<WebApp, Set<string>> {
  const hosts = new Map<WebApp, Set<string>>();
  for (const [origin, app] of origins) {
    const set = hosts.get(app) ?? new Set<string>();
    set.add(new URL(origin).hostname.toLowerCase());
    hosts.set(app, set);
  }
  return hosts;
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;
const isLimiter = (value: unknown): value is RateLimit =>
  isObject(value) && typeof (value as { limit?: unknown }).limit === "function";

const bindingSchemas = Object.fromEntries([
  ...Object.values(LIMITER_BINDINGS).map((name) => [name, z.custom<RateLimit>(isLimiter)]),
  ...BINDINGS.map((spec) => [spec.name, z.custom<object>(isObject)]),
]) as Record<string, z.ZodType>;

export const GatewayEnv = BaseEnv.extend({
  ACCESS_TEAM_DOMAIN: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/),
  ACCESS_AUD: z.string().regex(/^[a-f0-9]{64}$/),
  ALLOWED_ORIGINS: z.string().min(1).max(2_000),
  TURNSTILE_SECRET_KEY: z.string().min(1).max(512),
  ...bindingSchemas,
}).superRefine((env, ctx) => {
  try {
    parseOrigins(env.ALLOWED_ORIGINS, env.ENVIRONMENT);
  } catch {
    ctx.addIssue({ code: "custom", path: ["ALLOWED_ORIGINS"], message: "invalid" });
  }
  if (env.ENVIRONMENT !== "local" && PLACEHOLDER_AUD.test(env.ACCESS_AUD)) {
    ctx.addIssue({ code: "custom", path: ["ACCESS_AUD"], message: "invalid" });
  }
  if (env.ENVIRONMENT !== "local" && TURNSTILE_TEST_SECRET.test(env.TURNSTILE_SECRET_KEY)) {
    ctx.addIssue({ code: "custom", path: ["TURNSTILE_SECRET_KEY"], message: "invalid" });
  }
});

export type GatewayEnv = z.output<typeof GatewayEnv>;
