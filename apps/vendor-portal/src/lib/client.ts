/**
 * The page's only way out: a same-origin POST to this Worker (`/auth/*`, `/api/*`). The browser
 * sends the session cookies itself (SameSite=Strict, HttpOnly); the page never sees a token.
 */

export type Answer =
  /** `isOwner`: the person signed in is the store's owner (the Worker's X-VP-Owner, on `/api/`). */
  | { ok: true; status: number; body: unknown; isOwner?: boolean }
  | { ok: false; status: number; code: string; requestId?: string | undefined };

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

/**
 * `background`: the call is not the person acting (slice 2's inbox polling). The Worker then
 * leaves the 12-hour idle clock where it was (`X-VP-Background`, src/worker/portal-worker.ts).
 * `headers`: extra request headers (apply's Turnstile token, which the Worker passes on).
 */
export async function post(
  path: string,
  body: unknown = {},
  {
    background = false,
    headers = {},
  }: { background?: boolean; headers?: Readonly<Record<string, string>> } = {},
): Promise<Answer> {
  if (leaving && path.startsWith("/api/")) return new Promise<never>(() => undefined);
  const { signal } = calls;
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(background ? { "x-vp-background": "1" } : {}),
        ...headers,
      },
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
    return { ok: false, status: res.status, ...refusalOf(parsed) };
  } catch {
    // Dropped by a sign-out: the page is leaving, so there is nobody to tell.
    if (signal.aborted) return new Promise<never>(() => undefined);
    return { ok: false, status: 0, code: "UNAVAILABLE" };
  }
}
