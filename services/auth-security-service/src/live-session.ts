import { z } from "zod";

import type { Logger } from "./lib/logger";
import { refuse } from "./refuse";

/**
 * The live-session check (D-083 item 3, D-084 item 1): after a session token has passed every
 * local check (signature, expiry, AAL, claims), ask Supabase Auth whether its session still lives,
 * so a sign-out of all devices, a password reset or a deleted user stops a token before its `exp`.
 *
 * - The call: `GET <SUPABASE_URL>/auth/v1/user` with the person's own token (`Authorization:
 *   Bearer`) and the project's publishable key (`apikey`, a public value). No service-role key.
 * - Live: a 200 (only a 200) whose JSON `id` equals the token's `sub`, with no ban in force and no
 *   `deleted_at`.
 * - Gone (SESSION_INVALID): a 4xx whose JSON `error_code` is one of `GONE_CODES` (Supabase says the
 *   session or user no longer exists), a 200 naming another user, a ban in force, `deleted_at`.
 * - UNAVAILABLE, a failure of the call: anything else, including a 401 or 403 without such a code
 *   (a wrong API key, a WAF block), another 2xx, a redirect (`redirect: "manual"`), a 5xx, a 429,
 *   a timeout (3 s for the whole call, the body read included), a network error, a garbled or
 *   oversized body. Fail closed (D-084 item 1): a failure is never cached and there is no stale
 *   grace, so a revoked session cannot ride out an outage. Each failure is logged at error under
 *   the fixed message `live_session_check_failed`, with a reason and the status only (never the
 *   token, the user or the session id), for the ops alert to be wired on (D-084 readings).
 * - Cache, per `session_id` and the `sub` it was answered for (never per token string: ECDSA
 *   signatures are malleable), bounded in size, per isolate: a live answer for 30 seconds; a gone
 *   answer until the token's own `exp`, so a dead token cannot be replayed into Supabase calls.
 *   Concurrent checks of the same session share one call. A cached live answer can be up to about
 *   33 seconds old (30 seconds plus the call), so a revocation takes effect within about that.
 */

export const LIVE_CACHE_MS = 30_000;
export const LIVE_CACHE_MAX = 5_000;
export const LIVE_TIMEOUT_MS = 3_000;
/** The largest user record read; Supabase's answer is a few KiB. */
export const MAX_USER_BYTES = 64 * 1024;
export const LIVE_SESSION_EVENT = "live_session_check_failed";

/** Supabase Auth error codes that mean the session or its user no longer exists or may not act. */
export const GONE_CODES: ReadonlySet<string> = new Set([
  "session_not_found",
  "session_expired",
  "user_not_found",
  "user_banned",
  "bad_jwt",
]);

const User = z.looseObject({
  id: z.uuid(),
  banned_until: z.string().nullable().optional(),
  deleted_at: z.string().nullable().optional(),
});

const ErrorBody = z.looseObject({ error_code: z.string().max(100).optional() });

export interface LiveSessionOptions {
  /** The project's base URL (SUPABASE_URL). */
  supabaseUrl: string;
  /** The project's publishable key (SUPABASE_PUBLISHABLE_KEY): a public value. */
  publishableKey: string;
  fetch: typeof fetch;
  now: () => number;
  /** The whole call's time limit, body included; LIVE_TIMEOUT_MS unless a test shortens it. */
  timeoutMs?: number;
}

export interface LiveSessionQuery {
  jwt: string;
  sub: string;
  sessionId: string;
  /** The token's `exp` (Unix seconds): how long a gone answer is remembered. */
  exp: number;
}

export interface LiveSessionCheck {
  /** Resolves when Supabase says the session is live; SESSION_INVALID or UNAVAILABLE otherwise. */
  check(query: LiveSessionQuery, log: Logger): Promise<void>;
  cacheSize(): number;
}

