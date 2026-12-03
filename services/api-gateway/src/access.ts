import { WEB_API } from "@heydovo/contracts";
import { z } from "zod";

import type { AppError } from "./lib/errors";
import { refusal } from "./refusals";

/**
 * Cloudflare Zero Trust Access in front of the admin portal (docs/AUTH.md §4, D-060): every staff
 * route needs the Access JWT that Access puts in `Cf-Access-Jwt-Assertion`, besides the Supabase
 * session. It is checked here with WebCrypto, never forwarded:
 * - RS256 only (any other `alg`, `none` included, is refused), signed by a key the team publishes
 *   at `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`;
 * - `iss` is the team domain, `aud` holds ACCESS_AUD (the admin portal's application), `exp` has
 *   not passed, and `nbf` / `iat` are not in the future (30 s of clock skew either way);
 * - it names a person (`email`): a service token (no email) never opens a staff route. The verified
 *   claims stay with the request's proof, and src/proof.ts requires the Access email to be the
 *   staff member's from `verifyStaffSession` (D-080).
 * The keys are cached per isolate for 10 minutes; an unknown `kid` refetches them at most once a
 * minute (Access rotates its keys). A failed refresh is not retried for 10 seconds, and while it
 * fails the previous keys are used for at most an hour past their 10 minutes; with no keys at all,
 * every admin request is refused (fail closed). The only outbound call is to the team's own Access
 * domain. Workers' fetch cannot refuse redirects itself, so it is `manual` and any non-2xx fails.
 */

export const ACCESS_HEADER: string = WEB_API.headers.accessAssertion;
export const CERTS_TTL_MS = 10 * 60_000;
export const UNKNOWN_KID_REFETCH_MS = 60_000;
/** After a failed refresh, how long before another is tried. */
export const FAILED_REFRESH_BACKOFF_MS = 10_000;
/** How long past their TTL the previous keys are used while refreshes fail. */
export const STALE_GRACE_MS = 60 * 60_000;
export const CLOCK_SKEW_S = 30;
const FETCH_TIMEOUT_MS = 3_000;
const MAX_TOKEN_LENGTH = 8_192;

const Header = z.object({ alg: z.literal("RS256"), kid: z.string().min(1).max(200) });

const Claims = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string()).max(20)]),
  exp: z.number(),
  nbf: z.number().optional(),
  iat: z.number().optional(),
  email: z.string().min(3).max(320).optional(),
  sub: z.string().max(200).optional(),
});

export type AccessClaims = z.output<typeof Claims>;

const Certs = z.object({
  keys: z
    .array(
      z.looseObject({
        kid: z.string().min(1).max(200),
        kty: z.string(),
        alg: z.string().optional(),
        n: z.string().optional(),
        e: z.string().optional(),
      }),
    )
    .max(20),
});

export interface AccessVerifierOptions {
  teamDomain: string;
  audience: string;
  fetch: typeof fetch;
  now: () => number;
}

export interface AccessVerifier {
  verify(token: string | null): Promise<AccessClaims>;
}

const refused = (): AppError => refusal("UNAUTHENTICATED");
const unavailable = (): AppError => refusal("UNAVAILABLE");

