/**
 * Supabase Auth by plain fetch to `<SUPABASE_URL>/auth/v1` (D-167: no @supabase package, adding
 * one is "Ask before you"). Called only by the portal's Worker, never by the page. Every request
 * carries the project's publishable key as `apikey` (a public value, docs/ENV.md) and, where it
 * acts for the person, their own token.
 *
 * Turnstile on sign-in is checked by Supabase Auth itself (its captcha setting, provider Turnstile):
 * the token travels as `gotrue_meta_security.captcha_token`. A check in this Worker could be
 * skipped by calling `/auth/v1` directly with the public key; Supabase's cannot.
 *
 * Errors become an `AuthCode`; Supabase's own wording never reaches the page.
 */

export type AuthCode =
  | "INVALID_CREDENTIALS"
  | "CODE_INVALID"
  | "CAPTCHA_FAILED"
  | "WEAK_PASSWORD"
  | "EMAIL_INVALID"
  | "RATE_LIMITED"
  | "SESSION_INVALID"
  | "UNAVAILABLE";

export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

export type Result<T> = ({ ok: true } & T) | { ok: false; code: AuthCode };

/** `neverSent`: it failed before the code left this Worker, so nothing checked it. */
export type CodeResult = Result<Tokens> | { ok: false; code: AuthCode; neverSent: true };

const FETCH_TIMEOUT_MS = 8_000;

const CREDENTIALS = new Set(["invalid_credentials", "invalid_grant", "email_not_confirmed"]);
const CODE = new Set([
  // A wrong, used or stale emailed code (sign-up); Supabase says the same for an unknown address.
  "otp_expired",
  "mfa_verification_failed",
  "mfa_challenge_expired",
  "mfa_verification_rejected",
]);
const SESSION = new Set([
  "refresh_token_not_found",
  "refresh_token_already_used",
  "session_not_found",
  "session_expired",
  "bad_jwt",
  "user_not_found",
]);

/** What a refusal from Supabase Auth means for the page. */
/** Refusals of a send that are the same for every address (see `sendAnswer`). */
const SEND_REFUSALS: ReadonlySet<AuthCode> = new Set([
  "CAPTCHA_FAILED",
  "EMAIL_INVALID",
  "RATE_LIMITED",
]);
/** The project's own set-up refusing every sign-up: sign-ups off, or our throwaway password. */
const SEND_SETUP_FAULTS = new Set(["signup_disabled", "email_provider_disabled", "weak_password"]);

/** 43 random characters plus one of each class a project's password rules can ask for (47 bytes). */
function throwawayPassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const text = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${text}aA1!`;
}

export function authCode(status: number, body: unknown): AuthCode {
  const code = errorCode(body);
  if (status === 429) return "RATE_LIMITED";
  if (code === "captcha_failed") return "CAPTCHA_FAILED";
  // Too short, or found in a breach (Supabase's leaked-password check).
  if (code === "weak_password") return "WEAK_PASSWORD";
  if (code === "email_address_invalid") return "EMAIL_INVALID";
  if (CODE.has(code)) return "CODE_INVALID";
  if (CREDENTIALS.has(code)) return "INVALID_CREDENTIALS";
  if (SESSION.has(code) || status === 401) return "SESSION_INVALID";
  return "UNAVAILABLE";
}

function errorCode(body: unknown): string {
  const b = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  return typeof b["error_code"] === "string"
    ? b["error_code"]
    : typeof b["error"] === "string"
      ? b["error"]
      : "";
}

/**
 * Supabase sends one email a minute to an address. Its refusal inside that minute would tell a
 * sign-up waiting on its code from any other address, so it is taken as "sent" (D-203): the code
 * already emailed still works.
 */
const sentAlready = (body: unknown): boolean => errorCode(body) === "over_email_send_rate_limit";

/** The ids of the person's authenticator (TOTP) factors with this status, from `GET /user`. */
function totpFactors(user: unknown, wanted: "verified" | "unverified"): string[] {
  if (typeof user !== "object" || user === null) return [];
  const factors = (user as { factors?: unknown }).factors;
  if (!Array.isArray(factors)) return [];
  const ids: string[] = [];
  for (const f of factors as unknown[]) {
    if (typeof f !== "object" || f === null) continue;
    const { id, factor_type: type, status } = f as Record<string, unknown>;
    if (typeof id === "string" && type === "totp" && status === wanted) ids.push(id);
  }
  return ids;
}

/** The id of the person's verified authenticator (TOTP) factor, from `GET /user`. */
export function verifiedTotp(user: unknown): string | undefined {
  return totpFactors(user, "verified")[0];
}

/** Authenticator factors started and never finished (a set-up page left half-way). */
export function unverifiedTotp(user: unknown): string[] {
  return totpFactors(user, "unverified");
}

/** What the authenticator app needs: the key, its `otpauth://` address, Supabase's QR picture. */
export interface Enrolment {
  factorId: string;
  secret: string;
  uri: string;
  /** Supabase's SVG of the QR code, when it sent one of a sane size. */
  qr: string | undefined;
}

