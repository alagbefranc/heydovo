import { z } from "zod";

import type { AppError } from "./lib/errors";
import { refuse } from "./refuse";

/**
 * Supabase Auth session JWTs (vendor staff, applicants and Hey Dovo staff), checked here and only
 * here (docs/AUTH.md §8; a session token reaches no other service, D-036). WebCrypto only:
 * - ES256 only: the project's asymmetric signing key (staging's JWKS was checked on 2026-12-02: one
 *   EC P-256 key, alg ES256, use sig; D-082). `none`, HS256 (the legacy shared secret, or the
 *   public key passed off as one) and every other `alg` are refused before any key is looked at,
 *   and a header with `crit` is refused.
 * - the key is the one whose `kid` the header names, from the JWKS at SUPABASE_JWKS_URL (at most
 *   64 KiB): only `kty` EC on `crv` P-256, with `alg` ES256 and `use` sig when present, and
 *   `key_ops` holding "verify" when present;
 * - `iss` is `<SUPABASE_URL>/auth/v1`, `aud` holds "authenticated", `role` is "authenticated",
 *   `exp` has not passed and `nbf` / `iat` are not in the future (30 s of clock skew either way),
 *   and the token lives at most an hour (`exp - iat`, AUTH.md §3; `iat` is required);
 *   an anonymous sign-in (`is_anonymous`) is refused; `sub` is a UUID.
 * The verifier returns the claims; the AAL, the 2FA time and `app_metadata` are read by
 * src/sessions.ts. `user_metadata` is never read (users can edit it, docs/AUTH.md §3).
 *
 * The keys are cached per isolate for 10 minutes; an unknown `kid` refetches them at most once a
 * minute (Supabase rotates keys). A failed refresh is not retried for 10 seconds, and while it
 * fails the previous keys are used for at most an hour past their 10 minutes; with no keys at all
 * every session is refused with UNAVAILABLE (fail closed). The same pattern as api-gateway's
 * Access check (services/api-gateway/src/access.ts), copied, not imported (golden rule 3). The
 * only outbound call is to the project's own JWKS URL; Workers' fetch cannot refuse redirects
 * itself, so it is `manual` and any non-2xx fails.
 */

export const KEYS_TTL_MS = 10 * 60_000;
export const UNKNOWN_KID_REFETCH_MS = 60_000;
export const FAILED_REFRESH_BACKOFF_MS = 10_000;
export const STALE_GRACE_MS = 60 * 60_000;
export const CLOCK_SKEW_S = 30;
const FETCH_TIMEOUT_MS = 3_000;
const MAX_TOKEN_LENGTH = 4_096;
/**
 * The longest a session token may live (`exp - iat`): Supabase's access tokens are short-lived,
 * 1 hour (docs/AUTH.md §3). Revocation before `exp` is the live-session check (src/live-session.ts).
 */
export const MAX_LIFETIME_S = 3_600;
/** The largest JWKS response read; a bigger one is refused (it holds a few small keys). */
export const MAX_JWKS_BYTES = 64 * 1024;
const AUDIENCE = "authenticated";

const Header = z
  .looseObject({ alg: z.literal("ES256"), kid: z.string().min(1).max(200) })
  .refine((header) => !("crit" in header));

const AmrEntry = z.looseObject({ method: z.string().max(64), timestamp: z.number() });

const Claims = z.looseObject({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string()).max(20)]),
  exp: z.number(),
  nbf: z.number().optional(),
  iat: z.number(),
  sub: z.uuid(),
  role: z.literal("authenticated"),
  aal: z.string().max(16).optional(),
  amr: z.array(AmrEntry).max(20).optional(),
  email: z.string().max(320).optional(),
  is_anonymous: z.boolean().optional(),
  app_metadata: z.looseObject({}).optional(),
});

export type SessionClaims = z.output<typeof Claims>;

const Jwks = z.object({
  keys: z
    .array(
      z.looseObject({
        kid: z.string().min(1).max(200),
        kty: z.string(),
        alg: z.string().optional(),
        use: z.string().optional(),
        key_ops: z.array(z.string()).max(10).optional(),
        crv: z.string().optional(),
        x: z.string().optional(),
        y: z.string().optional(),
      }),
    )
    .max(20),
});

export interface SessionVerifierOptions {
  /** The project's base URL (SUPABASE_URL); the issuer is `<it>/auth/v1`. */
  supabaseUrl: string;
  jwksUrl: string;
  fetch: typeof fetch;
  now: () => number;
}

