import { describe, expect, it } from "vitest";

import { authCode, createAuth, qrPicture, verifiedTotp } from "../src/worker/supabase-auth";

/** Supabase Auth's error bodies (GoTrue v2: `error_code`, `msg`). */
const body = (error_code: string) => ({ code: 400, error_code, msg: "…" });

describe("Supabase Auth answers, mapped to what the page may say", () => {
  it("says the same for a wrong password and an unknown email (AUTH.md §3)", () => {
    expect(authCode(400, body("invalid_credentials"))).toBe("INVALID_CREDENTIALS");
    expect(authCode(400, { error: "invalid_grant" })).toBe("INVALID_CREDENTIALS");
    // An unconfirmed email is not told apart either: it would say the account exists.
    expect(authCode(400, body("email_not_confirmed"))).toBe("INVALID_CREDENTIALS");
    // Nor is a banned one: Supabase says so before it looks at the password.
    expect(authCode(400, body("user_banned"))).toBe("INVALID_CREDENTIALS");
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
    expect(authCode(403, body("bad_jwt"))).toBe("SESSION_INVALID");
  });

  it("does not take a 401 for a session that is over: our own key was refused, or none was sent", () => {
    expect(authCode(401, { message: "Invalid API key" })).toBe("UNAVAILABLE");
    expect(authCode(401, body("no_authorization"))).toBe("UNAVAILABLE");
  });

  it("treats Supabase down, or an answer it cannot read, as unavailable (retry, never sign out)", () => {
    expect(authCode(500, {})).toBe("UNAVAILABLE");
    expect(authCode(503, "not json")).toBe("UNAVAILABLE");
    expect(authCode(418, null)).toBe("UNAVAILABLE");
  });
});

describe("whether a session is over at Supabase", () => {
  /** Supabase Auth's own answers, as e2e-real/supabase-answers.spec.ts gets them. */
  const answering = (status: number, answer: unknown) =>
    createAuth({
      url: "https://project.supabase.test",
      publishableKey: "sb_publishable_test-made-up-key",
      fetch: () =>
        Promise.resolve(
          status === 204 ? new Response(null, { status }) : Response.json(answer, { status }),
        ),
    });

  it("is yes only when it was ended now, or Supabase says that it or its account is gone", async () => {
    const said: [number, unknown, boolean][] = [
      [204, null, true],
      [403, body("session_not_found"), true],
      [403, body("user_not_found"), true],
      // A token that ran out or cannot be read: its session may well live on.
      [403, body("bad_jwt"), false],
      [403, body("user_banned"), false],
      [401, { message: "Invalid API key" }, false],
      [401, body("no_authorization"), false],
      [404, null, false],
      [429, body("over_request_rate_limit"), false],
      [500, body("unexpected_failure"), false],
      [302, null, false],
    ];
    for (const [status, answer, isOver] of said)
      expect(
        await answering(status, answer).logout("a-token"),
        `${String(status)} ${JSON.stringify(answer)}`,
      ).toBe(isOver);
  });

  it("is no when Supabase cannot be reached", async () => {
    const auth = createAuth({
      url: "https://project.supabase.test",
      publishableKey: "sb_publishable_test-made-up-key",
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    expect(await auth.logout("a-token")).toBe(false);
  });

  it("is told by a refused renewal too, and not by a refresh token that was used before", async () => {
    const said: [number, unknown, boolean][] = [
      [400, body("refresh_token_not_found"), true],
      [403, body("session_not_found"), true],
      // Used by someone else: that session, and the token they got, are still good.
      [400, body("refresh_token_already_used"), false],
      [400, body("user_banned"), false],
      [401, { message: "Invalid API key" }, false],
      [500, null, false],
    ];
    for (const [status, answer, isOver] of said) {
      const renewal = await answering(status, answer).refresh("rt-1");
      expect(renewal.ok).toBe(false);
      expect(!renewal.ok && renewal.isOver, JSON.stringify(answer)).toBe(isOver);
    }
  });

  it("follows no redirect with the person's token, on any call", async () => {
    const asked: (RequestInit | undefined)[] = [];
    const auth = createAuth({
      url: "https://project.supabase.test",
      publishableKey: "sb_publishable_test-made-up-key",
      fetch: (_input, init) => {
        asked.push(init);
        return Promise.resolve(new Response(null, { status: 302 }));
      },
    });
    await auth.logout("a-token");
    await auth.refresh("rt-1");
    await auth.factors("a-token");
    expect(asked.map((init) => init?.redirect)).toEqual(["manual", "manual", "manual"]);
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

describe("the authenticator QR code, redrawn (D-203)", () => {
  const rect = (x: number, y: number, w = 3, h = 3) =>
    `<rect x="${String(x)}" y="${String(y)}" width="${String(w)}" height="${String(h)}" style="fill:black;stroke:none" />`;
  const svg = (inner: string) =>
    `<?xml version="1.0"?>\n<svg width="207" height="207"\n xmlns="http://www.w3.org/2000/svg">\n${inner}\n</svg>`;

  it("is our own one-path SVG: the squares only, a row's neighbours joined, no style attribute", () => {
    // Supabase draws every square, the light ones in white: only the black ones are ink.
    const white = rect(18, 12).replace("fill:black", "fill:white");
    const out = qrPicture(
      svg([rect(12, 12), rect(15, 12), white, rect(21, 12), rect(12, 15)].join("\n")),
    );
    expect(out).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 207 207" shape-rendering="crispEdges">' +
        '<path d="M12 12h6v3h-6zM21 12h3v3h-3zM12 15h3v3h-3z"/></svg>',
    );
  });

  it("carries nothing else from the answer (a script, a link, an odd attribute)", () => {
    const out = qrPicture(
      svg(
        `<script>alert(1)</script><a href="https://evil.example">${rect(12, 12)}</a><rect x="1" y="1" width="3" height="3" onload="x()" />`,
      ),
    );
    expect(out).not.toMatch(/script|href|onload|evil/);
    expect(out).toContain("M12 12h3v3h-3z");
  });

  it("is nothing for an answer that is no QR code: no size, no squares, too many, out of bounds", () => {
    expect(qrPicture("<svg></svg>")).toBeUndefined();
    expect(qrPicture(svg(""))).toBeUndefined();
    expect(qrPicture(svg(rect(300, 12)))).toBeUndefined();
    expect(qrPicture(svg(rect(12, 12).repeat(40_001)))).toBeUndefined();
    expect(qrPicture("x".repeat(2_000_001))).toBeUndefined();
  });

  it("keeps a real code small: 2,800 squares come out under 40 kB", () => {
    const rects: string[] = [];
    for (let y = 0; y < 61; y++)
      for (let x = 0; x < 61; x++)
        if ((x * 7 + y * 3) % 4 !== 0) rects.push(rect(12 + x * 3, 12 + y * 3));
    const out = qrPicture(svg(rects.join("\n"))) ?? "";
    expect(rects.length).toBeGreaterThan(2_700);
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThan(40_000);
  });
});
