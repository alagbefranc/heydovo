import { apart, together } from "./session-lock";

/**
 * The page's only way out: a same-origin POST to this Worker (`/auth/*`). The browser sends the
 * session cookies itself (SameSite=Strict, HttpOnly); the page never sees a token.
 */

export type Answer =
  | { ok: true; status: number; body: Record<string, unknown> }
  | { ok: false; status: number; code: string; requestId?: string | undefined };

/** No answer of the Worker's came: it was not reached, or something else answered in its place. */
const LOST = { ok: false, status: 0, code: "LOST" } as const satisfies Answer;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A refusal's code and the id the Worker logs it under. The id is shown on the page, so only a
 * short plain one is taken.
 */
export function refusalOf(parsed: unknown): { code: string; requestId: string | undefined } {
  const error = isObject(parsed) && isObject(parsed["error"]) ? parsed["error"] : {};
  const { code, requestId } = error;
  return {
    code: typeof code === "string" ? code : LOST.code,
    requestId:
      typeof requestId === "string" && /^[A-Za-z0-9-]{1,64}$/.test(requestId)
        ? requestId
        : undefined,
  };
}

/** A call held back by a sign-out in another tab goes out all the same after this. */
const CALL_WAIT_MS = 50_000;
/** A sign-out waits this long for the calls of every tab to end, and this long for its answer. */
const SIGN_OUT_WAIT_MS = 5_000;
const SIGN_OUT_MS = 30_000;

/** Every call on its way, so signing out can drop them all. */
let calls = new AbortController();
/** Signing out: no other call starts, until it is known not to have worked. */
let isLeaving = false;

/** One request, now. */
async function send(path: string, body: unknown, signal: AbortSignal): Promise<Answer> {
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
      // Cloudflare's own login answers with a redirect to its pages: that is no answer of ours.
      redirect: "manual",
      signal,
    });
    const parsed: unknown = await res.json();
    if (!res.ok) return { ok: false, status: res.status, ...refusalOf(parsed) };
    return isObject(parsed) ? { ok: true, status: res.status, body: parsed } : LOST;
  } catch {
    return LOST;
  }
}

/** One call beside the others; undefined when a sign-out dropped it (nothing is to be said then). */
export async function post(path: string, body: unknown = {}): Promise<Answer | undefined> {
  const { signal } = calls;
  const isDropped = (): boolean => signal.aborted || isLeaving;
  if (isDropped()) return undefined;
  const answer = await together(CALL_WAIT_MS, () =>
    isDropped() ? Promise.resolve(undefined) : send(path, body, signal),
  );
  return isDropped() ? undefined : answer;
}

/** `ended` false: not signed out. `idleInS`: because the session was in use in another tab. */
export type SignOut = { ended: true } | { ended: false; idleInS?: number };

/**
 * Signing out. `ended` is true only when the Worker itself answered that this browser is signed
 * out: a call that got lost, or anyone else's answer (a proxy's page, Cloudflare's login), is not a
 * sign-out, and the cookies are still there.
 *
 * It takes the lock alone, after dropping this tab's calls and waiting a moment for the other
 * tabs', so no answer about the session comes in after it. If it still had to go without its turn,
 * the Worker takes no later answer about that session for one (COOKIES.ended, src/worker).
 */
export async function signOut(reason?: "idle" | "cancel"): Promise<SignOut> {
  isLeaving = true;
  calls.abort();
  calls = new AbortController();
  const ask = async (): Promise<Answer> => {
    const limit = new AbortController();
    const timer = setTimeout(() => {
      limit.abort();
    }, SIGN_OUT_MS);
    try {
      return await send("/auth/sign-out", reason === undefined ? {} : { reason }, limit.signal);
    } finally {
      clearTimeout(timer);
    }
  };
  const answer = (await apart(SIGN_OUT_WAIT_MS, ask)) ?? (await ask());
  if (answer.ok && answer.body["signedOut"] === true) return { ended: true };
  isLeaving = false;
  const idleInS = answer.ok ? answer.body["idleInS"] : undefined;
  return typeof idleInS === "number" ? { ended: false, idleInS } : { ended: false };
}
