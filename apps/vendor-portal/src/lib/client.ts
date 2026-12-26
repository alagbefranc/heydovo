import { apart, together } from "./session-lock";

/**
 * The page's only way out: a same-origin POST to this Worker (`/auth/*`, `/api/*`). The browser
 * sends the session cookies itself (SameSite=Strict, HttpOnly); the page never sees a token.
 */

export type Answer =
  /** `isOwner`: the person signed in is the store's owner (the Worker's X-VP-Owner, on `/api/`). */
  | { ok: true; status: number; body: unknown; isOwner?: boolean }
  /** `retryAfterS`: the seconds until it can be asked again, when the Worker gave them. */
  | {
      ok: false;
      status: number;
      code: string;
      requestId?: string | undefined;
      retryAfterS?: number;
    };

/**
 * A refusal's code and the id the Worker and the gateway log it under (support finds it by that).
 * The id is shown on the page, so only a short plain token is taken; anything else is no id.
 */
export function refusalOf(parsed: unknown): { code: string; requestId: string | undefined } {
  const error =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { error?: { code?: unknown; requestId?: unknown } | null }).error
      : undefined;
  const { code, requestId } = error ?? {};
  return {
    code: typeof code === "string" ? code : "UNAVAILABLE",
    requestId:
      typeof requestId === "string" && /^[A-Za-z0-9-]{1,64}$/.test(requestId)
        ? requestId
        : undefined,
  };
}

/** Every call on its way, so signing out can drop them all. */
let calls = new AbortController();
/** Signing out: no store call starts any more (the orders list's timer runs until the page goes). */
let leaving = false;

/**
 * Called as sign-out starts: the page's calls still on their way are dropped and never answer, and
 * no `/api/` call starts after it. A reply landing after the sign-out's could otherwise set a
 * session cookie again on a browser that has just left (the Worker renews them on `/api` answers).
 * A page the browser brings back from its memory calls again, and is told the session is over.
 */
export function dropCalls(): void {
  leaving = true;
  calls.abort();
  calls = new AbortController();
  if (typeof window === "undefined") return;
  window.addEventListener(
    "pageshow",
    () => {
      leaving = false;
    },
    { once: true },
  );
}

/** A turn alone waits this long for the calls on their way (an upload can take longer). */
const APART_WAIT_MS = 15_000;
/** And lasts this long at most, whatever its own calls do. */
const APART_MS = 30_000;
/** So a call held back by one is never held longer; signing out waits only a moment. */
const CALL_WAIT_MS = 50_000;
const SIGN_OUT_WAIT_MS = 5_000;

const LOST: Answer = { ok: false, status: 0, code: "UNAVAILABLE" };
const nobody = (): Promise<never> => new Promise<never>(() => undefined);

/** One request, now; undefined when `signal` stopped it. */
async function send(
  path: string,
  body: unknown,
  signal: AbortSignal,
  headers: Readonly<Record<string, string>> = {},
): Promise<Answer | undefined> {
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    if (res.ok) {
      const isOwner = res.headers.get("x-vp-owner") === "1";
      return { ok: true, status: res.status, body: parsed, ...(isOwner ? { isOwner } : {}) };
    }
    const wait = res.headers.get("retry-after") ?? "";
    return {
      ok: false,
      status: res.status,
      ...refusalOf(parsed),
      ...(/^\d{1,6}$/.test(wait) ? { retryAfterS: Number(wait) } : {}),
    };
  } catch {
    return signal.aborted ? undefined : LOST;
  }
}

/**
 * `background`: the call is not the person acting (slice 2's inbox polling). The Worker then
 * leaves the 12-hour idle clock where it was (`X-VP-Background`, src/worker/portal-worker.ts).
 * `headers`: extra request headers (apply's Turnstile token, which the Worker passes on).
 * It is held back while a fresh code is checked, in this tab or another (`alone`).
 */
export async function post(
  path: string,
  body: unknown = {},
  {
    background = false,
    headers = {},
  }: { background?: boolean; headers?: Readonly<Record<string, string>> } = {},
): Promise<Answer> {
  const { signal } = calls;
  // Dropped by a sign-out: the page is leaving, so there is nobody to tell.
  const dropped = (): boolean => signal.aborted || (leaving && path.startsWith("/api/"));
  if (dropped()) return nobody();
  const wait = path === "/auth/sign-out" ? SIGN_OUT_WAIT_MS : CALL_WAIT_MS;
  const extra = background ? { "x-vp-background": "1", ...headers } : headers;
  const answer = await together(wait, () =>
    dropped() ? Promise.resolve(undefined) : send(path, body, signal, extra),
  );
  return answer ?? nobody();
}

/** How a turn alone asks the Worker. */
export type Ask = (path: string, body?: unknown) => Promise<Answer>;

/**
 * `run` with every other call of the portal held back, in every tab of this browser, until it
 * ends: for what replaces the session's tokens. A call still on its way with the old ones would
 * spend them, or put them back. Undefined when its turn did not come (nothing was sent).
 */
export async function alone<T>(run: (ask: Ask) => Promise<T>): Promise<T | undefined> {
  const { signal } = calls;
  const dropped = (): boolean => signal.aborted || leaving;
  if (dropped()) return nobody();
  const answer = await apart(APART_WAIT_MS, async () => {
    if (dropped()) return undefined;
    const limit = new AbortController();
    const stop = (): void => {
      limit.abort();
    };
    const timer = setTimeout(stop, APART_MS);
    signal.addEventListener("abort", stop);
    try {
      return await run(async (path, body = {}) => (await send(path, body, limit.signal)) ?? LOST);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  });
  return dropped() ? nobody() : answer;
}
