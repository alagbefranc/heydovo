import { checkBuildStamp, stampMismatchResponse } from "./build-stamp";
import {
  type Code,
  errorResponse,
  isCode,
  log,
  notAllowed,
  okResponse,
  readJson,
  redirect,
  secureResponse,
} from "./http";
import { type RateLimit, ipLimited, limited, sha256Hex } from "./limits";
import {
  ACCESS_MAX_AGE_S,
  COOKIES,
  ENDED_MAX_AGE_S,
  ENROL_MAX_AGE_S,
  IDLE_S,
  PENDING_MAX_AGE_S,
  SAID_MAX_AGE_S,
  SEEN_MAX_AGE_S,
  type Said,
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
import { type Result, type SupabaseAuth, type Tokens, createAuth } from "./supabase-auth";

/**
 * The staff portal's Worker (D-247), wrapping OpenNext's. It copies the vendor portal's (D-167,
 * D-203, D-260) where the two do the same, and differs where staff do.
 *
 * - Behind the flag (`staffPortalEnabled`, off by default): off, every page and route is a 404. The
 *   static files (`/_next/static/*`, `/photos/*`) never come here, flag or no flag: Cloudflare serves
 *   them itself, as the vendor portal's. They hold the pages' code and words, never data.
 * - `/auth/sign-in` (email, password, the human check, which Supabase judges), `/auth/verify` (the
 *   6-digit code), `/auth/enrol/start` and `/auth/enrol/verify` (the first authenticator): Supabase
 *   Auth by fetch. Tokens go only into the `__Host-` cookies, and a one-step (AAL1) token never
 *   becomes a session. No sign-up and no password reset: there is no route for either.
 * - `/auth/session`, the staff check: the two locks (D-080). Cloudflare Access's header goes on to
 *   api-gateway exactly as it came, beside our own sign-in's token; the gateway checks both and
 *   that they name the same email. This Worker decides nothing about who is staff. Each check that
 *   lets the person in counts as use at auth-security-service, so the page asks only when a person
 *   opened it or did something, never by itself.
 * - `/auth/sign-out`: its answer says what happened, here and at Supabase, and the sign-in page
 *   says only that (`COOKIES.said`). After it, this browser takes no answer about that session any
 *   more, however late one comes (`COOKIES.ended`).
 * - Every POST must come from this exact origin (CSRF), before anything else runs.
 * - The staff check is limited per session; every other `/auth/*` call per client IP, and besides,
 *   sign-in per account and the code steps per session (limits.ts says what such a limit is worth).
 * - Pages: GET and HEAD only; a signed-out visit goes to sign-in, and each sign-in step opens only
 *   after the one before. These redirects are for the person; the services refuse whatever they are.
 * - A session a new sign-in takes the place of, and one the gateway says is over, also end at
 *   Supabase, after the answer and best effort (`Later`): nobody waits for it, and only signing out
 *   says whether it worked.
 * Every response carries the security headers and only the cookies set here. A refusal is logged
 * with its code and the id the page shows, never with personal data.
 */

/** Work that goes on after the answer has gone (Cloudflare's `ExecutionContext`). */
export interface Later {
  waitUntil(work: Promise<unknown>): void;
}

export interface FetchWorker<Env, Ctx> {
  fetch(request: Request, env: Env, ctx: Ctx): Promise<Response>;
}

export interface PortalEnv {
  /** Must equal the build stamp. */
  ENVIRONMENT?: unknown;
  /** The service binding to api-gateway, the only other Worker this one reaches. */
  API_GATEWAY?: { fetch(request: Request): Promise<Response> };
  /** The project's origin and publishable key: public values (docs/ENV.md). */
  SUPABASE_URL?: unknown;
  SUPABASE_PUBLISHABLE_KEY?: unknown;
  /** Every `/auth/*` request but the staff check, per client IP. */
  AP_AUTH_IP_LIMIT?: RateLimit;
  /** Sign-in, per account (a hash of the email); the staff check, per session (a hash of its id). */
  AP_AUTH_ACCOUNT_LIMIT?: RateLimit;
  /** Code tries, per session: past it the sign-in ends (`verify`). */
  AP_AUTH_CODE_LIMIT?: RateLimit;
}

type Cookies = Map<string, string>;

const AUTH_PATHS = new Set([
  "/auth/sign-in",
  "/auth/verify",
  "/auth/enrol/start",
  "/auth/enrol/verify",
  "/auth/session",
  "/auth/sign-out",
]);

/** Cloudflare Access's token on the admin host's requests (packages/contracts WEB_API.headers). */
const ACCESS_HEADER = "cf-access-jwt-assertion";

/**
 * The staff route the check asks: a read every staff role may make, of the blocks of a customer
 * with an id nobody has, so nothing is read and nothing is told. It stands in until the contract has
 * a method that answers who is signed in and in which role (docs/PENDING.md, `getMyAccess`).
 */
const CHECK_PATH = "/api/auth-security-service/listBlocks";
const CHECK_BODY = JSON.stringify({
  subject: { type: "user", userId: "00000000-0000-7000-8000-000000000000" },
});
/** Longer than the gateway's own waits, so its answer comes first when it has one. */
const CHECK_TIMEOUT_MS = 20_000;

/**
 * An access token with less life than this is renewed before the staff check: one that let the
 * person in always outlasts the 30 minutes that start then, so signing out for lack of use can
 * still tell Supabase.
 */
const RENEW_UNDER_S = IDLE_S + 120;
/** A token this close to its end is not used to sign out. */
const EXPIRY_MARGIN_S = 60;
/** A password time further ahead than this is not Supabase's. */
const CLOCK_SKEW_S = 60;

const nowS = (): number => Math.floor(Date.now() / 1000);

const str = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined;

const say = (what: Said): string => setCookie(COOKIES.said, what, SAID_MAX_AGE_S);

const ALL_CLEARED = [
  COOKIES.access,
  COOKIES.refresh,
  COOKIES.pending,
  COOKIES.enrol,
  COOKIES.seen,
].map(clearCookie);

/** The session is over: its cookies go, and the sign-in page may say why. */
const over = (why?: Said): Response =>
  errorResponse("SESSION_INVALID", why === undefined ? ALL_CLEARED : [...ALL_CLEARED, say(why)]);

/** A step between the password and the session: its AAL1 tokens and the factor, in one cookie. */
interface Step {
  a: string;
  r: string;
  /** The factor's id; empty while an authenticator has not been started. */
  f: string;
  /** This browser's own count of wrong codes: a convenience, never a limit (`verify`). */
  n?: number;
}

const stepCookie = (name: string, step: Step): string =>
  setCookie(
    name,
    btoa(JSON.stringify(step)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
    name === COOKIES.enrol ? ENROL_MAX_AGE_S : PENDING_MAX_AGE_S,
  );

function readStep(value: string | undefined): Step | undefined {
  if (value === undefined || value === "") return undefined;
  try {
    const step: unknown = JSON.parse(atob(value.replace(/-/g, "+").replace(/_/g, "/")));
    if (typeof step !== "object" || step === null) return undefined;
    const { a, r, f, n } = step as Record<string, unknown>;
    if (typeof a !== "string" || typeof r !== "string" || typeof f !== "string") return undefined;
    const isCount = typeof n === "number" && Number.isInteger(n) && n >= 0;
    return { a, r, f, ...(isCount ? { n } : {}) };
  } catch {
    return undefined;
  }
}

function authFor(env: PortalEnv): SupabaseAuth | undefined {
  const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: key } = env;
  if (typeof url !== "string" || typeof key !== "string" || url === "" || key === "") {
    return undefined;
  }
  return createAuth({ url, publishableKey: key });
}

/** A failure that says nothing about the session: it may work in a moment. */
const isNotNow = (code: Code): boolean => code === "UNAVAILABLE" || code === "RATE_LIMITED";

const sessionCookies = (tokens: Tokens, deadlineS: number): string[] => [
  setCookie(COOKIES.access, tokens.accessToken, ACCESS_MAX_AGE_S),
  refreshCookie(tokens.refreshToken, deadlineS),
];

/** A session's id as it is kept in a cookie or a limiter's key: 128 bits of its hash. */
async function sessionHash(token: string): Promise<string | undefined> {
  const id = tokenClaims(token)?.sessionId;
  return id === undefined ? undefined : (await sha256Hex(id)).slice(0, 32);
}

/** The newest sessions this browser signed out of; a browser rarely ends more in an hour. */
const ENDED_KEPT = 4;
const endedSessions = (cookies: Cookies): string[] =>
  (cookies.get(COOKIES.ended) ?? "").split(".").filter((h) => /^[0-9a-f]{32}$/.test(h));

/**
 * Whether this browser signed out of the token's session. Tabs share their cookies, so an answer
 * that was on its way in one tab while another signed out can still put that session's cookies
 * back; they count for nothing from then on, and go with the next answer.
 */
async function isEnded(cookies: Cookies, token: string): Promise<boolean> {
  const ended = endedSessions(cookies);
  if (ended.length === 0) return false;
  const hash = await sessionHash(token);
  return hash !== undefined && ended.includes(hash);
}

/**
 * A token to end the browser's session with: its own or, when that is about to run out, a new one.
 * Without either, nobody knows whether the session is over.
 */
async function tokenToEnd(
  auth: SupabaseAuth,
  access: string | undefined,
  refreshToken: string | undefined,
): Promise<Result<{ accessToken: string }>> {
  if (access !== undefined && outlasts(access, EXPIRY_MARGIN_S)) {
    return { ok: true, accessToken: access };
  }
  if (refreshToken === undefined) return { ok: false, code: "SESSION_INVALID" };
  return auth.refresh(refreshToken);
}

/** The one-step tokens of sign-ins this browser left half-way. */
const stepTokens = (cookies: Cookies): string[] =>
  [COOKIES.pending, COOKIES.enrol].flatMap((name) => readStep(cookies.get(name))?.a ?? []);

/** Ends the session a new sign-in takes the place of, unless it is that very one (`fresh`). */
async function endReplaced(auth: SupabaseAuth, cookies: Cookies, fresh: string): Promise<void> {
  const access = cookies.get(COOKIES.access);
  const id = tokenClaims(access ?? "")?.sessionId;
  if (id === undefined || id === tokenClaims(fresh)?.sessionId) return;
  const live = await tokenToEnd(auth, access, readRefresh(cookies.get(COOKIES.refresh))?.token);
  if (live.ok) await auth.logout(live.accessToken);
}

async function signIn(
  request: Request,
  env: PortalEnv,
  cookies: Cookies,
  later: Later,
): Promise<Response> {
  const body = await readJson(request);
  const email = str(body?.["email"], 320);
  const password = str(body?.["password"], 1024);
  const captcha = str(body?.["turnstileToken"], 4096);
  if (email === undefined || password === undefined || captcha === undefined) {
    return errorResponse("VALIDATION_FAILED");
  }
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE");
  const account = `account|${await sha256Hex(email.trim().toLowerCase())}`;
  const refused = await limited(env.AP_AUTH_ACCOUNT_LIMIT, account);
  if (refused !== undefined) return errorResponse(refused);
  const signedIn = await auth.password(email, password, captcha);
  if (!signedIn.ok) return errorResponse(signedIn.code);
  const factor = await auth.factorId(signedIn.accessToken);
  if (!factor.ok) {
    // The password made a session that nothing will use: it ends now.
    await auth.logout(signedIn.accessToken);
    return errorResponse(factor.code === "SESSION_INVALID" ? "UNAVAILABLE" : factor.code);
  }
  const step = { a: signedIn.accessToken, r: signedIn.refreshToken, f: factor.factorId ?? "" };
  const endHalfDone = (): void => {
    for (const token of stepTokens(cookies)) later.waitUntil(auth.logout(token));
  };
  if (factor.factorId !== undefined) {
    endHalfDone();
    return okResponse({ next: "code" }, [
      stepCookie(COOKIES.pending, step),
      clearCookie(COOKIES.enrol),
    ]);
  }
  if (!hasNoStore(signedIn.accessToken)) {
    await auth.logout(signedIn.accessToken);
    return errorResponse("TWO_FACTOR_REQUIRED");
  }
  endHalfDone();
  // The owner made the account and nobody has set up its authenticator yet: that is next.
  return okResponse({ next: "enrol" }, [
    stepCookie(COOKIES.enrol, step),
    clearCookie(COOKIES.pending),
  ]);
}

/**
 * Whether a step's password is recent enough, by the time Supabase signed into the token. The
 * cookie's own life says nothing here: a browser can keep a cookie for as long as it likes, but a
 * token with another time in it is refused by Supabase.
 */
function isRecent(token: string, maxAgeS: number): boolean {
  const at = tokenClaims(token)?.passwordAt;
  return at !== undefined && at <= nowS() + CLOCK_SKEW_S && nowS() - at <= maxAgeS;
}

type StepName = "pending" | "enrol";
const STEP_MAX_AGE_S: Record<StepName, number> = {
  pending: PENDING_MAX_AGE_S,
  enrol: ENROL_MAX_AGE_S,
};

/** The step's cookie, when its password is recent; otherwise the answer that ends the step. */
async function stepOf(
  env: PortalEnv,
  cookies: Cookies,
  name: StepName,
): Promise<{ step: Step; auth: SupabaseAuth } | Response> {
  const gone = [clearCookie(COOKIES[name]), say("late")];
  const step = readStep(cookies.get(COOKIES[name]));
  // Only a token from before the code belongs in these cookies.
  if (step === undefined || isAal2(step.a) || (await isEnded(cookies, step.a))) {
    return errorResponse("SESSION_INVALID", gone);
  }
  const auth = authFor(env);
  if (auth === undefined) return errorResponse("UNAVAILABLE");
  if (!isRecent(step.a, STEP_MAX_AGE_S[name])) {
    await auth.logout(step.a);
    return errorResponse("SESSION_INVALID", gone);
  }
  return { step, auth };
}

/** Supabase refused a step: it is kept when that may pass, and otherwise over, whatever the code. */
const stepRefusal = (code: Code, name: StepName): Response =>
  isNotNow(code)
    ? errorResponse(code)
    : errorResponse("SESSION_INVALID", [clearCookie(COOKIES[name]), say("late")]);

/**
 * A new authenticator for the account in the enrol cookie. The key and the QR picture go to the page
 * once (no-store); one left unfinished by an earlier visit is removed first. An account that has
 * an authenticator, or a store, gets nothing.
 */
async function enrolStart(env: PortalEnv, cookies: Cookies): Promise<Response> {
  const found = await stepOf(env, cookies, "enrol");
  if (found instanceof Response) return found;
  const { step, auth } = found;
  const gone = [clearCookie(COOKIES.enrol), say("late")];
  if (!hasNoStore(step.a)) return errorResponse("SESSION_INVALID", gone);
  const has = await auth.factors(step.a);
  if (!has.ok) return stepRefusal(has.code, "enrol");
  if (has.factorId !== undefined) {
    await auth.logout(step.a);
    return errorResponse("SESSION_INVALID", gone);
  }
  for (const id of has.unverified.slice(0, 10)) await auth.unenrol(step.a, id);
  const made = await auth.enrol(step.a);
  if (!made.ok) return errorResponse(made.code === "SESSION_INVALID" ? "UNAVAILABLE" : made.code);
  return okResponse({ secret: made.secret, uri: made.uri, qr: made.qr }, [
    stepCookie(COOKIES.enrol, { ...step, f: made.factorId }),
  ]);
}

/** An honest browser's wrong codes before its sign-in ends (a convenience: see `verify`). */
const MAX_CODE_TRIES = 5;

/**
 * The code step of sign-in and of the authenticator set-up.
 *
 * What stops a guesser is on this side of the browser: `AP_AUTH_CODE_LIMIT` counts every try by the
 * session's id (5 a minute), and past it the sign-in ends at Supabase, so any copy of the cookie is
 * worth nothing; and a sign-in takes codes only while its password is recent (`isRecent`). So one
 * password, with its human check, buys about 25 tries. Nothing here counts them over an hour, or
 * across sign-ins: the vendor portal's counter of ten in an hour (D-257) is that portal's own, for
 * people already signed in, and neither api-gateway nor auth-security-service sees a sign-in's code.
 *
 * The count in the cookie (`n`) is a convenience only: the person is told on their fifth wrong
 * code, however slowly they typed. Whoever sends an older cookie again resets it.
 */
async function verify(
  request: Request,
  env: PortalEnv,
  cookies: Cookies,
  name: StepName,
  later: Later,
): Promise<Response> {
  const found = await stepOf(env, cookies, name);
  if (found instanceof Response) return found;
  const { step, auth } = found;
  // An authenticator not started yet has no factor to check a code against.
  if (step.f === "") return errorResponse("SESSION_INVALID");
  const code = (await readJson(request))?.["code"];
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return errorResponse("CODE_INVALID");
  const tooMany = async (): Promise<Response> => {
    await auth.logout(step.a);
    return errorResponse("TOO_MANY_CODES", [clearCookie(COOKIES[name]), say("codes")]);
  };
  const key = `code|${tokenClaims(step.a)?.sessionId ?? step.f}`;
  const refused = await limited(env.AP_AUTH_CODE_LIMIT, key);
  if (refused === "RATE_LIMITED") return tooMany();
  if (refused !== undefined) return errorResponse(refused);
  const verified = await auth.verifyCode(step.a, step.f, code);
  if (!verified.ok) {
    if (verified.code === "CODE_INVALID") {
      const tries = (step.n ?? 0) + 1;
      if (tries >= MAX_CODE_TRIES) return tooMany();
      return errorResponse("CODE_INVALID", [stepCookie(COOKIES[name], { ...step, n: tries })]);
    }
    return stepRefusal(verified.code, name);
  }
  if (!isAal2(verified.accessToken)) {
    return errorResponse("TWO_FACTOR_REQUIRED", [clearCookie(COOKIES[name])]);
  }
  later.waitUntil(endReplaced(auth, cookies, verified.accessToken));
  return okResponse({ ok: true }, [
    ...sessionCookies(verified, idleDeadline()),
    setCookie(COOKIES.seen, "1", SEEN_MAX_AGE_S),
    clearCookie(COOKIES[name]),
    clearCookie(COOKIES.said),
  ]);
}

/** New two-step tokens, or why there are none (SESSION_INVALID: the session is over). */
async function renewed(auth: SupabaseAuth, refreshToken: string): Promise<Result<Tokens>> {
  const answer = await auth.refresh(refreshToken);
  if (answer.ok) {
    return isAal2(answer.accessToken) ? answer : { ok: false, code: "SESSION_INVALID" };
  }
  return isNotNow(answer.code) ? answer : { ok: false, code: "SESSION_INVALID" };
}

/** Whether a token has at least this many seconds left. */
function outlasts(accessToken: string, seconds: number): boolean {
  const exp = tokenClaims(accessToken)?.exp;
  return exp !== undefined && exp - nowS() >= seconds;
}

/**
 * What api-gateway gets: the question, the person's token, this page's origin, and Cloudflare
 * Access's header exactly as it came (none when none came: the gateway then refuses). The browser's
 * cookies and anything else it sent stay here.
 */
function checkRequest(browser: Request, accessToken: string): Request {
  const { origin } = new URL(browser.url);
  const headers = new Headers({
    "content-type": "application/json",
    authorization: `Bearer ${accessToken}`,
    origin,
  });
  const assertion = browser.headers.get(ACCESS_HEADER);
  if (assertion !== null) headers.set(ACCESS_HEADER, assertion);
  return new Request(new URL(CHECK_PATH, origin), {
    method: "POST",
    headers,
    body: CHECK_BODY,
    redirect: "manual",
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
}

/** The gateway's answer to the staff check: let in, or its own code and id. */
async function askGateway(
  request: Request,
  env: PortalEnv,
  accessToken: string,
): Promise<{ isStaff: true } | { isStaff: false; code: Code; requestId?: unknown }> {
  try {
    if (env.API_GATEWAY === undefined) return { isStaff: false, code: "UNAVAILABLE" };
    const answer = await env.API_GATEWAY.fetch(checkRequest(request, accessToken));
    const body = (await answer.json()) as {
      blocks?: unknown;
      error?: { code?: unknown; requestId?: unknown };
    } | null;
    if (answer.status === 200 && Array.isArray(body?.blocks)) return { isStaff: true };
    const { code, requestId } = body?.error ?? {};
    return { isStaff: false, code: isCode(code) ? code : "UNAVAILABLE", requestId };
  } catch {
    return { isStaff: false, code: "UNAVAILABLE" };
  }
}

/** The staff check: is this browser's session one the gateway lets in, right now? */
async function session(
  request: Request,
  env: PortalEnv,
  cookies: Cookies,
  later: Later,
): Promise<Response> {
  const refresh = readRefresh(cookies.get(COOKIES.refresh));
  if (refresh === undefined) return over(cookies.has(COOKIES.seen) ? "idle" : undefined);
  let access = cookies.get(COOKIES.access);
  // A one-step (or unreadable) token where a session should be is never sent anywhere.
  if (access !== undefined && !isAal2(access)) return over();
  if (access !== undefined && (await isEnded(cookies, access))) return over();
  const refused = await limited(
    env.AP_AUTH_ACCOUNT_LIMIT,
    `session|${await sha256Hex(tokenClaims(access ?? "")?.sessionId ?? refresh.token)}`,
  );
  if (refused !== undefined) return errorResponse(refused);

  let tokens: Tokens;
  let kept: string[] = [];
  if (access !== undefined && outlasts(access, RENEW_UNDER_S)) {
    tokens = { accessToken: access, refreshToken: refresh.token };
  } else {
    const auth = authFor(env);
    if (auth === undefined) return errorResponse("UNAVAILABLE");
    const answer = await renewed(auth, refresh.token);
    if (!answer.ok) return isNotNow(answer.code) ? errorResponse(answer.code) : over("ended");
    if (await isEnded(cookies, answer.accessToken)) {
      await auth.logout(answer.accessToken);
      return over();
    }
    tokens = answer;
    // Supabase has spent the old refresh token, so the new one is kept whatever comes next.
    kept = sessionCookies(tokens, refresh.deadlineS);
  }
  access = tokens.accessToken;

  const check = await askGateway(request, env, access);
  if (!check.isStaff) {
    if (check.code === "SESSION_INVALID") {
      // The browser forgets it here, so it ends at Supabase too, if it has not already.
      const auth = authFor(env);
      if (auth !== undefined) later.waitUntil(auth.logout(access));
      return errorResponse("SESSION_INVALID", [...ALL_CLEARED, say("ended")], check.requestId);
    }
    // Anything else can be put right (Google's sign-in, a role, a service that is down) with the
    // session kept: the page says which, and offers to try again or to sign out.
    return errorResponse(check.code, kept, check.requestId);
  }
  return okResponse({ ok: true, email: tokenClaims(access)?.email ?? "", idleInS: IDLE_S }, [
    ...sessionCookies(tokens, idleDeadline()),
    setCookie(COOKIES.seen, "1", SEEN_MAX_AGE_S),
  ]);
}

/**
 * Signing out: `reason` "idle" (the page's 30 minutes ran out), "cancel" (a sign-in left half-way)
 * or none (the person asked). The answer is the only thing the page may take for a sign-out:
 * `signedOut` (this browser's cookies are gone with it) and `everywhere` (Supabase ended the
 * session, or said it was over). `refused`: the limit's own answer, and then Supabase is not asked.
 */
async function signOut(
  request: Request,
  env: PortalEnv,
  cookies: Cookies,
  refused: Code | undefined,
): Promise<Response> {
  const reason = (await readJson(request))?.["reason"];
  const refresh = readRefresh(cookies.get(COOKIES.refresh));
  const access = cookies.get(COOKIES.access);
  const isLive =
    refresh !== undefined && !(access !== undefined && (await isEnded(cookies, access)));
  // Another tab was in use meanwhile: this tab's clock was the wrong one.
  if (reason === "idle" && isLive) {
    return okResponse({ signedOut: false, idleInS: refresh.deadlineS - nowS() });
  }

  const auth = refused === undefined ? authFor(env) : undefined;
  let everywhere = auth !== undefined;
  const ending = stepTokens(cookies);
  if (auth !== undefined) {
    if (access !== undefined || refresh !== undefined) {
      const live = await tokenToEnd(auth, access, refresh?.token);
      if (live.ok) ending.push(live.accessToken);
      else if (live.isOver !== true) everywhere = false;
    }
    for (const token of ending) everywhere = (await auth.logout(token)) && everywhere;
  }

  const hashes = await Promise.all(
    [...ending, ...(access === undefined ? [] : [access])].map(sessionHash),
  );
  const ended = [...endedSessions(cookies), ...hashes.filter((h) => h !== undefined)];
  const list = [...new Set(ended)].slice(-ENDED_KEPT);
  const here: Said = refused === "RATE_LIMITED" ? "out-limit" : "out-local";
  const said: Said | undefined =
    reason === "cancel" ? undefined : reason === "idle" ? "idle" : everywhere ? "out" : here;
  return okResponse({ signedOut: true, everywhere }, [
    ...ALL_CLEARED,
    said === undefined ? clearCookie(COOKIES.said) : say(said),
    ...(list.length === 0 ? [] : [setCookie(COOKIES.ended, list.join("."), ENDED_MAX_AGE_S)]),
  ]);
}

/**
 * Arriving from Cloudflare Access's own login page (another site) is a cross-site navigation: the
 * browser leaves the SameSite=Strict cookies out, and someone signed in would land on sign-in. This
 * page reloads the same address from this origin, which sends them. No script; nothing but that.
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
        "Set-Cookie": `${COOKIES.bounced}=1; Path=/; Max-Age=30; HttpOnly; Secure; SameSite=Lax`,
      },
    },
  );
}

const isCrossSiteArrival = (request: Request, cookies: Cookies): boolean =>
  request.method === "GET" &&
  request.headers.get("sec-fetch-site") === "cross-site" &&
  request.headers.get("sec-fetch-mode") === "navigate" &&
  !cookies.has(COOKIES.refresh) &&
  !cookies.has(COOKIES.bounced);

/** A page: where to send the person instead, if anywhere, and the cookies that go with it. */
async function page(
  request: Request,
  cookies: Cookies,
): Promise<{ moved?: Response; cookies: string[] }> {
  if (isCrossSiteArrival(request, cookies)) {
    const bounce = bouncePage();
    return { moved: bounce, cookies: bounce.headers.getSetCookie() };
  }
  const path = new URL(request.url).pathname.replace(/\/+$/, "");
  const access = cookies.get(COOKIES.access);
  const isLive = readRefresh(cookies.get(COOKIES.refresh)) !== undefined;
  // Cookies that are no session (a one-step token, a session this browser signed out of) go.
  const isFalse = access !== undefined && (!isAal2(access) || (await isEnded(cookies, access)));
  const signedIn = isLive && !isFalse;
  const set = isFalse ? [clearCookie(COOKIES.access), clearCookie(COOKIES.refresh)] : [];
  if (signedIn && cookies.has(COOKIES.bounced)) set.push(clearCookie(COOKIES.bounced));

  const to = (location: string, more: string[] = []) => ({
    moved: redirect(location),
    cookies: [...set, ...more],
  });
  if (path === "/sign-in") return signedIn ? to("/") : { cookies: set };
  if (path === "/sign-in/code") {
    return readStep(cookies.get(COOKIES.pending)) === undefined ? to("/sign-in") : { cookies: set };
  }
  if (path === "/sign-in/authenticator") {
    return readStep(cookies.get(COOKIES.enrol)) === undefined ? to("/sign-in") : { cookies: set };
  }
  if (signedIn) return { cookies: set };
  // This browser had a session and it ran out by itself: the 30 minutes.
  const lapsed = cookies.has(COOKIES.seen) && !isFalse;
  return to("/sign-in", lapsed ? [clearCookie(COOKIES.seen), say("idle")] : []);
}

async function authRoute(
  request: Request,
  env: PortalEnv,
  cookies: Cookies,
  pathname: string,
  later: Later,
): Promise<Response> {
  // The staff check has a count of its own, per session: people who work behind one address would
  // use up the address's together.
  if (pathname === "/auth/session") return session(request, env, cookies, later);
  const refused = await ipLimited(env.AP_AUTH_IP_LIMIT, request);
  // Signing out signs this browser out whatever the limit says.
  if (pathname === "/auth/sign-out") return signOut(request, env, cookies, refused);
  if (refused !== undefined) return errorResponse(refused);
  if (pathname === "/auth/sign-in") return signIn(request, env, cookies, later);
  if (pathname === "/auth/verify") return verify(request, env, cookies, "pending", later);
  if (pathname === "/auth/enrol/start") return enrolStart(env, cookies);
  return verify(request, env, cookies, "enrol", later);
}

/** The code and the id the page shows (they can be matched), and nothing personal. */
async function logRefusal(res: Response, route: string): Promise<void> {
  const { error } = (await res.clone().json()) as { error: { code: string; requestId: string } };
  log({
    event: "auth_refused",
    route,
    status: String(res.status),
    code: error.code,
    requestId: error.requestId,
  });
}

/** `stamp`: what the build was made with (scripts/build-stamp.mjs). Anything but true is off. */
export function portalWorker<Env extends PortalEnv, Ctx extends Later>(
  inner: FetchWorker<Env, Ctx>,
  stamp: { buildEnvironment: unknown; staffPortalEnabled: unknown },
): FetchWorker<Env, Ctx> {
  return {
    async fetch(request, env, ctx) {
      const check = checkBuildStamp(stamp.buildEnvironment, env.ENVIRONMENT);
      if (!check.ok) {
        log({ event: "build_stamp_mismatch", built: check.built, runtime: check.runtime });
        return secureResponse(stampMismatchResponse());
      }
      if (stamp.staffPortalEnabled !== true) {
        return secureResponse(new Response("Not found\n", { status: 404 }));
      }
      const { pathname } = new URL(request.url);
      const cookies = readCookies(request.headers.get("cookie"));
      if (AUTH_PATHS.has(pathname)) {
        if (request.method !== "POST") return secureResponse(notAllowed("POST"));
        if (!sameOrigin(request)) return secureResponse(errorResponse("FORBIDDEN"));
        const res = await authRoute(request, env, cookies, pathname, ctx);
        if (!res.ok) await logRefusal(res, pathname);
        return secureResponse(res, res.headers.getSetCookie());
      }
      // No page calls a service through this Worker yet; each route is added with its page.
      if (/^\/(?:api|auth)(?:\/|$)/.test(pathname))
        return secureResponse(errorResponse("NOT_FOUND"));
      if (request.method !== "GET" && request.method !== "HEAD") {
        return secureResponse(notAllowed("GET, HEAD"));
      }
      const { moved, cookies: set } = await page(request, cookies);
      return secureResponse(moved ?? (await inner.fetch(request, env, ctx)), set);
    },
  };
}
