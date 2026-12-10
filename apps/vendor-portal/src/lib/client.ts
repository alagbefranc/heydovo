/**
 * The page's only way out: a same-origin POST to this Worker (`/auth/*`, `/api/*`). The browser
 * sends the session cookies itself (SameSite=Strict, HttpOnly); the page never sees a token.
 */

export type Answer =
  | { ok: true; status: number; body: unknown }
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
    return { ok: false, status: res.status, ...refusalOf(parsed) };
  } catch {
    return { ok: false, status: 0, code: "UNAVAILABLE" };
  }
}