/** Supabase's picture is ~280 kB of one `<rect>` per square; anything far past that is not one. */
const MAX_QR_CHARS = 2_000_000;
const MAX_QR_SQUARES = 40_000;
const MAX_QR_SIDE = 2_000;

/**
 * Supabase Auth's QR picture redrawn as our own small SVG (D-203): only the black squares'
 * whole-number positions are read from its answer and drawn as one path (a row's neighbours joined), about a
 * tenth of the size for a phone on 4G, and nothing else of its markup reaches the page.
 * Undefined for anything that is not such a picture (the page then shows the key alone).
 */
export function qrPicture(svg: string): string | undefined {
  if (svg.length > MAX_QR_CHARS) return undefined;
  const size = /<svg\s+width="(\d{1,4})"\s+height="(\d{1,4})"/.exec(svg);
  const width = Number(size?.[1] ?? 0);
  const height = Number(size?.[2] ?? 0);
  if (width < 1 || height < 1 || width > MAX_QR_SIDE || height > MAX_QR_SIDE) return undefined;
  let d = "";
  let count = 0;
  let run: { x: number; y: number; w: number; h: number } | undefined;
  const flush = (): void => {
    if (run === undefined) return;
    const { x, y, w, h } = run;
    d += `M${String(x)} ${String(y)}h${String(w)}v${String(h)}h-${String(w)}z`;
  };
  // Supabase draws every square of the code, the light ones in white: only the black are ink.
  const rects =
    /<rect x="(\d{1,4})" y="(\d{1,4})" width="(\d{1,4})" height="(\d{1,4})" style="fill:(black|white)[;"]/g;
  for (const m of svg.matchAll(rects)) {
    const [x, y, w, h] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (w < 1 || h < 1 || x + w > width || y + h > height) return undefined;
    if (++count > MAX_QR_SQUARES) return undefined;
    if (m[5] !== "black") continue;
    if (run?.y === y && run.h === h && run.x + run.w === x) run.w += w;
    else {
      flush();
      run = { x, y, w, h };
    }
  }
  flush();
  if (count === 0) return undefined;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${String(width)} ${String(height)}" ` +
    `shape-rendering="crispEdges"><path d="${d}"/></svg>`
  );
}

export function enrolmentOf(body: unknown): Enrolment | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { id, totp } = body as Record<string, unknown>;
  if (typeof id !== "string" || typeof totp !== "object" || totp === null) return undefined;
  const { secret, uri, qr_code: qr } = totp as Record<string, unknown>;
  if (typeof secret !== "string" || typeof uri !== "string") return undefined;
  if (!/^[A-Z2-7]{16,128}$/.test(secret) || !uri.startsWith("otpauth://totp/")) return undefined;
  return {
    factorId: id,
    secret,
    uri,
    qr: typeof qr === "string" ? qrPicture(qr) : undefined,
  };
}

function tokensOf(body: unknown): Tokens | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { access_token: a, refresh_token: r } = body as Record<string, unknown>;
  return typeof a === "string" && typeof r === "string" && a !== "" && r !== ""
    ? { accessToken: a, refreshToken: r }
    : undefined;
}

export interface AuthOptions {
  /** The project's origin (SUPABASE_URL); the API is at `/auth/v1`. */
  url: string;
  publishableKey: string;
  fetch?: typeof fetch;
}

