import { localeFromAcceptLanguage } from "../lib/locale";
import {
  FALLBACK_HTML_CSP,
  NON_HTML_CSP,
  PAGE_HEADERS,
  STATIC_SECURITY_HEADERS,
} from "../lib/security-headers";
import { checkBuildStamp, stampMismatchResponse } from "./build-stamp";
import {
  ACCESS_MAX_AGE_S,
  COOKIES,
  IDLE_MAX_AGE_S,
  PENDING_MAX_AGE_S,
  SEEN_MAX_AGE_S,
  clearCookie,
  isAal2,
  readCookies,
  sameOrigin,
  setCookie,
  tokenClaims,
} from "./session";
import { type AuthCode, type SupabaseAuth, type Tokens, createAuth } from "./supabase-auth";

/**
 * The vendor portal's Worker (D-167), wrapping OpenNext's:
 * - `/auth/sign-in`, `/auth/verify`, `/auth/sign-out`: Supabase Auth by fetch (src/worker/
 *   supabase-auth.ts). The tokens go only into the `__Host-` cookies (src/worker/session.ts); an
 *   AAL1 token never becomes a session (docs/AUTH.md §3).
 * - `/api/<service>/<method>`, only the routes in API_ROUTES: the access token from the cookie (or a
 *   fresh one from the refresh token) as `Authorization: Bearer`, through the API_GATEWAY service
 *   binding. The browser's cookies never reach the gateway.
 * - Every POST must come from this exact origin (CSRF), before anything else runs.
 * - Pages: `/` to the browser's language; a signed-out visit to sign-in; the code step only after
 *   the password step. The redirects are for the person; the API enforces access whatever they are.
 * Every response carries the security headers, and only the cookies set here.
 */

export interface FetchWorker<Env, Ctx> {
  fetch(request: Request, env: Env, ctx: Ctx): Promise<Response>;
}

export interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

/**
 * ENVIRONMENT must equal the build stamp. API_GATEWAY: the service binding to api-gateway (the
 * portal's only server-side binding, docs/ENV.md). SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY: the
 * project's origin and public key, plain vars (public values, D-167).
 */
export interface PortalEnv {
  ENVIRONMENT?: unknown;
  API_GATEWAY?: Fetcher;
  SUPABASE_URL?: unknown;
  SUPABASE_PUBLISHABLE_KEY?: unknown;
}

/** The API routes the page may call, slice by slice (slice 1: the store's name and status). */
export const API_ROUTES: ReadonlySet<string> = new Set(["/api/vendor-service/getVendor"]);

const LANGS = ["en", "fr"] as const;
type Lang = (typeof LANGS)[number];
const AUTH_PATHS = new Set(["/auth/sign-in", "/auth/verify", "/auth/sign-out"]);
/** A token this close to expiry is refreshed before it is sent. */
const REFRESH_EARLY_S = 60;
const MAX_BODY_BYTES = 16 * 1024;

const STATUS: Readonly<
  Record<AuthCode | "FORBIDDEN" | "NOT_FOUND" | "VALIDATION_FAILED" | "TWO_FACTOR_REQUIRED", number>
> = {
  INVALID_CREDENTIALS: 401,
  CODE_INVALID: 400,
  CAPTCHA_FAILED: 400,
  RATE_LIMITED: 429,
  SESSION_INVALID: 401,
  UNAVAILABLE: 503,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VALIDATION_FAILED: 400,
  TWO_FACTOR_REQUIRED: 403,
};

function errorResponse(code: keyof typeof STATUS, cookies: string[] = []): Response {
  const res = Response.json(
    { error: { code, requestId: crypto.randomUUID() } },
    { status: STATUS[code], headers: { "Cache-Control": "no-store" } },
  );
  for (const c of cookies) res.headers.append("Set-Cookie", c);
  return res;
}

function okResponse(body: unknown, cookies: string[]): Response {
  const res = Response.json(body, { headers: { "Cache-Control": "no-store" } });
  for (const c of cookies) res.headers.append("Set-Cookie", c);
  return res;
}

const ALL_CLEARED = [COOKIES.access, COOKIES.refresh, COOKIES.pending].map(clearCookie);

function sessionCookies(tokens: Tokens): string[] {
  return [
    setCookie(COOKIES.access, tokens.accessToken, ACCESS_MAX_AGE_S),
    setCookie(COOKIES.refresh, tokens.refreshToken, IDLE_MAX_AGE_S),
  ];
}

/**
 * The response with every security header, a CSP where it has none, and only `cookies` as
 * cookies: a cookie from Next.js or the gateway never reaches the browser.
 */
export function secureResponse(response: Response, cookies: readonly string[] = []): Response {
  if (response.status === 101) return response;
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

/**
 * The request api-gateway gets: the same path and body, and only the headers it needs (the page's
 * Origin, which the gateway checks against the vendor portal's origin; the content type; the
 * bearer). The browser's cookies and anything else it sent stay here.
 */
export function gatewayRequest(
  browser: Request,
  path: string,
  accessToken: string,
  body: string,
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    authorization: `Bearer ${accessToken}`,
  });
  const origin = browser.headers.get("origin");
  if (origin !== null) headers.set("origin", origin);
  return new Request(new URL(path, browser.url), { method: "POST", headers, body });
}

