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
  | "RATE_LIMITED"
  | "SESSION_INVALID"
  | "UNAVAILABLE";

export interface Tokens {
  accessToken: string;
  refreshToken: string;
}

export type Result<T> = ({ ok: true } & T) | { ok: false; code: AuthCode };

const FETCH_TIMEOUT_MS = 8_000;

const CREDENTIALS = new Set(["invalid_credentials", "invalid_grant", "email_not_confirmed"]);
const CODE = new Set([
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
export function authCode(status: number, body: unknown): AuthCode {
  const b = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const code =
    typeof b["error_code"] === "string"
      ? b["error_code"]
      : typeof b["error"] === "string"
        ? b["error"]
        : "";
  if (status === 429) return "RATE_LIMITED";
  if (code === "captcha_failed") return "CAPTCHA_FAILED";
  if (CODE.has(code)) return "CODE_INVALID";
  if (CREDENTIALS.has(code)) return "INVALID_CREDENTIALS";
  if (SESSION.has(code) || status === 401) return "SESSION_INVALID";
  return "UNAVAILABLE";
}

/** The id of the person's verified authenticator (TOTP) factor, from `GET /user`. */
export function verifiedTotp(user: unknown): string | undefined {
  if (typeof user !== "object" || user === null) return undefined;
  const factors = (user as { factors?: unknown }).factors;
  if (!Array.isArray(factors)) return undefined;
  for (const f of factors as unknown[]) {
    if (typeof f !== "object" || f === null) continue;
    const { id, factor_type: type, status } = f as Record<string, unknown>;
    if (typeof id === "string" && type === "totp" && status === "verified") return id;
  }
  return undefined;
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
  factorId(accessToken: string): Promise<Result<{ factorId: string | undefined }>>;
  verifyCode(accessToken: string, factorId: string, code: string): Promise<Result<Tokens>>;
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
    init: { method: "GET" | "POST"; token?: string; body?: unknown },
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

  const tokens = (r: { status: number; body: unknown } | undefined): Result<Tokens> => {
    if (r?.status !== 200) return failed(r);
    const t = tokensOf(r.body);
    return t === undefined ? { ok: false, code: "UNAVAILABLE" } : { ok: true, ...t };
  };

  return {
    async password(email, password, captchaToken) {
      return tokens(
        await call("/token?grant_type=password", {
          method: "POST",
          body: { email, password, gotrue_meta_security: { captcha_token: captchaToken } },
        }),
      );
    },

    async factorId(accessToken) {
      const r = await call("/user", { method: "GET", token: accessToken });
      if (r?.status !== 200) return failed(r);
      return { ok: true, factorId: verifiedTotp(r.body) };
    },

    async verifyCode(accessToken, factorId, code) {
      const id = encodeURIComponent(factorId);
      const challenge = await call(`/factors/${id}/challenge`, {
        method: "POST",
        token: accessToken,
        body: {},
      });
      if (challenge?.status !== 200) return failed(challenge);
      const challengeId = (challenge.body as { id?: unknown } | null)?.id;
      if (typeof challengeId !== "string") return { ok: false, code: "UNAVAILABLE" };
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

    async logout(accessToken) {
      // This session only; "sign out of all devices" is the Security page's (later slice).
      const r = await call("/logout?scope=local", { method: "POST", token: accessToken });
      if (r === undefined) return false;
      // 204 ended; 401/403/404 means there was no session left to end.
      return r.status < 300 || authCode(r.status, r.body) === "SESSION_INVALID" || r.status === 404;
    },
  };
}