export interface SupabaseAuth {
  password(email: string, password: string, captchaToken: string): Promise<Result<Tokens>>;
  /**
   * Starts an account; Supabase emails the 6-digit code ("Confirm email" on). The same answer
   * whether or not the address already has an account (D-203): Supabase sends nothing then.
   */
  signUp(email: string, captchaToken: string): Promise<Result<{ unsent?: string }>>;
  /** Another code for a sign-up still waiting on one; the same answer for any address. */
  resend(email: string, captchaToken: string): Promise<Result<{ unsent?: string }>>;
  /** The emailed code: a right one confirms the address and starts an AAL1 session. */
  confirmEmail(email: string, code: string): Promise<Result<Tokens>>;
  /** Sets the signed-in person's password ("the same one" counts as set). */
  setPassword(accessToken: string, password: string): Promise<Result<object>>;
  factorId(accessToken: string): Promise<Result<{ factorId: string | undefined }>>;
  /** The verified authenticator, and those started and never finished. */
  factors(
    accessToken: string,
  ): Promise<Result<{ factorId: string | undefined; unverified: string[] }>>;
  /** A new authenticator factor, unverified until its first code. */
  enrol(accessToken: string): Promise<Result<Enrolment>>;
  /** Removes an unverified factor; false when Supabase did not. */
  unenrol(accessToken: string, factorId: string): Promise<boolean>;
  verifyCode(accessToken: string, factorId: string, code: string): Promise<CodeResult>;
  refresh(refreshToken: string): Promise<Result<Tokens>>;
  /** True when Supabase ended the session (or it had already ended); false when unreachable. */
  logout(accessToken: string): Promise<boolean>;
}