async function readJson(request: Request): Promise<Record<string, unknown> | undefined> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const str = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined;

/** The pending (AAL1) step: tokens and the factor, packed into one cookie value. */
interface Pending {
  a: string;
  r: string;
  f: string;
}

function packPending(p: Pending): string {
  return btoa(JSON.stringify(p)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unpackPending(value: string | undefined): Pending | undefined {
  if (value === undefined || value === "") return undefined;
  try {
    const p: unknown = JSON.parse(atob(value.replace(/-/g, "+").replace(/_/g, "/")));
    if (typeof p !== "object" || p === null) return undefined;
    const { a, r, f } = p as Record<string, unknown>;
    return typeof a === "string" && typeof r === "string" && typeof f === "string"
      ? { a, r, f }
      : undefined;
  } catch {
    return undefined;
  }
}

function authFor(env: PortalEnv): SupabaseAuth | undefined {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_PUBLISHABLE_KEY;
  if (typeof url !== "string" || typeof key !== "string" || url === "" || key === "") {
    return undefined;
  }
  return createAuth({ url, publishableKey: key });
}

async function signIn(request: Request, env: PortalEnv): Promise<Response> {
  const body = await readJson(request);
  const email = str(body?.["email"], 320);
  const password = str(body?.["password"], 1024);
  const captcha = str(body?.["turnstileToken"], 4096);
  if (email === undefined || password === undefined || captcha === undefined) {
    return errorResponse("VALIDATION_FAILED");
  }
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE");
  const signedIn = await auth.password(email, password, captcha);
  if (!signedIn.ok) return errorResponse(signedIn.code);
  const factor = await auth.factorId(signedIn.accessToken);
  if (!factor.ok) return errorResponse(factor.code);
  if (factor.factorId === undefined) {
    // No authenticator: the password alone never opens the portal (AAL1 refused).
    await auth.logout(signedIn.accessToken);
    return errorResponse("TWO_FACTOR_REQUIRED", [clearCookie(COOKIES.pending)]);
  }
  const pending = packPending({
    a: signedIn.accessToken,
    r: signedIn.refreshToken,
    f: factor.factorId,
  });
  return okResponse({ next: "code" }, [setCookie(COOKIES.pending, pending, PENDING_MAX_AGE_S)]);
}

async function verify(
  request: Request,
  env: PortalEnv,
  cookies: Map<string, string>,
): Promise<Response> {
  const pending = unpackPending(cookies.get(COOKIES.pending));
  if (pending === undefined)
    return errorResponse("SESSION_INVALID", [clearCookie(COOKIES.pending)]);
  const body = await readJson(request);
  const code = body?.["code"];
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return errorResponse("CODE_INVALID");
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE");
  const verified = await auth.verifyCode(pending.a, pending.f, code);
  if (!verified.ok) {
    const keep =
      verified.code === "CODE_INVALID" ||
      verified.code === "UNAVAILABLE" ||
      verified.code === "RATE_LIMITED";
    return errorResponse(verified.code, keep ? [] : [clearCookie(COOKIES.pending)]);
  }
  if (!isAal2(verified.accessToken)) {
    return errorResponse("TWO_FACTOR_REQUIRED", [clearCookie(COOKIES.pending)]);
  }
  return okResponse({ ok: true }, [
    ...sessionCookies(verified),
    setCookie(COOKIES.seen, "1", SEEN_MAX_AGE_S),
    clearCookie(COOKIES.pending),
  ]);
}

async function signOut(env: PortalEnv, cookies: Map<string, string>): Promise<Response> {
  const auth = authFor(env);
  const access = cookies.get(COOKIES.access);
  const refresh = cookies.get(COOKIES.refresh);
  if (auth !== undefined) {
    // End the session at Supabase too, not only here; a failure still signs this browser out.
    let token = access !== undefined && fresh(access) ? access : undefined;
    if (token === undefined && refresh !== undefined) {
      const renewed = await auth.refresh(refresh);
      if (renewed.ok) token = renewed.accessToken;
    }
    if (token !== undefined) await auth.logout(token);
  }
  return okResponse({ ok: true }, [...ALL_CLEARED, clearCookie(COOKIES.seen)]);
}

function fresh(accessToken: string): boolean {
  const exp = tokenClaims(accessToken)?.exp;
  return exp !== undefined && exp - REFRESH_EARLY_S > Date.now() / 1000;
}

async function api(
  request: Request,
  env: PortalEnv,
  cookies: Map<string, string>,
  path: string,
): Promise<Response> {
  if (!API_ROUTES.has(path) || new URL(request.url).search !== "")
    return errorResponse("NOT_FOUND");
  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) return errorResponse("VALIDATION_FAILED");

  let access = cookies.get(COOKIES.access);
  let refresh = cookies.get(COOKIES.refresh);
  const set: string[] = [];
  if (access !== undefined && !isAal2(access)) {
    // An AAL1 (or unreadable) token where a session should be: never sent anywhere.
    return errorResponse("SESSION_INVALID", ALL_CLEARED);
  }
  if (access === undefined || !fresh(access)) {
    if (refresh === undefined) return errorResponse("SESSION_INVALID", ALL_CLEARED);
    const auth = authFor(env);
    if (auth === undefined) return errorResponse("UNAVAILABLE");
    const renewed = await auth.refresh(refresh);
    if (!renewed.ok) {
      return renewed.code === "UNAVAILABLE" || renewed.code === "RATE_LIMITED"
        ? errorResponse("UNAVAILABLE")
        : errorResponse("SESSION_INVALID", ALL_CLEARED);
    }
    if (!isAal2(renewed.accessToken)) return errorResponse("SESSION_INVALID", ALL_CLEARED);
    access = renewed.accessToken;
    refresh = renewed.refreshToken;
    set.push(setCookie(COOKIES.access, access, ACCESS_MAX_AGE_S));
  }
  // The idle clock restarts on every call (12 h, docs/AUTH.md §3).
  set.push(setCookie(COOKIES.refresh, refresh ?? "", IDLE_MAX_AGE_S));

  if (env.API_GATEWAY === undefined) return errorResponse("UNAVAILABLE", set);
  let answer: Response;
  try {
    answer = await env.API_GATEWAY.fetch(gatewayRequest(request, path, access, body));
  } catch {
    return errorResponse("UNAVAILABLE", set);
  }
  // The gateway's answer with this Worker's cookies only. A 401 means the session is over
  // (revoked, signed out elsewhere): it ends here too.
  return secureResponse(answer, answer.status === 401 ? ALL_CLEARED : set);
}

function langOf(segment: string | undefined): Lang | undefined {
  return LANGS.find((l) => l === segment);
}

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { Location: location } });
}

