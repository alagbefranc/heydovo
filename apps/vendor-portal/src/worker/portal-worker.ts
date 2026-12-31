import { MAX_ROWS_BYTES } from "../lib/import-limits";
import { LANG_COOKIE, localeFromAcceptLanguage } from "../lib/locale";
import {
  FALLBACK_HTML_CSP,
  NON_HTML_CSP,
  PAGE_HEADERS,
  STATIC_SECURITY_HEADERS,
} from "../lib/security-headers";
import { checkBuildStamp, stampMismatchResponse } from "./build-stamp";
import type { CodeCaps } from "./code-cap";
import {
  ACCESS_MAX_AGE_S,
  COOKIES,
  ENROL_MAX_AGE_S,
  PENDING_MAX_AGE_S,
  SEEN_MAX_AGE_S,
  clearCookie,
  hasNoStore,
  idleDeadline,
  isAal2,
  readCookies,
  readRefresh,
  refreshCookie,
  sameOrigin,
  setCookie,
  tokenClaims,
} from "./session";
import {
  type AuthCode,
  type Result,
  type SupabaseAuth,
  type Tokens,
  createAuth,
} from "./supabase-auth";

/**
 * The vendor portal's Worker (D-167), wrapping OpenNext's:
 * - `/auth/sign-in`, `/auth/verify`, `/auth/sign-out`: Supabase Auth by fetch (src/worker/
 *   supabase-auth.ts). The tokens go only into the `__Host-` cookies (src/worker/session.ts); an
 *   AAL1 token never becomes a session (docs/AUTH.md §3).
 * - Sign-up (D-023, D-203): `/auth/sign-up` (email, password, Turnstile; Supabase emails a 6-digit
 *   code), `/auth/sign-up/resend`, `/auth/sign-up/confirm` (the code; the password is set again
 *   under the new session, so an address someone else signed up first never keeps their
 *   password), then `/auth/enrol/start` and `/auth/enrol/verify` (the authenticator app: the first
 *   right code makes the AAL2 session). Every answer is the same whether or not the address has
 *   an account. Between the code and the authenticator the AAL1 tokens live in the enrol cookie,
 *   which `/api/*` never reads. A sign-in with no authenticator goes on to set one up only when
 *   the account belongs to no store.
 * - `/auth/step-up` (D-249): another authenticator code on the session the browser already has, for
 *   what needs one from the last 10 minutes (docs/AUTH.md §3); `/auth/refresh`: new tokens for that
 *   session. Neither ever clears a cookie: only the page's calls to `/api/*` and signing out do.
 *   After 10 wrong codes in an hour from a session that is signed in, it takes no more codes for an
 *   hour and stays signed in (D-257; VP_CODE_CAP, code-cap.ts). A missing counter fails closed.
 * - `/api/<service>/<method>`, only the routes in API_ROUTES: the access token from the cookie (or a
 *   fresh one from the refresh token) as `Authorization: Bearer`, through the API_GATEWAY service
 *   binding. The browser's cookies never reach the gateway.
 * - Every POST must come from this exact origin (CSRF), before anything else runs.
 * - `/auth/*` is rate limited (Workers rate limiting): every request per client IP, sign-in per
 *   account (a hash of the email), each code attempt per session; and 5 wrong codes at sign-in end
 *   the pending session at Supabase (the vendor signs in again). A missing limiter fails closed.
 * - Pages: GET and HEAD only; `/` to the browser's language; a signed-out visit to sign-in; the
 *   code step only after the password step. A link from another site arrives without the
 *   SameSite=Strict cookies, so that visit is bounced once through this origin (bouncePage). The
 *   redirects are for the person; the API enforces access whatever they are.
 * - The idle clock (12 h) restarts on every API call the person makes, not on background polling:
 *   a call carrying `X-VP-Background: 1` (slice 2's inbox polling) keeps the deadline it had.
 * Every response carries the security headers, and only the cookies set here. A refusal is logged
 * with its code and the requestId the page shows, never with personal data.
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
  /** Every `/auth/*` request, per client IP. */
  VP_AUTH_IP_LIMIT?: RateLimit;
  /** Sign-in and sign-up, per account (SHA-256 of the email). */
  VP_AUTH_ACCOUNT_LIMIT?: RateLimit;
  /**
   * Code attempts, per session (sign-in, the authenticator set-up, a fresh code) or per account
   * (the emailed code); and sign-up's emails, per client IP (`send|…`). 5 a minute each.
   */
  VP_AUTH_CODE_LIMIT?: RateLimit;
  /** Wrong codes from someone already signed in, one counter per session (code-cap-object.ts). */
  VP_CODE_CAP?: CodeCaps;
}

/** A Workers rate limiting binding. */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Wrong codes on one pending step before it ends and the vendor signs in again. */
export const MAX_CODE_TRIES = 5;
/** The background-call marker (M2): this call is not the person acting. */
export const BACKGROUND_HEADER = "x-vp-background";
/** On an answer: "1" when the person signed in is the store's owner (what their menu shows). */
const OWNER_HEADER = "x-vp-owner";

const ROWS_ROUTE = "/api/catalogue-quotes-service/addImportRows";
/** A page of Stripe's where the owner gives the store's bank account (D-255): the bank page's own. */
const BANK_ROUTE = "/api/wallet-payments-service/createConnectOnboardingLink";
/** Where that set-up stands at Stripe (D-256): the bank page's and Get started's step 4. */
const BANK_STATE_ROUTE = "/api/wallet-payments-service/getPayoutSetup";
/**
 * The API routes the page may call, slice by slice (slice 1: the store's name and status; slice 2:
 * the application, D-023: read it, and send step 1 of Get started).
 */