/** The exact request made (exported so a test builds it in the Workers runtime). */
export function liveSessionInit(
  jwt: string,
  publishableKey: string,
  signal: AbortSignal,
): RequestInit {
  return {
    method: "GET",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${jwt}`,
      apikey: publishableKey,
    },
    redirect: "manual",
    signal,
  };
}

type Reason = "timeout" | "network" | "status" | "malformed" | "not_configured";
type Answer =
  | { kind: "live" }
  | { kind: "gone" }
  | { kind: "failed"; reason: Reason; status: number | undefined };

class CallFailed extends Error {
  readonly reason: Reason;
  readonly status: number | undefined;

  constructor(reason: Reason, status?: number) {
    super(reason);
    this.reason = reason;
    this.status = status;
  }
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The body as text, at most `max` bytes; the read is cancelled when `signal` aborts. */
async function readBody(response: Response, max: number, signal: AbortSignal): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > max) throw new CallFailed("malformed", response.status);
  if (response.body === null) return "";
  const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const onAbort = () => {
    reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort);
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) throw new CallFailed("timeout", response.status);
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        throw new CallFailed("malformed", response.status);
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
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** A check that always fails: the Worker has no publishable key (docs/ENV.md). */
export const unconfiguredLiveSessions: LiveSessionCheck = {
  check(_query, log) {
    log.error(LIVE_SESSION_EVENT, { reason: "not_configured" });
    return Promise.reject(refuse("UNAVAILABLE"));
  },
  cacheSize: () => 0,
};

export function createLiveSessionCheck(options: LiveSessionOptions): LiveSessionCheck {
  const url = `${options.supabaseUrl}/auth/v1/user`;
  const timeoutMs = options.timeoutMs ?? LIVE_TIMEOUT_MS;
  /** `${sessionId} ${sub}` → the answer and until when. Insertion order is age order. */
  const cache = new Map<string, { kind: "live" | "gone"; until: number }>();
  const inFlight = new Map<string, Promise<Answer>>();

  function remember(key: string, kind: "live" | "gone", until: number): void {
    const now = options.now();
    cache.delete(key);
    if (cache.size >= LIVE_CACHE_MAX) {
      for (const [old, entry] of cache) {
        if (entry.until <= now) cache.delete(old);
      }
      while (cache.size >= LIVE_CACHE_MAX) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
    cache.set(key, { kind, until });
  }

  async function call(jwt: string, sub: string, signal: AbortSignal): Promise<"live" | "gone"> {
    let response: Response;
    try {
      response = await options.fetch(url, liveSessionInit(jwt, options.publishableKey, signal));
    } catch {
      throw new CallFailed(signal.aborted ? "timeout" : "network");
    }
    let text: string;
    try {
      text = await readBody(response, MAX_USER_BYTES, signal);
    } catch (error) {
      if (error instanceof CallFailed) throw error;
      throw new CallFailed(signal.aborted ? "timeout" : "malformed", response.status);
    }
    if (response.status !== 200) {
      const body = ErrorBody.safeParse(parseJson(text));
      const code = body.success ? body.data.error_code : undefined;
      if (
        response.status >= 400 &&
        response.status < 500 &&
        code !== undefined &&
        GONE_CODES.has(code)
      ) {
        return "gone";
      }
      throw new CallFailed("status", response.status);
    }
    const user = User.safeParse(parseJson(text));
    if (!user.success) throw new CallFailed("malformed", response.status);
    if (user.data.id !== sub) return "gone";
    if (typeof user.data.deleted_at === "string" && user.data.deleted_at !== "") return "gone";
    const bannedUntil = user.data.banned_until;
    if (typeof bannedUntil === "string" && bannedUntil !== "") {
      const until = Date.parse(bannedUntil);
      // A ban Supabase reports but we cannot read is treated as in force (fail closed).
      if (Number.isNaN(until) || until > options.now()) return "gone";
    }
    return "live";
  }

  /** One call within the time limit, the body read included; never throws. */
  async function ask(jwt: string, sub: string): Promise<Answer> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new CallFailed("timeout"));
      }, timeoutMs);
    });
    try {
      const kind = await Promise.race([call(jwt, sub, controller.signal), deadline]);
      return { kind };
    } catch (error) {
      const failure = error instanceof CallFailed ? error : new CallFailed("network");
      return { kind: "failed", reason: failure.reason, status: failure.status };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async check({ jwt, sub, sessionId, exp }, log) {
      const key = `${sessionId} ${sub}`;
      const cached = cache.get(key);
      if (cached !== undefined && cached.until > options.now()) {
        if (cached.kind === "live") return;
        throw refuse("SESSION_INVALID");
      }
      if (cached !== undefined) cache.delete(key);

      let pending = inFlight.get(key);
      const leader = pending === undefined;
      if (pending === undefined) {
        pending = ask(jwt, sub).finally(() => {
          inFlight.delete(key);
        });
        inFlight.set(key, pending);
      }
      const answer = await pending;
      if (answer.kind === "failed") {
        // Logged once per call, by the check that made it.
        if (leader) log.error(LIVE_SESSION_EVENT, { reason: answer.reason, status: answer.status });
        throw refuse("UNAVAILABLE");
      }
      if (leader) {
        const until = answer.kind === "live" ? options.now() + LIVE_CACHE_MS : exp * 1000;
        remember(key, answer.kind, until);
      }
      if (answer.kind === "gone") throw refuse("SESSION_INVALID");
    },
    cacheSize: () => cache.size,
  };
}