/** A page request: the redirects; undefined lets Next.js answer. */
function pageRedirect(request: Request, cookies: Map<string, string>): Response | undefined {
  if (request.method !== "GET" && request.method !== "HEAD") return undefined;
  const { pathname } = new URL(request.url);
  if (pathname === "/") {
    return redirect(`/${localeFromAcceptLanguage(request.headers.get("accept-language"))}`);
  }
  const [, first, ...rest] = pathname.replace(/\/+$/, "").split("/");
  const lang = langOf(first);
  if (lang === undefined) return undefined;
  const signedIn = cookies.has(COOKIES.refresh);
  const page = rest.join("/");
  if (page === "sign-in") return signedIn ? redirect(`/${lang}`) : undefined;
  if (page === "sign-in/2fa")
    return cookies.has(COOKIES.pending) ? undefined : redirect(`/${lang}/sign-in`);
  if (!signedIn) {
    return redirect(cookies.has(COOKIES.seen) ? `/${lang}/sign-in?r=idle` : `/${lang}/sign-in`);
  }
  return undefined;
}

function log(entry: Record<string, string>): void {
  // No personal data and never a token: event and environment names only.
  // eslint-disable-next-line no-console
  console.error(JSON.stringify(entry));
}

export function portalWorker<Env extends PortalEnv, Ctx>(
  inner: FetchWorker<Env, Ctx>,
  stamp: { buildEnvironment: unknown },
): FetchWorker<Env, Ctx> {
  return {
    async fetch(request, env, ctx) {
      const check = checkBuildStamp(stamp.buildEnvironment, env.ENVIRONMENT);
      if (!check.ok) {
        log({ event: "build_stamp_mismatch", built: check.built, runtime: check.runtime });
        return secureResponse(stampMismatchResponse());
      }
      const { pathname } = new URL(request.url);
      const cookies = readCookies(request.headers.get("cookie"));
      const isApi = pathname.startsWith("/api/");
      if (AUTH_PATHS.has(pathname) || isApi) {
        if (request.method !== "POST") {
          const res = errorResponse("VALIDATION_FAILED");
          res.headers.set("Allow", "POST");
          return secureResponse(new Response(res.body, { status: 405, headers: res.headers }));
        }
        if (!sameOrigin(request)) return secureResponse(errorResponse("FORBIDDEN"));
        let res: Response;
        if (isApi) res = await api(request, env, cookies, pathname);
        else if (pathname === "/auth/sign-in") res = await signIn(request, env);
        else if (pathname === "/auth/verify") res = await verify(request, env, cookies);
        else res = await signOut(env, cookies);
        // Only this Worker's own cookies (set above, never the gateway's) go to the browser.
        return secureResponse(res, res.headers.getSetCookie());
      }
      const moved = pageRedirect(request, cookies);
      if (moved !== undefined) return secureResponse(moved);
      return secureResponse(await inner.fetch(request, env, ctx));
    },
  };
}