export const API_ROUTES: ReadonlySet<string> = new Set([
  "/api/vendor-service/getVendor",
  "/api/vendor-service/getApplication",
  "/api/vendor-service/apply",
  // Get started step 2 (D-191): the gateway takes the store from the session.
  "/api/vendor-service/getSetup",
  "/api/vendor-service/saveSetup",
  // Home once open (D-208): the store's own pause, and the week's figures (owner and manager; the
  // gateway refuses staff before either service is asked).
  "/api/vendor-service/pauseLocation",
  "/api/vendor-service/resumeLocation",
  "/api/wallet-payments-service/getVendorEarnings",
  // Earnings: the month's statement and the payouts (EARNINGS_ROUTES below).
  "/api/wallet-payments-service/getVendorStatement",
  "/api/wallet-payments-service/listVendorPayouts",
  BANK_ROUTE,
  BANK_STATE_ROUTE,
  // Your licence (D-194, D-195): the file base64 in the body through vendor-service's binding
  // (the owner's, or an applicant's), and read back to be offered as a download only.
  "/api/vendor-service/uploadDocument",
  "/api/vendor-service/uploadApplicationDocument",
  "/api/vendor-service/getDocumentFile",
  // The Orders page (D-198): the inbox and the vendor actions the contracts route through the
  // gateway; the gateway builds the actor from the session, so the store is never the page's.
  "/api/order-booking-service/listVendorOrders",
  "/api/order-booking-service/accept",
  "/api/order-booking-service/decline",
  "/api/order-booking-service/markReady",
  "/api/order-booking-service/verifyPickupCode",
  // Products, Menu and Services (D-209, D-210). Staff may only read the lists and switch stock: the
  // gateway refuses them the rest.
  "/api/catalogue-quotes-service/listVendorProducts",
  "/api/catalogue-quotes-service/listVendorServices",
  "/api/catalogue-quotes-service/getVendorProduct",
  "/api/catalogue-quotes-service/getVendorService",
  "/api/catalogue-quotes-service/upsertProduct",
  "/api/catalogue-quotes-service/upsertService",
  "/api/catalogue-quotes-service/setProductStock",
  "/api/catalogue-quotes-service/uploadProductImage",
  "/api/catalogue-quotes-service/getProductImages",
  // "Add many at once" (D-221, D-242): a file's rows as drafts, their check, and publishing them.
  // Not addImportPage: reading photos waits for the owner's decision.
  "/api/catalogue-quotes-service/startImport",
  ROWS_ROUTE,
  "/api/catalogue-quotes-service/getImport",
  "/api/catalogue-quotes-service/listImports",
  "/api/catalogue-quotes-service/saveImportItem",
  "/api/catalogue-quotes-service/publishImport",
  "/api/catalogue-quotes-service/discardImport",
]);
/** Refused while the bank page's flag is off. */
const BANK_ROUTES: ReadonlySet<string> = new Set([BANK_ROUTE, BANK_STATE_ROUTE]);
/** The Earnings page's own routes, refused while its flag is off. */
const EARNINGS_ROUTES: ReadonlySet<string> = new Set([
  "/api/wallet-payments-service/getVendorStatement",
  "/api/wallet-payments-service/listVendorPayouts",
]);
/**
 * Statements, payouts and the bank account are the owner's alone (D-220, D-255; the gateway and the
 * wallet refuse too), so this Worker refuses everyone else before the gateway is asked, with a code
 * nothing else answers: the page can tell it from any other 403. A changed token gets nowhere: the
 * gateway checks its signature, and auth-security that its role is the one the store's team has.
 */
const OWNER_ROUTES: ReadonlySet<string> = new Set([...EARNINGS_ROUTES, ...BANK_ROUTES]);
/** The pages with a flag, as the build has them (scripts/build-stamp.mjs). */
interface PagesOn {
  earnings: boolean;
  payouts: boolean;
}
/**
 * The uploads (a document, a product's photo): counted per client IP and read only after the session is checked, with the
 * gateway's own cap (a 10 MB file as base64, 13,333,336 characters, plus 64 KiB; D-194).
 */
const UPLOAD_ROUTES: ReadonlySet<string> = new Set([
  "/api/vendor-service/uploadDocument",
  "/api/vendor-service/uploadApplicationDocument",
  "/api/catalogue-quotes-service/uploadProductImage",
]);
const UPLOAD_MAX_BODY_BYTES = Math.ceil(10_000_000 / 3) * 4 + 64 * 1024;
/** The page's Turnstile token for the gateway (packages/contracts WEB_API.headers.turnstile). */
const TURNSTILE_HEADER = "x-turnstile-token";

const LANGS = ["en", "fr"] as const;
type Lang = (typeof LANGS)[number];
const AUTH_PATHS = new Set([
  "/auth/sign-in",
  "/auth/verify",
  "/auth/sign-out",
  "/auth/sign-up",
  "/auth/sign-up/confirm",
  "/auth/sign-up/resend",
  "/auth/enrol/start",
  "/auth/enrol/verify",
  "/auth/step-up",
  "/auth/refresh",
]);
/** docs/AUTH.md §3: at least 12 characters, no symbol rules; Supabase checks it too. */
const MIN_PASSWORD_CHARS = 12;
/** Supabase keeps 72 bytes of a password (bcrypt) and refuses a longer one. */
const MAX_PASSWORD_BYTES = 72;
const utf8Length = (text: string): number => new TextEncoder().encode(text).length;
/** Enough of an address to be worth sending to Supabase, which decides the rest. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** A token this close to expiry is refreshed before it is sent. */
const REFRESH_EARLY_S = 60;
const MAX_BODY_BYTES = 16 * 1024;