export interface SessionVerifier {
  /** The verified claims, or SESSION_INVALID (UNAVAILABLE when no key can be had). */
  verify(token: string): Promise<SessionClaims>;
}

const invalid = (): AppError => refuse("SESSION_INVALID");
const unavailable = (): AppError => refuse("UNAVAILABLE");

/** The exact request made for the keys (exported so a test builds it in the Workers runtime). */
export function jwksInit(): RequestInit {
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

/** The body as text, refused (thrown) once it passes `max` bytes, without reading the rest. */
async function readCapped(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > max) throw new Error("jwks too large");
  if (response.body === null) return "";
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      throw new Error("jwks too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

interface KeySet {
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
}

export function createSessionVerifier(options: SessionVerifierOptions): SessionVerifier {
  const issuer = `${options.supabaseUrl}/auth/v1`;
  let cached: KeySet | undefined;
  let lastFetchAt = Number.NEGATIVE_INFINITY;
  let lastFailureAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<KeySet> | undefined;

  async function fetchKeys(): Promise<KeySet> {
    lastFetchAt = options.now();
    let body: unknown;
    try {
      const response = await options.fetch(options.jwksUrl, jwksInit());
      if (response.status < 200 || response.status > 299) {
        throw new Error(`jwks answered ${String(response.status)}`);
      }
      body = JSON.parse(await readCapped(response, MAX_JWKS_BYTES));
    } catch {
      throw unavailable();
    }
    const parsed = Jwks.safeParse(body);
    if (!parsed.success) throw unavailable();
    const keys = new Map<string, CryptoKey>();
    for (const jwk of parsed.data.keys) {
      if (jwk.kty !== "EC" || jwk.crv !== "P-256") continue;
      if (jwk.alg !== undefined && jwk.alg !== "ES256") continue;
      if (jwk.use !== undefined && jwk.use !== "sig") continue;
      if (jwk.key_ops !== undefined && !jwk.key_ops.includes("verify")) continue;
      if (jwk.x === undefined || jwk.y === undefined) continue;
      try {
        const key = await crypto.subtle.importKey(
          "jwk",
          { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, ext: true },
          { name: "ECDSA", namedCurve: "P-256" },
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
    if (set === undefined || now - set.fetchedAt >= KEYS_TTL_MS) {
      const fresh = await refresh();
      if (fresh !== undefined) set = fresh;
      // The previous keys, for a bounded grace while the JWKS cannot be reached; never none.
      else if (set === undefined || now - set.fetchedAt >= KEYS_TTL_MS + STALE_GRACE_MS) {
        throw unavailable();
      }
    }
    const key = set.keys.get(kid);
    if (key !== undefined) return key;
    // A kid we have not seen: Supabase may have rotated its keys since we fetched them.
    if (now - lastFetchAt < UNKNOWN_KID_REFETCH_MS) throw invalid();
    const rotated = (await refresh())?.keys.get(kid);
    if (rotated === undefined) throw invalid();
    return rotated;
  }

  return {
    async verify(token) {
      if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) throw invalid();
      const parts = token.split(".");
      if (parts.length !== 3 || !parts.every((part) => BASE64URL.test(part))) throw invalid();
      const [headerPart, claimsPart, signaturePart] = parts as [string, string, string];

      let header: z.output<typeof Header>;
      let claims: SessionClaims;
      let signature: Uint8Array;
      try {
        header = Header.parse(decodeJson(headerPart));
        claims = Claims.parse(decodeJson(claimsPart));
        signature = decodeBase64Url(signaturePart);
      } catch {
        throw invalid();
      }
      // ES256 in a JWT is r || s, 32 bytes each (RFC 7518 §3.4), as WebCrypto expects.
      if (signature.length !== 64) throw invalid();

      const key = await keyFor(header.kid);
      let valid: boolean;
      try {
        valid = await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          signature,
          new TextEncoder().encode(`${headerPart}.${claimsPart}`),
        );
      } catch {
        valid = false;
      }
      if (!valid) throw invalid();

      const nowS = options.now() / 1000;
      const audiences = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
      if (claims.iss !== issuer) throw invalid();
      if (!audiences.includes(AUDIENCE)) throw invalid();
      if (claims.exp + CLOCK_SKEW_S <= nowS) throw invalid();
      if (claims.nbf !== undefined && claims.nbf - CLOCK_SKEW_S > nowS) throw invalid();
      if (claims.iat - CLOCK_SKEW_S > nowS) throw invalid();
      if (claims.exp - claims.iat > MAX_LIFETIME_S) throw invalid();
      if (claims.is_anonymous === true) throw invalid();
      return claims;
    },
  };
}