/** The exact request made for the team's keys (exported so a test builds it in the Workers runtime). */
export function certsInit(): RequestInit {
  return {
    headers: { accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  };
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

function decodeBase64Url(part: string): Uint8Array {
  const padded = part.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJson(part: string): unknown {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(part)));
}

interface KeySet {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

export function createAccessVerifier(options: AccessVerifierOptions): AccessVerifier {
  const issuer = `https://${options.teamDomain}`;
  const certsUrl = `${issuer}/cdn-cgi/access/certs`;
  let cached: KeySet | undefined;
  let lastFetchAt = Number.NEGATIVE_INFINITY;
  let lastFailureAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<KeySet> | undefined;

  async function fetchKeys(): Promise<KeySet> {
    lastFetchAt = options.now();
    let body: unknown;
    try {
      const response = await options.fetch(certsUrl, certsInit());
      if (response.status < 200 || response.status > 299) {
        throw new Error(`certs answered ${String(response.status)}`);
      }
      body = await response.json();
    } catch {
      throw unavailable();
    }
    const parsed = Certs.safeParse(body);
    if (!parsed.success) throw unavailable();
    const keys = new Map<string, CryptoKey>();
    for (const jwk of parsed.data.keys) {
      if (jwk.kty !== "RSA" || (jwk.alg !== undefined && jwk.alg !== "RS256")) continue;
      if (jwk.n === undefined || jwk.e === undefined) continue;
      try {
        const key = await crypto.subtle.importKey(
          "jwk",
          { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        );
        keys.set(jwk.kid, key);
      } catch {
        // A key that does not import is skipped; a token signed with it is refused.
      }
    }
    if (keys.size === 0) throw unavailable();
    const set = { keys, fetchedAt: options.now() };
    cached = set;
    return set;
  }

  /** A fresh key set, or undefined when the refresh failed (remembered for 10 seconds). */
  async function refresh(): Promise<KeySet | undefined> {
    if (options.now() - lastFailureAt < FAILED_REFRESH_BACKOFF_MS) return undefined;
    inFlight ??= fetchKeys().finally(() => {
      inFlight = undefined;
    });
    try {
      return await inFlight;
    } catch {
      lastFailureAt = options.now();
      return undefined;
    }
  }

  async function keyFor(kid: string): Promise<CryptoKey> {
    const now = options.now();
    let set = cached;
    if (set === undefined || now - set.fetchedAt >= CERTS_TTL_MS) {
      const fresh = await refresh();
      if (fresh !== undefined) set = fresh;
      // The previous keys, for a bounded grace while Access cannot be reached; never none at all.
      else if (set === undefined || now - set.fetchedAt >= CERTS_TTL_MS + STALE_GRACE_MS) {
        throw unavailable();
      }
    }
    const key = set.keys.get(kid);
    if (key !== undefined) return key;
    // A kid we have not seen: Access may have rotated its keys since we fetched them.
    // Within the minute: refused only if that fetch succeeded; a failed one says nothing (503).
    if (now - lastFetchAt < UNKNOWN_KID_REFETCH_MS) {
      throw lastFailureAt >= lastFetchAt ? unavailable() : refused();
    }
    const fresh = await refresh();
    // A failed refetch says nothing about the token: UNAVAILABLE, so the portal retries.
    if (fresh === undefined) throw unavailable();
    const rotated = fresh.keys.get(kid);
    if (rotated === undefined) throw refused();
    return rotated;
  }

  return {
    async verify(token) {
      if (token === null || token.length === 0 || token.length > MAX_TOKEN_LENGTH) throw refused();
      const parts = token.split(".");
      if (parts.length !== 3 || !parts.every((part) => BASE64URL.test(part))) throw refused();
      const [headerPart, claimsPart, signaturePart] = parts as [string, string, string];

      let header: z.output<typeof Header>;
      let claims: AccessClaims;
      let signature: Uint8Array;
      try {
        header = Header.parse(decodeJson(headerPart));
        claims = Claims.parse(decodeJson(claimsPart));
        signature = decodeBase64Url(signaturePart);
      } catch {
        throw refused();
      }

      const key = await keyFor(header.kid);
      let valid: boolean;
      try {
        valid = await crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          key,
          signature,
          new TextEncoder().encode(`${headerPart}.${claimsPart}`),
        );
      } catch {
        valid = false;
      }
      if (!valid) throw refused();

      const nowS = options.now() / 1000;
      const audiences = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
      if (claims.iss !== issuer) throw refused();
      if (!audiences.includes(options.audience)) throw refused();
      if (claims.exp + CLOCK_SKEW_S <= nowS) throw refused();
      if (claims.nbf !== undefined && claims.nbf - CLOCK_SKEW_S > nowS) throw refused();
      if (claims.iat !== undefined && claims.iat - CLOCK_SKEW_S > nowS) throw refused();
      // A person, not a service token.
      if (!claims.email?.includes("@")) throw refused();
      return claims;
    },
  };
}
