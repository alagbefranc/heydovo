/**
 * Supabase Auth by plain fetch to `<SUPABASE_URL>/auth/v1` (as the vendor portal, D-167: no
 * @supabase package). Called only by this portal's Worker, never by the page. Every request carries
 * the project's publishable key as `apikey` (a public value, docs/ENV.md) and, where it acts for the
 * person, their own token.
 *
 * Turnstile on sign-in is checked by Supabase Auth itself (its captcha setting, provider Turnstile):
 * the token travels as `gotrue_meta_security.captcha_token`. A check in this Worker could be
 * skipped by calling `/auth/v1` directly with the public key; Supabase's cannot.
 *
 * Errors become an `AuthCode`; Supabase's own wording never reaches the page. No sign-up and no
 * password reset (D-247): neither is here to be called.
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

/** `isOver`: Supabase said that the session itself is gone, not only that this did not work. */
export type Result<T> = ({ ok: true } & T) | { ok: false; code: AuthCode; isOver?: boolean };

const FETCH_TIMEOUT_MS = 8_000;

/** A banned account is told as wrong details: Supabase says it whatever the password was. */
const CREDENTIALS = new Set([
  "invalid_credentials",
  "invalid_grant",
  "email_not_confirmed",
  "user_banned",
]);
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
/**
 * The few answers that mean there is no session left (e2e-real/supabase-answers.spec.ts). Not
 * `bad_jwt` (a token that ran out, of a session that may live on), and not
 * `refresh_token_already_used`: whoever used it holds a good token of that session.
 */
const OVER = new Set(["session_not_found", "refresh_token_not_found", "user_not_found"]);

/** What a refusal from Supabase Auth means for the page. */
export function authCode(status: number, body: unknown): AuthCode {
  const code = errorCode(body);
  if (status === 429) return "RATE_LIMITED";
  if (code === "captcha_failed") return "CAPTCHA_FAILED";
  if (CODE.has(code)) return "CODE_INVALID";
  if (CREDENTIALS.has(code)) return "INVALID_CREDENTIALS";
  // A bare 401 is no word on the session: Supabase did not take our own key, or got no token.
  if (SESSION.has(code)) return "SESSION_INVALID";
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
 * whole-number positions are read from its answer and drawn as one path (a row's neighbours
 * joined), and nothing else of its markup reaches the page.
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
  factorId(accessToken: string): Promise<Result<{ factorId: string | undefined }>>;
  /** The verified authenticator, and those started and never finished. */
  factors(
    accessToken: string,
  ): Promise<Result<{ factorId: string | undefined; unverified: string[] }>>;
  /** A new authenticator factor, unverified until its first code. */
  enrol(accessToken: string): Promise<Result<Enrolment>>;
  /** Removes an unverified factor; false when Supabase did not. */
  unenrol(accessToken: string, factorId: string): Promise<boolean>;
  verifyCode(accessToken: string, factorId: string, code: string): Promise<Result<Tokens>>;
  refresh(refreshToken: string): Promise<Result<Tokens>>;
  /** True only when Supabase ended the session now, or said that there is none. */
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
    init: { method: "GET" | "POST" | "DELETE"; token?: string; body?: unknown },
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
  ): { ok: false; code: AuthCode; isOver: boolean } => ({
    ok: false,
    code: r === undefined ? "UNAVAILABLE" : authCode(r.status, r.body),
    isOver: r !== undefined && OVER.has(errorCode(r.body)),
  });

  const tokens = (r: { status: number; body: unknown } | undefined): Result<Tokens> => {
    if (r?.status !== 200) return failed(r);
    const t = tokensOf(r.body);
    return t === undefined ? { ok: false, code: "UNAVAILABLE" } : { ok: true, ...t };
  };

  const logout = async (accessToken: string): Promise<boolean> => {
    // This session only, not the person's other devices.
    const r = await call("/logout?scope=local", { method: "POST", token: accessToken });
    return r?.status === 204 || failed(r).isOver;
  };

  const factors = async (
    accessToken: string,
  ): Promise<Result<{ factorId: string | undefined; unverified: string[] }>> => {
    const r = await call("/user", { method: "GET", token: accessToken });
    if (r?.status !== 200) return failed(r);
    return { ok: true, factorId: verifiedTotp(r.body), unverified: unverifiedTotp(r.body) };
  };

  return {
    factors,

    async enrol(accessToken) {
      const r = await call("/factors", {
        method: "POST",
        token: accessToken,
        // The name the authenticator app shows beside the code, apart from a store's "Hey Dovo".
        body: { factor_type: "totp", issuer: "Hey Dovo staff" },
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

    logout,
  };
}