const STATUS: Readonly<
  Record<
    | AuthCode
    | "FORBIDDEN"
    | "OWNER_ONLY"
    | "NOT_FOUND"
    | "VALIDATION_FAILED"
    | "TWO_FACTOR_REQUIRED"
    | "PASSWORD_NOT_SET"
    | "TOO_MANY_CODES",
    number
  >
> = {
  INVALID_CREDENTIALS: 401,
  CODE_INVALID: 400,
  CAPTCHA_FAILED: 400,
  WEAK_PASSWORD: 400,
  EMAIL_INVALID: 400,
  PASSWORD_NOT_SET: 503,
  RATE_LIMITED: 429,
  SESSION_INVALID: 401,
  UNAVAILABLE: 503,
  FORBIDDEN: 403,
  OWNER_ONLY: 403,
  NOT_FOUND: 404,
  VALIDATION_FAILED: 400,
  TWO_FACTOR_REQUIRED: 403,
  TOO_MANY_CODES: 429,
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

const ALL_CLEARED = [COOKIES.access, COOKIES.refresh, COOKIES.pending, COOKIES.enrol].map(
  clearCookie,
);

function sessionCookies(tokens: Tokens): string[] {
  return [
    setCookie(COOKIES.access, tokens.accessToken, ACCESS_MAX_AGE_S),
    refreshCookie(tokens.refreshToken, idleDeadline()),
  ];
}

/** Undefined when the limiter lets the request through; a refusal code otherwise. */
async function limited(limiter: RateLimit | undefined, key: string): Promise<AuthCode | undefined> {
  if (limiter === undefined) return "UNAVAILABLE";
  try {
    return (await limiter.limit({ key })).success ? undefined : "RATE_LIMITED";
  } catch {
    return "UNAVAILABLE";
  }
}

/**
 * The per-IP limit (`VP_AUTH_IP_LIMIT`): fails closed without the binding; a request Cloudflare's
 * edge did not vouch for has no IP and is not counted.
 */
async function ipRefusal(request: Request, env: PortalEnv): Promise<AuthCode | undefined> {
  if (env.VP_AUTH_IP_LIMIT === undefined) return "UNAVAILABLE";
  const ip = clientIpKey(request);
  return ip === undefined ? undefined : limited(env.VP_AUTH_IP_LIMIT, ip);
}

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

/**
 * The client's IP as a rate-limit key, when Cloudflare's edge vouches for it (`request.cf` set):
 * an IPv4 address as is, an IPv6 one by its /64 (one subscriber's whole range).
 */
export function clientIpKey(request: Request): string | undefined {
  if ((request as { cf?: unknown }).cf === undefined) return undefined;
  let ip = request.headers.get("cf-connecting-ip")?.trim().toLowerCase() ?? "";
  if (ip === "" || ip.length > 45) return undefined;
  const mapped = /^::ffff:(.+)$/.exec(ip)?.[1];
  if (mapped !== undefined && IPV4.test(mapped)) ip = mapped;
  if (IPV4.test(ip)) return `ip|${ip}`;
  const halves = ip.split("::");
  if (halves.length > 2 || ip.includes(".")) return undefined;
  const head = halves[0] === undefined || halves[0] === "" ? [] : halves[0].split(":");
  const tail = halves[1] === undefined || halves[1] === "" ? [] : halves[1].split(":");
  const zeros = 8 - head.length - tail.length;
  if (halves.length === 1 ? zeros !== 0 : zeros < 1) return undefined;
  const groups = [...head, ...Array<string>(zeros).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return `ip|${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function accountKey(email: string): Promise<string> {
  return `account|${await sha256Hex(email.trim().toLowerCase())}`;
}

/** The counter of wrong codes answers in milliseconds; one that does not is not waited for. */
const CAP_TIMEOUT_MS = 3_000;

/** One call to a session's counter; undefined (and logged) when it failed or did not answer. */
async function askCap<T>(call: () => Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("no answer"));
      }, CAP_TIMEOUT_MS);
    });
    return await Promise.race([call(), late]);
  } catch {
    log({ event: "code_cap_failed" });
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Too many wrong codes from someone signed in: no cookie is touched, and when to come back. */
function pausedResponse(waitS: number): Response {
  const res = errorResponse("TOO_MANY_CODES");
  res.headers.set("Retry-After", String(waitS));
  return res;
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
 * bearer; the Turnstile token, which the gateway checks on apply). The browser's cookies and
 * anything else it sent stay here.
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
  const turnstile = browser.headers.get(TURNSTILE_HEADER);
  if (turnstile !== null) headers.set(TURNSTILE_HEADER, turnstile);
  return new Request(new URL(path, browser.url), { method: "POST", headers, body });
}

/** The body as text, counted in bytes as it arrives; undefined (the rest unread) past the cap. */
async function readText(
  request: Request,
  max: number = MAX_BODY_BYTES,
): Promise<string | undefined> {
  if (request.body === null) return "";
  // A declared length over the cap is refused unread (as the gateway's readBody does).
  const declared = request.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= max)) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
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

async function readJson(request: Request): Promise<Record<string, unknown> | undefined> {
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

const str = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined;

/** The pending (AAL1) step: tokens and the factor, packed into one cookie value. */
interface Pending {
  a: string;
  r: string;
  f: string;
  /** Wrong codes so far. */
  n?: number;
  /**
   * Sign-up only: the address (its hash) whose emailed code was accepted but whose password is
   * not set yet. Until it is, this session opens nothing but another try at setting it.
   */
  w?: string;
}

function packPending(p: Pending): string {
  return btoa(JSON.stringify(p)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unpackPending(value: string | undefined): Pending | undefined {
  if (value === undefined || value === "") return undefined;
  try {
    const p: unknown = JSON.parse(atob(value.replace(/-/g, "+").replace(/_/g, "/")));
    if (typeof p !== "object" || p === null) return undefined;
    const { a, r, f, n, w } = p as Record<string, unknown>;
    if (typeof a !== "string" || typeof r !== "string" || typeof f !== "string") return undefined;
    return {
      a,
      r,
      f,
      ...(typeof n === "number" && Number.isInteger(n) && n >= 0 ? { n } : {}),
      // Anything there at all counts as "waiting": an odd value never opens the next step.
      ...(w === undefined ? {} : { w: typeof w === "string" ? w : "?" }),
    };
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
  const refused = await limited(env.VP_AUTH_ACCOUNT_LIMIT, await accountKey(email));
  if (refused !== undefined) return errorResponse(refused);
  const signedIn = await auth.password(email, password, captcha);
  if (!signedIn.ok) return errorResponse(signedIn.code);
  const factor = await auth.factorId(signedIn.accessToken);
  if (!factor.ok) {
    // The password step made a session that nothing will use: it ends now.
    await auth.logout(signedIn.accessToken);
    return errorResponse(factor.code === "SESSION_INVALID" ? "UNAVAILABLE" : factor.code);
  }
  if (factor.factorId === undefined) {
    if (hasNoStore(signedIn.accessToken)) {
      // A sign-up left before its authenticator was set up (the email is confirmed: Supabase
      // refuses the password otherwise): on to that step. Still no session (D-203).
      return okResponse({ next: "enrol" }, [
        enrolCookie({ a: signedIn.accessToken, r: signedIn.refreshToken, f: "" }),
        clearCookie(COOKIES.pending),
      ]);
    }
    // No authenticator on an account that has a store: the password alone never opens the portal
    // (AAL1 refused), and only support resets a store's authenticator (docs/AUTH.md §3).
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

const enrolCookie = (p: Pending): string =>
  setCookie(COOKIES.enrol, packPending(p), ENROL_MAX_AGE_S);

/** The email as Supabase keys it, or undefined when it is not shaped like one. */
function emailOf(value: unknown): string | undefined {
  const email = str(value, 320)?.trim().toLowerCase();
  return email !== undefined && EMAIL_SHAPE.test(email) ? email : undefined;
}

/**
 * Sign-up's emails (the first code and each new one), 5 a minute per client IP on top of the
 * per-email limit: one visitor cannot spend the project's email allowance on many addresses.
 */
async function sendRefusal(request: Request, env: PortalEnv): Promise<AuthCode | undefined> {
  if (env.VP_AUTH_CODE_LIMIT === undefined) return "UNAVAILABLE";
  const ip = clientIpKey(request);
  return ip === undefined ? undefined : limited(env.VP_AUTH_CODE_LIMIT, `send|${ip}`);
}

/**
 * Step 1 of sign-up (D-023): Supabase makes the account and emails the code. The answer is the
 * same whether the address is new, waiting on its code, or already has an account (then Supabase
 * sends nothing): the page goes on to the code step either way.
 */
async function signUp(request: Request, env: PortalEnv): Promise<Response> {
  const body = await readJson(request);
  const password = str(body?.["password"], 1024);
  const captcha = str(body?.["turnstileToken"], 4096);
  if (str(body?.["email"], 320) === undefined || password === undefined || captcha === undefined) {
    return errorResponse("VALIDATION_FAILED");
  }
  const email = emailOf(body?.["email"]);
  if (email === undefined) return errorResponse("EMAIL_INVALID");
  // Checked here so the page hears early; it is sent to Supabase only with the emailed code.
  if (password.length < MIN_PASSWORD_CHARS || utf8Length(password) > MAX_PASSWORD_BYTES) {
    return errorResponse("WEAK_PASSWORD");
  }
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE");
  const refused =
    (await limited(env.VP_AUTH_ACCOUNT_LIMIT, await accountKey(email))) ??
    (await sendRefusal(request, env));
  if (refused !== undefined) return errorResponse(refused);
  const made = await auth.signUp(email, captcha);
  if (!made.ok) return errorResponse(made.code);
  logUnsent("/auth/sign-up", made.unsent);
  return okResponse({ next: "code" }, []);
}

/** A code that was not sent though the page is told it was (no enumeration): for the operators. */
function logUnsent(route: string, reason: string | undefined): void {
  if (reason !== undefined) log({ event: "auth_code_unsent", route, reason });
}

/** Another code for a sign-up waiting on one; the same answer for any address. */
async function resendCode(request: Request, env: PortalEnv): Promise<Response> {
  const body = await readJson(request);
  const email = emailOf(body?.["email"]);
  const captcha = str(body?.["turnstileToken"], 4096);
  if (email === undefined || captcha === undefined) return errorResponse("VALIDATION_FAILED");
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE");
  const refused =
    (await limited(env.VP_AUTH_ACCOUNT_LIMIT, await accountKey(email))) ??
    (await sendRefusal(request, env));
  if (refused !== undefined) return errorResponse(refused);
  const sent = await auth.resend(email, captcha);
  if (!sent.ok) return errorResponse(sent.code);
  logUnsent("/auth/sign-up/resend", sent.unsent);
  return okResponse({ ok: true }, []);
}

/**
 * Step 2 of sign-up: the emailed code. A right one confirms the address and starts an AAL1
 * session, under which the password is set to the one this person typed: Supabase keeps the
 * FIRST password given for an address until it is confirmed, so without this, someone who signed
 * an address up before its owner would know the owner's password (D-203). Then only the enrol
 * cookie: the portal opens after the authenticator step.
 */
async function confirmSignUp(
  request: Request,
  env: PortalEnv,
  cookies: Map<string, string>,
): Promise<Response> {
  const body = await readJson(request);
  const email = emailOf(body?.["email"]);
  const password = str(body?.["password"], 1024);
  const code = body?.["code"];
  if (email === undefined || password === undefined) return errorResponse("VALIDATION_FAILED");
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return errorResponse("CODE_INVALID");
  if (password.length < MIN_PASSWORD_CHARS || utf8Length(password) > MAX_PASSWORD_BYTES) {
    return errorResponse("WEAK_PASSWORD");
  }
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE");
  const account = await accountKey(email);
  const refused =
    (await limited(env.VP_AUTH_ACCOUNT_LIMIT, account)) ??
    (await limited(env.VP_AUTH_CODE_LIMIT, `signup-code|${account}`));
  if (refused !== undefined) return errorResponse(refused);
  // A code already accepted for this address on this browser, its password still to set (an
  // earlier try failed there, or Supabase refused that password): the code is spent, so the
  // session it gave is used again.
  const waiting = unpackPending(cookies.get(COOKIES.enrol));
  let session: { a: string; r: string };
  if (waiting?.w === account) session = { a: waiting.a, r: waiting.r };
  else {
    const confirmed = await auth.confirmEmail(email, code);
    if (!confirmed.ok) return errorResponse(confirmed.code);
    session = { a: confirmed.accessToken, r: confirmed.refreshToken };
  }
  let set = await auth.setPassword(session.a, password);
  if (!set.ok && set.code === "UNAVAILABLE") set = await auth.setPassword(session.a, password);
  if (set.ok) return okResponse({ next: "enrol" }, [enrolCookie({ ...session, f: "" })]);
  if (set.code === "SESSION_INVALID")
    return errorResponse("UNAVAILABLE", [clearCookie(COOKIES.enrol)]);
  // The address is proven and its password is still the one nobody knows (`signUp`): the session
  // waits in the cookie, good only for setting the password, for 15 minutes.
  return errorResponse(set.code === "WEAK_PASSWORD" ? "WEAK_PASSWORD" : "PASSWORD_NOT_SET", [
    enrolCookie({ ...session, f: "", w: account }),
  ]);
}

/**
 * Step 3 of sign-up: a new authenticator factor for the AAL1 session in the enrol cookie. The key
 * and Supabase's QR picture go to the page once (no-store); a factor left unfinished by an
 * earlier visit is removed first. An account that already has an authenticator gets nothing.
 */
async function enrolStart(env: PortalEnv, cookies: Map<string, string>): Promise<Response> {
  const pending = unpackPending(cookies.get(COOKIES.enrol));
  // Only an account with no store sets up its first authenticator by itself (`signIn` decides
  // the same), and only once its password is its own.
  if (pending === undefined || !hasNoStore(pending.a)) {
    return errorResponse("SESSION_INVALID", [clearCookie(COOKIES.enrol)]);
  }
  if (pending.w !== undefined) return errorResponse("SESSION_INVALID");
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE");
  const has = await auth.factors(pending.a);
  if (!has.ok) {
    const keep = has.code === "UNAVAILABLE" || has.code === "RATE_LIMITED";
    return errorResponse(has.code, keep ? [] : [clearCookie(COOKIES.enrol)]);
  }
  if (has.factorId !== undefined) {
    await auth.logout(pending.a);
    return errorResponse("SESSION_INVALID", [clearCookie(COOKIES.enrol)]);
  }
  for (const id of has.unverified.slice(0, 10)) await auth.unenrol(pending.a, id);
  const made = await auth.enrol(pending.a);
  if (!made.ok) return errorResponse(made.code === "SESSION_INVALID" ? "UNAVAILABLE" : made.code);
  return okResponse({ secret: made.secret, uri: made.uri, qr: made.qr }, [
    enrolCookie({ a: pending.a, r: pending.r, f: made.factorId }),
  ]);
}

/**
 * The code step of sign-in (`step: "pending"`) and of the authenticator set-up (`"enrol"`): the
 * same checks, limits and 5-code cap, on that step's own cookie.
 */
async function verify(
  request: Request,
  env: PortalEnv,
  cookies: Map<string, string>,
  step: "pending" | "enrol" = "pending",
): Promise<Response> {
  const name = COOKIES[step];
  const maxAge = step === "enrol" ? ENROL_MAX_AGE_S : PENDING_MAX_AGE_S;
  const pending = unpackPending(cookies.get(name));
  // Only a token from before the code step belongs in this cookie. A signed-in session's codes are
  // counted at `/auth/step-up` (D-257), and not taken here.
  if (pending === undefined || isAal2(pending.a))
    return errorResponse("SESSION_INVALID", [clearCookie(name)]);
  // An enrolment not started yet has no factor to check a code against.
  if (pending.f === "" || pending.w !== undefined) return errorResponse("SESSION_INVALID");
  const body = await readJson(request);
  const code = body?.["code"];
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return errorResponse("CODE_INVALID");
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE");
  const tooMany = async (): Promise<Response> => {
    // The pending session ends at Supabase too, so a kept copy of the cookie is worth nothing.
    await auth.logout(pending.a);
    return errorResponse("TOO_MANY_CODES", [clearCookie(name)]);
  };
  const refused = await limited(
    env.VP_AUTH_CODE_LIMIT,
    `code|${tokenClaims(pending.a)?.sessionId ?? pending.f}`,
  );
  if (refused === "RATE_LIMITED") return tooMany();
  if (refused !== undefined) return errorResponse(refused);
  const verified = await auth.verifyCode(pending.a, pending.f, code);
  if (!verified.ok) {
    if (verified.code === "CODE_INVALID") {
      const tries = (pending.n ?? 0) + 1;
      if (tries >= MAX_CODE_TRIES) return tooMany();
      return errorResponse("CODE_INVALID", [
        setCookie(name, packPending({ ...pending, n: tries }), maxAge),
      ]);
    }
    const keep = verified.code === "UNAVAILABLE" || verified.code === "RATE_LIMITED";
    return errorResponse(verified.code, keep ? [] : [clearCookie(name)]);
  }
  if (!isAal2(verified.accessToken)) {
    return errorResponse("TWO_FACTOR_REQUIRED", [clearCookie(name)]);
  }
  return okResponse({ ok: true }, [
    ...sessionCookies(verified),
    setCookie(COOKIES.seen, "1", SEEN_MAX_AGE_S),
    clearCookie(name),
  ]);
}

/**
 * New tokens for the session behind a refresh token: a two-step one, or the reason there is none
 * (SESSION_INVALID: it is over; anything else: not now).
 */
async function renewed(auth: SupabaseAuth, refreshToken: string): Promise<Result<Tokens>> {
  const answer = await auth.refresh(refreshToken);
  if (answer.ok)
    return isAal2(answer.accessToken) ? answer : { ok: false, code: "SESSION_INVALID" };
  const notNow = answer.code === "UNAVAILABLE" || answer.code === "RATE_LIMITED";
  return notNow ? answer : { ok: false, code: "SESSION_INVALID" };
}

/**
 * New tokens for the session this browser has, and when its newest authenticator code was accepted
 * (epoch seconds by Supabase's clock, as auth-security-service reads it): the page asks around a
 * fresh code (src/lib/step-up.ts), and once a store has applied, so the token names it. Asked again
 * after a lost answer, Supabase gives the tokens it gave then.
 */
async function refreshSession(env: PortalEnv, cookies: Map<string, string>): Promise<Response> {
  const refresh = readRefresh(cookies.get(COOKIES.refresh));
  if (refresh === undefined) return errorResponse("SESSION_INVALID");
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE");
  const tokens = await renewed(auth, refresh.token);
  if (!tokens.ok) return errorResponse(tokens.code);
  const twoFactorAt = tokenClaims(tokens.accessToken)?.twoFactorAt ?? 0;
  return okResponse({ ok: true, twoFactorAt }, sessionCookies(tokens));
}

/**
 * A fresh code on a session that is already two-step (D-249). Supabase checks it with the person's
 * own verified authenticator and answers new tokens for the same session, the newest code's time in
 * them. Its tries count with the sign-in's. It spends the refresh token once at most, so a lost
 * answer leaves this browser one token behind, which Supabase still takes; two behind would end
 * the session. An access token about to run out is therefore refused, not renewed here (the page
 * asks `/auth/refresh` first). No refusal touches a cookie: a wrong code signs nobody out.
 *
 * The session's wrong codes are counted too (D-257): a try is taken from its counter before the code
 * is checked, and only once Supabase has answered for the token (`factorId`), so a made-up one
 * cannot spend another session's tries. It is given back when the code was right, never sent, or
 * turned away by Supabase's own rate limit unread. Without Supabase's answer about a code it stays
 * taken: the code may have been right, and `/auth/refresh` would say so, which would make every such
 * guess a free one.
 */
async function stepUp(
  request: Request,
  env: PortalEnv,
  cookies: Map<string, string>,
): Promise<Response> {
  const access = cookies.get(COOKIES.access) ?? "";
  const sessionId = tokenClaims(access)?.sessionId;
  const live = readRefresh(cookies.get(COOKIES.refresh)) !== undefined;
  if (!live || sessionId === undefined || !isAal2(access) || !fresh(access)) {
    return errorResponse("SESSION_INVALID");
  }
  const code = (await readJson(request))?.["code"];
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return errorResponse("CODE_INVALID");
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE");
  const refused = await limited(env.VP_AUTH_CODE_LIMIT, `code|${sessionId}`);
  if (refused !== undefined) return errorResponse(refused);
  const factor = await auth.factorId(access);
  if (!factor.ok) return errorResponse(factor.code);
  if (factor.factorId === undefined) return errorResponse("TWO_FACTOR_REQUIRED");
  const name = await sha256Hex(sessionId);
  const cap = () => {
    if (env.VP_CODE_CAP === undefined) throw new Error("no counter");
    return env.VP_CODE_CAP.getByName(name);
  };
  const taken = await askCap(async () => cap().take());
  if (taken === undefined) return errorResponse("UNAVAILABLE");
  if (!taken.isAllowed) return pausedResponse(taken.waitS);
  const verified = await auth.verifyCode(access, factor.factorId, code);
  const isFree = verified.ok || "neverSent" in verified || verified.code === "RATE_LIMITED";
  if (isFree) await askCap(async () => cap().giveBack(taken.at));
  else if (verified.code === "CODE_INVALID" && taken.waitS !== undefined)
    return pausedResponse(taken.waitS);
  if (!verified.ok) return errorResponse(verified.code);
  if (!isAal2(verified.accessToken)) return errorResponse("TWO_FACTOR_REQUIRED");
  return okResponse({ ok: true }, sessionCookies(verified));
}

const SIGNED_OUT = [...ALL_CLEARED, clearCookie(COOKIES.seen)];

/**
 * Ends the session at Supabase too (and a pending code step's), not only here. This browser is
 * signed out whatever happens; when Supabase could not be reached the answer says so (503), so
 * the page never claims the session ended there.
 */
async function signOut(env: PortalEnv, cookies: Map<string, string>): Promise<Response> {
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE", SIGNED_OUT);
  let reached = true;
  for (const name of [COOKIES.pending, COOKIES.enrol]) {
    const pending = unpackPending(cookies.get(name));
    if (pending !== undefined) reached = (await auth.logout(pending.a)) && reached;
  }
  const access = cookies.get(COOKIES.access);
  const refresh = readRefresh(cookies.get(COOKIES.refresh));
  let token = access !== undefined && fresh(access) ? access : undefined;
  if (token === undefined && refresh !== undefined) {
    const answer = await auth.refresh(refresh.token);
    if (answer.ok) token = answer.accessToken;
    else if (answer.code !== "SESSION_INVALID") reached = false;
  }
  if (token !== undefined) reached = (await auth.logout(token)) && reached;
  return reached ? okResponse({ ok: true }, SIGNED_OUT) : errorResponse("UNAVAILABLE", SIGNED_OUT);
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
  on: PagesOn,
): Promise<Response> {
  if (!API_ROUTES.has(path) || new URL(request.url).search !== "")
    return errorResponse("NOT_FOUND");
  if (!on.earnings && EARNINGS_ROUTES.has(path)) return errorResponse("NOT_FOUND");
  if (!on.payouts && BANK_ROUTES.has(path)) return errorResponse("NOT_FOUND");
  if (path === "/api/vendor-service/apply" || UPLOAD_ROUTES.has(path)) {
    // The gateway sees no client IP through the binding, so apply's and the uploads' per-IP limit
    // is here (the same budget as /auth/*); the gateway still limits them per subject. Fails closed.
    const refused = await ipRefusal(request, env);
    if (refused !== undefined) return errorResponse(refused);
  }

  let access = cookies.get(COOKIES.access);
  const refresh = readRefresh(cookies.get(COOKIES.refresh));
  // No refresh token (or its idle deadline passed): no session, whatever else the browser holds.
  if (refresh === undefined) return errorResponse("SESSION_INVALID", ALL_CLEARED);
  if (access !== undefined && !isAal2(access)) {
    // An AAL1 (or unreadable) token where a session should be: never sent anywhere.
    return errorResponse("SESSION_INVALID", ALL_CLEARED);
  }
  // The person acting restarts the idle clock; background polling keeps the deadline it had.
  const background = request.headers.get(BACKGROUND_HEADER) === "1";
  const deadline = background ? refresh.deadlineS : idleDeadline();
  const set: string[] = [];
  if (access === undefined || !fresh(access)) {
    const auth = authFor(env);
    if (auth === undefined) return errorResponse("UNAVAILABLE");
    const tokens = await renewed(auth, refresh.token);
    if (!tokens.ok) {
      return tokens.code === "SESSION_INVALID"
        ? errorResponse("SESSION_INVALID", ALL_CLEARED)
        : errorResponse("UNAVAILABLE");
    }
    access = tokens.accessToken;
    set.push(setCookie(COOKIES.access, access, ACCESS_MAX_AGE_S));
    set.push(refreshCookie(tokens.refreshToken, deadline));
  } else if (!background) {
    // The idle clock restarts (12 h, docs/AUTH.md §3).
    set.push(refreshCookie(refresh.token, deadline));
  }

  const isOwner = tokenClaims(access)?.role === "owner";
  if (OWNER_ROUTES.has(path) && !isOwner) return errorResponse("OWNER_ONLY", set);

  // Read only now, once session cookies are present and well formed (not verified here: the
  // gateway verifies them). An upload's body is up to 13.4 MB (D-194 review M1); a declared
  // length over the cap is refused unread.
  const body = await readText(
    request,
    UPLOAD_ROUTES.has(path)
      ? UPLOAD_MAX_BODY_BYTES
      : path === ROWS_ROUTE
        ? // What the page fits a call into, the gateway's own cap. Not counted per client IP: a long
          // list is many calls a minute, and that count is the sign-in's too; the gateway limits it
          // per subject.
          MAX_ROWS_BYTES
        : MAX_BODY_BYTES,
  );
  if (body === undefined) return errorResponse("VALIDATION_FAILED", set);

  if (env.API_GATEWAY === undefined) return errorResponse("UNAVAILABLE", set);
  let answer: Response;
  try {
    answer = await env.API_GATEWAY.fetch(gatewayRequest(request, path, access, body));
  } catch {
    return errorResponse("UNAVAILABLE", set);
  }
  // The gateway's answer with this Worker's cookies only. A 401 means the session is over
  // (revoked, signed out elsewhere): it ends here too.
  const res = secureResponse(answer, answer.status === 401 ? ALL_CLEARED : set);
  res.headers.delete(OWNER_HEADER);
  if (isOwner) res.headers.set(OWNER_HEADER, "1");
  return res;
}

function langOf(segment: string | undefined): Lang | undefined {
  return LANGS.find((l) => l === segment);
}

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { Location: location } });
}

/**
 * Set by the bounce page, so an arrival is never bounced twice (no loop). It goes once the reload
 * came with its session: the next arrival, a second trip to Stripe say, is bounced again.
 */
const BOUNCED = "__Host-vp-b";

/**
 * A link from another site (an email, a text) is a cross-site navigation: the browser leaves the
 * SameSite=Strict cookies out, and a signed-in vendor would land on sign-in. This page reloads the
 * same address from this origin, which sends them. No script; nothing but the reload.
 */
function bouncePage(): Response {
  return new Response(
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta http-equiv="refresh" content="0"><title>Hey Dovo</title></head><body></body></html>',
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        // Lax, so it does come back even if the reload were cross-site: one bounce at most.
        "Set-Cookie": `${BOUNCED}=1; Path=/; Max-Age=30; HttpOnly; Secure; SameSite=Lax`,
      },
    },
  );
}

function crossSiteArrival(request: Request, cookies: Map<string, string>): boolean {
  return (
    request.method === "GET" &&
    request.headers.get("sec-fetch-site") === "cross-site" &&
    request.headers.get("sec-fetch-mode") === "navigate" &&
    !cookies.has(COOKIES.refresh) &&
    !cookies.has(BOUNCED)
  );
}

/** The bank page, after the language. */
const BANK_PAGE = "settings/payouts";
/**
 * Where Stripe sends the owner back (the wallet's return and refresh addresses, D-248), which no
 * wallet knows the language of: the one the page was left in (src/lib/payouts.ts `keepLang`), else
 * the browser's. Of the query only Stripe's own answer goes on.
 */
function backFromStripe(request: Request, cookies: Map<string, string>): Response {
  const lang =
    langOf(cookies.get(LANG_COOKIE)) ??
    localeFromAcceptLanguage(request.headers.get("accept-language"));
  const asked = new URL(request.url).searchParams;
  const answer = ["done", "refresh"].find((name) => asked.get(name) === "1");
  return redirect(`/${lang}/${BANK_PAGE}${answer === undefined ? "" : `?${answer}=1`}`);
}

/** A page request: the redirects; undefined lets Next.js answer. */
function pageRedirect(
  request: Request,
  cookies: Map<string, string>,
  on: PagesOn,
): Response | undefined {
  const { pathname } = new URL(request.url);
  if (pathname === "/") {
    return redirect(`/${localeFromAcceptLanguage(request.headers.get("accept-language"))}`);
  }
  const path = pathname.replace(/\/+$/, "");
  if (on.payouts && path === `/${BANK_PAGE}`) return backFromStripe(request, cookies);
  const [, first, ...rest] = path.split("/");
  const lang = langOf(first);
  if (lang === undefined) return undefined;
  if (crossSiteArrival(request, cookies)) return bouncePage();
  const signedIn = readRefresh(cookies.get(COOKIES.refresh)) !== undefined;
  const page = rest.join("/");
  if (page === "sign-in" || page === "sign-up") return signedIn ? redirect(`/${lang}`) : undefined;
  if (page === "sign-in/2fa")
    return cookies.has(COOKIES.pending) ? undefined : redirect(`/${lang}/sign-in`);
  if (page === "sign-up/authenticator")
    return cookies.has(COOKIES.enrol) ? undefined : redirect(`/${lang}/sign-in`);
  if (!signedIn) {
    return redirect(cookies.has(COOKIES.seen) ? `/${lang}/sign-in?r=idle` : `/${lang}/sign-in`);
  }
  if (page === "earnings" && !on.earnings) return redirect(`/${lang}`);
  if (page === BANK_PAGE && !on.payouts) return redirect(`/${lang}`);
  return undefined;
}

async function authRoute(
  request: Request,
  env: PortalEnv,
  cookies: Map<string, string>,
  pathname: string,
): Promise<Response> {
  const refused = await ipRefusal(request, env);
  if (refused !== undefined) {
    // Signing out still signs this browser out.
    return errorResponse(refused, pathname === "/auth/sign-out" ? SIGNED_OUT : []);
  }
  if (pathname === "/auth/sign-in") return signIn(request, env);
  if (pathname === "/auth/verify") return verify(request, env, cookies);
  if (pathname === "/auth/sign-up") return signUp(request, env);
  if (pathname === "/auth/sign-up/resend") return resendCode(request, env);
  if (pathname === "/auth/sign-up/confirm") return confirmSignUp(request, env, cookies);
  if (pathname === "/auth/enrol/start") return enrolStart(env, cookies);
  if (pathname === "/auth/enrol/verify") return verify(request, env, cookies, "enrol");
  if (pathname === "/auth/step-up") return stepUp(request, env, cookies);
  if (pathname === "/auth/refresh") return refreshSession(env, cookies);
  return signOut(env, cookies);
}

/** The code and the id the page shows (support can match them), and nothing personal. */
async function logRefusal(res: Response, route: string, isApi: boolean): Promise<void> {
  try {
    const body = (await res.clone().json()) as { error?: { code?: unknown; requestId?: unknown } };
    const { code, requestId } = body.error ?? {};
    if (typeof code !== "string") return;
    log({
      event: isApi ? "api_refused" : "auth_refused",
      route,
      status: String(res.status),
      code,
      requestId: typeof requestId === "string" ? requestId : "",
    });
  } catch {
    // Not a JSON refusal: nothing to log here.
  }
}

function log(entry: Record<string, string>): void {
  // No personal data and never a token: event and environment names only.
  // eslint-disable-next-line no-console
  console.error(JSON.stringify(entry));
}

/**
 * `stamp`: what the build was made with (scripts/build-stamp.mjs). `earningsEnabled` and
 * `payoutsEnabled`: the Earnings and bank pages' flags; anything but true refuses the page and its
 * routes, as the build leaves out the way to it.
 */
export function portalWorker<Env extends PortalEnv, Ctx>(
  inner: FetchWorker<Env, Ctx>,
  stamp: { buildEnvironment: unknown; earningsEnabled: unknown; payoutsEnabled: unknown },
): FetchWorker<Env, Ctx> {
  const on = { earnings: stamp.earningsEnabled === true, payouts: stamp.payoutsEnabled === true };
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
        if (isApi) res = await api(request, env, cookies, pathname, on);
        else res = await authRoute(request, env, cookies, pathname);
        if (!res.ok) await logRefusal(res, pathname, isApi);
        // Only this Worker's own cookies (set above, never the gateway's) go to the browser.
        return secureResponse(res, res.headers.getSetCookie());
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        const res = errorResponse("VALIDATION_FAILED");
        res.headers.set("Allow", "GET, HEAD");
        return secureResponse(new Response(res.body, { status: 405, headers: res.headers }));
      }
      const moved = pageRedirect(request, cookies, on);
      if (moved !== undefined) return secureResponse(moved, moved.headers.getSetCookie());
      const isThrough = cookies.has(BOUNCED) && cookies.has(COOKIES.refresh);
      return secureResponse(
        await inner.fetch(request, env, ctx),
        isThrough ? [clearCookie(BOUNCED)] : [],
      );
    },
  };
}