export function createAuth({
  url,
  publishableKey,
  fetch: doFetch = fetch,
}: AuthOptions): SupabaseAuth {
  const base = `${url.replace(/\/+$/, "")}/auth/v1`;

  async function call(
    path: string,
    init: { method: "GET" | "POST" | "PUT" | "DELETE"; token?: string; body?: unknown },
  ): Promise<{ status: number; body: unknown } | undefined> {
    const headers: Record<string, string> = { apikey: publishableKey, accept: "application/json" };
    if (init.token !== undefined) headers["authorization"] = `Bearer ${init.token}`;
    if (init.body !== undefined) headers["content-type"] = "application/json";
    try {
      const res = await doFetch(`${base}${path}`, {
        method: init.method,
        headers,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const text = await res.text();
      let body: unknown = null;
      try {
        body = text === "" ? null : JSON.parse(text);
      } catch {
        body = null;
      }
      return { status: res.status, body };
    } catch {
      return undefined;
    }
  }

  const failed = (
    r: { status: number; body: unknown } | undefined,
  ): { ok: false; code: AuthCode } => ({
    ok: false,
    code: r === undefined ? "UNAVAILABLE" : authCode(r.status, r.body),
  });

  /**
   * The answer to "send the code" (sign-up, resend). Only a refusal that does not depend on the
   * address is passed on: Turnstile, the address's shape, a per-IP rate limit, sign-ups switched
   * off. Any other refusal (the mailer down, Supabase's one-a-minute or project-wide send limit,
   * an address its built-in mailer will not write to) can only happen to an address WITHOUT an
   * account, so it is answered as sent and named in `unsent` for the log (no enumeration, D-203).
   */
  const sendAnswer = (
    r: { status: number; body: unknown } | undefined,
  ): Result<{ unsent?: string }> => {
    if (r === undefined) return failed(r);
    if (r.status === 200) return { ok: true };
    const named = errorCode(r.body);
    // Supabase's own code word, or the status: never free text into a log.
    const reason = /^[a-z0-9_]{1,64}$/.test(named) ? named : `status_${String(r.status)}`;
    if (sentAlready(r.body)) return { ok: true, unsent: reason };
    if (SEND_SETUP_FAULTS.has(reason)) return { ok: false, code: "UNAVAILABLE" };
    const code = authCode(r.status, r.body);
    return SEND_REFUSALS.has(code) ? { ok: false, code } : { ok: true, unsent: reason };
  };

  const tokens = (r: { status: number; body: unknown } | undefined): Result<Tokens> => {
    if (r?.status !== 200) return failed(r);
    const t = tokensOf(r.body);
    return t === undefined ? { ok: false, code: "UNAVAILABLE" } : { ok: true, ...t };
  };

  const logout = async (accessToken: string): Promise<boolean> => {
    // This session only; "sign out of all devices" is the Security page's (later slice).
    const r = await call("/logout?scope=local", { method: "POST", token: accessToken });
    if (r === undefined) return false;
    // 204 ended; 401/403/404 means there was no session left to end.
    return r.status < 300 || authCode(r.status, r.body) === "SESSION_INVALID" || r.status === 404;
  };

  const factors = async (
    accessToken: string,
  ): Promise<Result<{ factorId: string | undefined; unverified: string[] }>> => {
    const r = await call("/user", { method: "GET", token: accessToken });
    if (r?.status !== 200) return failed(r);
    return { ok: true, factorId: verifiedTotp(r.body), unverified: unverifiedTotp(r.body) };
  };

  return {
    async signUp(email, captchaToken) {
      const r = await call("/signup", {
        method: "POST",
        // Supabase keeps the FIRST password given for an address until it is confirmed. It is
        // therefore never a person's: a new random one each time, known to nobody, replaced by
        // the typed one only after the emailed code (`setPassword`, D-203).
        body: {
          email,
          password: throwawayPassword(),
          gotrue_meta_security: { captcha_token: captchaToken },
        },
      });
      if (r === undefined) return failed(r);
      const session = tokensOf(r.body);
      if (session !== undefined) {
        // "Confirm email" is off at Supabase: an unproven address just got a session. It ends
        // here and nothing goes on (the code step is not optional, D-023).
        await logout(session.accessToken);
        return { ok: false, code: "UNAVAILABLE" };
      }
      return sendAnswer(r);
    },

    async resend(email, captchaToken) {
      const r = await call("/resend", {
        method: "POST",
        body: { type: "signup", email, gotrue_meta_security: { captcha_token: captchaToken } },
      });
      return sendAnswer(r);
    },

    async confirmEmail(email, code) {
      return tokens(
        await call("/verify", { method: "POST", body: { type: "signup", email, token: code } }),
      );
    },

    async setPassword(accessToken, password) {
      const r = await call("/user", { method: "PUT", token: accessToken, body: { password } });
      return r?.status === 200 || errorCode(r?.body) === "same_password" ? { ok: true } : failed(r);
    },

    factors,

    async enrol(accessToken) {
      const r = await call("/factors", {
        method: "POST",
        token: accessToken,
        // The name the authenticator app shows beside the code.
        body: { factor_type: "totp", issuer: "Hey Dovo" },
      });
      if (r?.status !== 200) return failed(r);
      const made = enrolmentOf(r.body);
      return made === undefined ? { ok: false, code: "UNAVAILABLE" } : { ok: true, ...made };
    },

    async unenrol(accessToken, factorId) {
      const r = await call(`/factors/${encodeURIComponent(factorId)}`, {
        method: "DELETE",
        token: accessToken,
      });
      return r?.status === 200;
    },

    async password(email, password, captchaToken) {
      return tokens(
        await call("/token?grant_type=password", {
          method: "POST",
          body: { email, password, gotrue_meta_security: { captcha_token: captchaToken } },
        }),
      );
    },

    async factorId(accessToken) {
      const r = await factors(accessToken);
      return r.ok ? { ok: true, factorId: r.factorId } : r;
    },

    async verifyCode(accessToken, factorId, code) {
      const id = encodeURIComponent(factorId);
      const challenge = await call(`/factors/${id}/challenge`, {
        method: "POST",
        token: accessToken,
        body: {},
      });
      if (challenge?.status !== 200) return { ...failed(challenge), neverSent: true };
      const challengeId = (challenge.body as { id?: unknown } | null)?.id;
      if (typeof challengeId !== "string")
        return { ok: false, code: "UNAVAILABLE", neverSent: true };
      return tokens(
        await call(`/factors/${id}/verify`, {
          method: "POST",
          token: accessToken,
          body: { challenge_id: challengeId, code },
        }),
      );
    },

    async refresh(refreshToken) {
      return tokens(
        await call("/token?grant_type=refresh_token", {
          method: "POST",
          body: { refresh_token: refreshToken },
        }),
      );
    },

    logout,
  };
}
