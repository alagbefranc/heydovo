/**
 * The page's only way out: a same-origin POST to this Worker (`/auth/*`, `/api/*`). The browser
 * sends the session cookies itself (SameSite=Strict, HttpOnly); the page never sees a token.
 */

export type Answer =
  { ok: true; status: number; body: unknown } | { ok: false; status: number; code: string };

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
    });
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    if (res.ok) return { ok: true, status: res.status, body: parsed };
    const code =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { error?: { code?: unknown } }).error?.code
        : undefined;
    return { ok: false, status: res.status, code: typeof code === "string" ? code : "UNAVAILABLE" };
  } catch {
    return { ok: false, status: 0, code: "UNAVAILABLE" };
  }
}
