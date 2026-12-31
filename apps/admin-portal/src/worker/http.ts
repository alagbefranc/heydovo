import {
  FALLBACK_HTML_CSP,
  NON_HTML_CSP,
  PAGE_HEADERS,
  STATIC_SECURITY_HEADERS,
} from "../lib/security-headers";

/** This Worker's answers: their codes, their headers, and the few bytes of a body it reads. */

const MAX_BODY_BYTES = 16 * 1024;

/**
 * Every code the page can be told, with its status: the sign-in's own, and what api-gateway can
 * answer for a refused staff check (its declared errors and the codes any service may return; the
 * words for each are in src/lib/refusals.ts).
 */
export const STATUS = {
  INVALID_CREDENTIALS: 401,
  CODE_INVALID: 400,
  CAPTCHA_FAILED: 400,
  TOO_MANY_CODES: 429,
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  SESSION_INVALID: 401,
  FORBIDDEN: 403,
  TWO_FACTOR_REQUIRED: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  IDEMPOTENCY_KEY_REUSED: 409,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  UNAVAILABLE: 503,
} as const;
export type Code = keyof typeof STATUS;

export const isCode = (value: unknown): value is Code =>
  typeof value === "string" && Object.hasOwn(STATUS, value);

/** An id the page may show: short and plain, whoever wrote it. */
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

function answer(body: unknown, status: number, cookies: readonly string[]): Response {
  const res = Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  for (const c of cookies) res.headers.append("Set-Cookie", c);
  return res;
}

export function errorResponse(
  code: Code,
  cookies: readonly string[] = [],
  requestId?: unknown,
): Response {
  const id =
    typeof requestId === "string" && REQUEST_ID.test(requestId) ? requestId : crypto.randomUUID();
  return answer({ error: { code, requestId: id } }, STATUS[code], cookies);
}

export const okResponse = (body: unknown, cookies: readonly string[] = []): Response =>
  answer(body, 200, cookies);

export function notAllowed(allow: string): Response {
  const res = errorResponse("METHOD_NOT_ALLOWED");
  res.headers.set("Allow", allow);
  return res;
}

export const redirect = (location: string): Response =>
  new Response(null, { status: 303, headers: { Location: location } });

/**
 * The response with every security header (noindex and no-store among them), a CSP where it has
 * none, and only `cookies` as cookies: one from Next.js never reaches the browser.
 */
export function secureResponse(response: Response, cookies: readonly string[] = []): Response {
  const headers = new Headers(response.headers);
  headers.delete("Set-Cookie");
  for (const [name, value] of Object.entries({ ...STATIC_SECURITY_HEADERS, ...PAGE_HEADERS })) {
    headers.set(name, value);
  }
  if (!headers.has("Content-Security-Policy")) {
    const isHtml = (headers.get("Content-Type") ?? "").toLowerCase().includes("text/html");
    headers.set("Content-Security-Policy", isHtml ? FALLBACK_HTML_CSP : NON_HTML_CSP);
  }
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** The body as text, counted in bytes as it arrives; undefined (the rest unread) past the cap. */
async function readText(request: Request): Promise<string | undefined> {
  if (request.body === null) return "";
  // A declared length over the cap is refused unread.
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= MAX_BODY_BYTES)) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** The body as a plain JSON object; undefined for anything else. */
export async function readJson(request: Request): Promise<Record<string, unknown> | undefined> {
  const text = await readText(request);
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** An event's name, codes and routes only: no personal data and never a token. */
export function log(entry: Record<string, string>): void {
  // eslint-disable-next-line no-console
  console.error(JSON.stringify(entry));
}
