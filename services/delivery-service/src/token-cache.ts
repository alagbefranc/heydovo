/**
 * Uber Direct's OAuth token, one for every isolate (owner, 2026-12-04, D-127): Uber's token
 * endpoint allows 100 requests an hour and a token lasts 30 days. One Durable Object
 * (src/token-object.ts, `UBER_TOKEN`) keeps it and is the only one that asks Uber for a new one:
 * one instance holds the token, and a refresh in flight is shared by every caller (a real lock,
 * which KV cannot give). Stored in the object's own storage sealed with AES-256-GCM under
 * UBER_DIRECT_TOKEN_KEY (a Worker secret, 32 bytes in base64), the customer and client id as
 * associated data, so a token from another app or key never opens. Never logged.
 */

export interface CachedToken {
  value: string;
  /** Milliseconds since the epoch after which the token is not used. */
  until: number;
  /** From then on the next caller gets a new one (its last hour, or last tenth if shorter). */
  refreshAt: number;
}

/** Where an adapter gets its token. `refused`: the token Uber just answered 401 to. */
export interface TokenSource {
  token(refused?: string): Promise<CachedToken>;
}

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const base64Of = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** The sealing key from UBER_DIRECT_TOKEN_KEY; rejects unless it is 32 bytes. */
export async function sealingKey(base64: string): Promise<CryptoKey> {
  const raw = bytesOf(base64);
  if (raw.length !== 32) throw new Error("UBER_DIRECT_TOKEN_KEY must be 32 bytes");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function seal(key: CryptoKey, scope: string, token: CachedToken): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(scope) },
    key,
    new TextEncoder().encode(JSON.stringify(token)),
  );
  return JSON.stringify({ iv: base64Of(iv), ct: base64Of(new Uint8Array(ct)) });
}

/** The sealed token, or undefined when it does not open (another key or scope, or tampered). */
export async function unseal(
  key: CryptoKey,
  scope: string,
  sealed: string,
): Promise<CachedToken | undefined> {
  try {
    const entry = JSON.parse(sealed) as { iv: string; ct: string };
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytesOf(entry.iv), additionalData: new TextEncoder().encode(scope) },
      key,
      bytesOf(entry.ct),
    );
    const t = JSON.parse(new TextDecoder().decode(plain)) as Partial<CachedToken>;
    if (
      typeof t.value !== "string" ||
      typeof t.until !== "number" ||
      typeof t.refreshAt !== "number"
    ) {
      return undefined;
    }
    return { value: t.value, until: t.until, refreshAt: t.refreshAt };
  } catch {
    return undefined;
  }
}

export interface TokenKeeperOptions {
  storage: { get(key: string): Promise<unknown>; put(key: string, value: string): Promise<void> };
  key: Promise<CryptoKey>;
  scope: string;
  /** Asks Uber for a new token. */
  mint: () => Promise<CachedToken>;
  now?: () => number;
}

export const STORAGE_KEY = "uber-token:v1";

/** Uber's token endpoint allows 100 requests an hour: never more than one a minute from here. */
export const MIN_MINT_INTERVAL_MS = 60_000;

/**
 * The token's keeper inside the Durable Object: the stored token while it is fresh; otherwise one
 * mint, shared by every caller waiting meanwhile. A caller passing the token Uber refused gets a
 * new one only if that is still the current one (another caller may have replaced it already).
 * Mints (successful or not) are at least a minute apart, so a failing token endpoint or a token
 * Uber keeps refusing never exceeds Uber's limit; meanwhile a token still before its end is
 * answered (unless it is the refused one), else the call fails and the adapter answers `not_sent`.
 */
export function tokenKeeper(options: TokenKeeperOptions): TokenSource {
  const now = options.now ?? Date.now;
  let current: CachedToken | undefined;
  let lastMintAt: number | undefined;
  let pending: Promise<CachedToken> | undefined;

  const fresh = (t: CachedToken | undefined, refused: string | undefined): t is CachedToken =>
    t !== undefined && t.refreshAt > now() && t.value !== refused;
  const valid = (t: CachedToken | undefined, refused: string | undefined): t is CachedToken =>
    t !== undefined && t.until > now() && t.value !== refused;

  async function renew(refused: string | undefined): Promise<CachedToken> {
    if (current === undefined) {
      const sealed = await options.storage.get(STORAGE_KEY);
      if (typeof sealed === "string") {
        current = await unseal(await options.key, options.scope, sealed);
      }
    }
    if (fresh(current, refused)) return current;
    if (lastMintAt !== undefined && now() - lastMintAt < MIN_MINT_INTERVAL_MS) {
      if (valid(current, refused)) return current;
      throw new Error("token request held back");
    }
    lastMintAt = now();
    let token: CachedToken;
    try {
      token = await options.mint();
    } catch (error) {
      if (valid(current, refused)) return current;
      throw error;
    }
    current = token;
    await options.storage.put(STORAGE_KEY, await seal(await options.key, options.scope, token));
    return token;
  }

  return {
    async token(refused) {
      if (fresh(current, refused)) return current;
      // One at a time: every caller meanwhile waits for the same answer.
      pending ??= renew(refused).finally(() => {
        pending = undefined;
      });
      return pending;
    },
  };
}
