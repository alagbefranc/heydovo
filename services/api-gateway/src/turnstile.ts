import { WEB_API } from "@heydovo/contracts";
import { z } from "zod";

import type { BaseEnv } from "./lib/env";
import { refusal } from "./refusals";

/**
 * Turnstile on every route the contracts mark `turnstile` (every secure-page route and sign-up;
 * docs/SECURITY.md rule 4, D-023). The page sends the widget's token in `X-Turnstile-Token`; the
 * gateway checks it once with Cloudflare's siteverify, with the secret from TURNSTILE_SECRET_KEY
 * (docs/ENV.md).
 * - A missing, malformed or refused token is TURNSTILE_FAILED, and so is a token solved on a host
 *   that is not one of the route's app origins (siteverify's `hostname`), so a token from another
 *   site using the same widget never opens our routes.
 * - Siteverify unreachable, slow, redirecting or answering anything but a 2xx with a well-formed
 *   body is refused too (503, fail closed). Workers' fetch cannot refuse redirects itself
 *   (`redirect: "error"` is not supported), so it is `manual` and any non-2xx is a failure.
 * - The client IP goes to siteverify only when it came from Cloudflare's edge (src/ratelimit.ts).
 * - Tokens are single use at Cloudflare, so the body is validated first and a bad request never
 *   spends one. Neither the token nor the secret is ever logged.
 * - [CONFIRM] Binding a token to a route through Turnstile's `action` (each page setting the action
 *   of the call it makes) is not built: the pages' actions are not designed yet (step 14).
 */

export const TURNSTILE_HEADER: string = WEB_API.headers.turnstile;
export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const FETCH_TIMEOUT_MS = 5_000;
/** Turnstile tokens are at most 2048 characters. */
const TOKEN = /^[\x21-\x7e]{1,2048}$/;

const SiteverifyAnswer = z.object({
  success: z.boolean(),
  hostname: z.string().max(253).optional(),
});

/** Cloudflare's documented dummy Turnstile secrets (always pass, always fail, already spent). */
export const TURNSTILE_TEST_SECRET = /^[123]x0{30,}AA$/;

/**
 * The fixed `hostname` siteverify answers for Cloudflare's dummy secrets, never one of our hosts.
 * Accepted only in local development with a dummy secret configured: staging and production refuse
 * dummy secrets at start-up (src/config.ts), and this verifier refuses the hostname there anyway.
 * Seen in what Cloudflare's siteverify answers for a dummy secret by the real tests (test/integration).
 */
export const TURNSTILE_DUMMY_HOSTNAME = "example.com";

export interface TurnstileOptions {
  secret: string;
  fetch: typeof fetch;
  /** The dummy hostname is accepted only in `local`. */
  environment: BaseEnv["ENVIRONMENT"];
}

/** Checks a token; `hosts` are the hosts the route's app is served from (ALLOWED_ORIGINS). */
export type TurnstileVerifier = (
  token: string | null,
  remoteIp: string | undefined,
  hosts: ReadonlySet<string>,
) => Promise<void>;

/** The exact request made to siteverify (exported so a test builds it in the Workers runtime). */
export function siteverifyInit(secret: string, token: string, remoteIp?: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      secret,
      response: token,
      ...(remoteIp === undefined ? {} : { remoteip: remoteIp }),
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  };
}

export function createTurnstileVerifier(options: TurnstileOptions): TurnstileVerifier {
  const dummyHostAllowed =
    options.environment === "local" && TURNSTILE_TEST_SECRET.test(options.secret);
  return async (token, remoteIp, hosts) => {
    if (token === null || !TOKEN.test(token)) throw refusal("TURNSTILE_FAILED");
    let answer: unknown;
    try {
      const response = await options.fetch(
        SITEVERIFY_URL,
        siteverifyInit(options.secret, token, remoteIp),
      );
      if (response.status < 200 || response.status > 299) {
        throw new Error(`siteverify answered ${String(response.status)}`);
      }
      answer = await response.json();
    } catch {
      throw refusal("UNAVAILABLE");
    }
    const parsed = SiteverifyAnswer.safeParse(answer);
    if (!parsed.success) throw refusal("UNAVAILABLE");
    if (!parsed.data.success) throw refusal("TURNSTILE_FAILED");
    const hostname = parsed.data.hostname?.toLowerCase();
    const dummy = dummyHostAllowed && hostname === TURNSTILE_DUMMY_HOSTNAME;
    if (hostname === undefined || (!hosts.has(hostname) && !dummy)) {
      throw refusal("TURNSTILE_FAILED");
    }
  };
}
