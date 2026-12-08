import { describe, expect, it } from "vitest";

import { authCode, verifiedTotp } from "../src/worker/supabase-auth";

/** Supabase Auth's error bodies (GoTrue v2: `error_code`, `msg`). */
const body = (error_code: string) => ({ code: 400, error_code, msg: "…" });

describe("Supabase Auth answers, mapped to what the page may say", () => {
  it("says the same for a wrong password and an unknown email (AUTH.md §3)", () => {
    expect(authCode(400, body("invalid_credentials"))).toBe("INVALID_CREDENTIALS");
    expect(authCode(400, { error: "invalid_grant" })).toBe("INVALID_CREDENTIALS");
    // An unconfirmed email is not told apart either: it would say the account exists.
    expect(authCode(400, body("email_not_confirmed"))).toBe("INVALID_CREDENTIALS");
  });

  it("tells a wrong or stale code from the rest", () => {
    expect(authCode(422, body("mfa_verification_failed"))).toBe("CODE_INVALID");
    expect(authCode(400, body("mfa_challenge_expired"))).toBe("CODE_INVALID");
  });

  it("names a refused Turnstile check and a rate limit", () => {
    expect(authCode(400, body("captcha_failed"))).toBe("CAPTCHA_FAILED");
    expect(authCode(429, body("over_request_rate_limit"))).toBe("RATE_LIMITED");
  });

  it("ends the session when the refresh token or session is gone", () => {
    expect(authCode(400, body("refresh_token_not_found"))).toBe("SESSION_INVALID");
    expect(authCode(400, body("refresh_token_already_used"))).toBe("SESSION_INVALID");
    expect(authCode(403, body("session_not_found"))).toBe("SESSION_INVALID");
    expect(authCode(401, {})).toBe("SESSION_INVALID");
  });

  it("treats Supabase down, or an answer it cannot read, as unavailable (retry, never sign out)", () => {
    expect(authCode(500, {})).toBe("UNAVAILABLE");
    expect(authCode(503, "not json")).toBe("UNAVAILABLE");
    expect(authCode(418, null)).toBe("UNAVAILABLE");
  });
});

describe("the factor the code is checked against", () => {
  it("is the first verified TOTP factor", () => {
    expect(
      verifiedTotp({
        factors: [
          { id: "a", factor_type: "totp", status: "unverified" },
          { id: "b", factor_type: "phone", status: "verified" },
          { id: "c", factor_type: "totp", status: "verified" },
        ],
      }),
    ).toBe("c");
  });

  it("is none when the person never finished setting up an authenticator", () => {
    expect(verifiedTotp({ factors: [] })).toBeUndefined();
    expect(verifiedTotp({})).toBeUndefined();
    expect(verifiedTotp(null)).toBeUndefined();
  });
});
