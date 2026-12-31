import { describe, expect, it, vi } from "vitest";

import { COOKIES } from "../src/worker/session";
import {
  Limiter,
  after,
  asked,
  cleared,
  codeOf,
  enrolCookie,
  get,
  kit,
  maxAgeOf,
  now,
  pendingCookie,
  post,
  sessionCookie,
  setTo,
  settled,
  token,
  tokensAnswer,
  useKit,
} from "./worker-kit";

/** The password step, the code step and setting up the first authenticator. */

useKit();

const GIVEN = {
  email: "Ada@HeyDovo.example ",
  password: "a made-up password",
  turnstileToken: "tt",
};
const verified = { factors: [{ id: "factor-1", factor_type: "totp", status: "verified" }] };
const wrongCode = () => Response.json({ error_code: "mfa_verification_failed" }, { status: 422 });
const challenge = () => Response.json({ id: "challenge-1" });
/** Supabase answers codes: the challenge, then this. */
const codesAnswer = (verify: () => Response) => {
  kit.answers["/factors/factor-1/challenge"] = challenge;
  kit.answers["/factors/factor-1/verify"] = verify;
};
const noSession = (res: Response) => {
  expect(setTo(res, COOKIES.access)).toBeUndefined();
  expect(setTo(res, COOKIES.refresh)).toBeUndefined();
};

describe("the password step", () => {
  it("goes on to the code, with the person's tokens in a 5-minute cookie that is no session", async () => {
    kit.answers["/token?grant_type=password"] = tokensAnswer(token("aal1", "s-1"), "rt-1");
    kit.answers["/user"] = () => Response.json(verified);
    const res = await post("/auth/sign-in", GIVEN);
    expect(await res.json()).toEqual({ next: "code" });
    expect(maxAgeOf(res, COOKIES.pending)).toBe(300);
    noSession(res);
    // The human check is Supabase's to judge, on the same call as the password.
    expect(JSON.parse(kit.calls[0]?.body ?? "")).toEqual({
      email: GIVEN.email,
      password: GIVEN.password,
      gotrue_meta_security: { captcha_token: "tt" },
    });
    // That cookie opens no page but the code step.
    expect((await get("/", after("", res))).headers.get("location")).toBe("/sign-in");
  });

  it("asks for all three, and never sends a password without the human check", async () => {
    for (const missing of ["email", "password", "turnstileToken"]) {
      const res = await post("/auth/sign-in", { ...GIVEN, [missing]: "" });
      expect(await codeOf(res), missing).toBe("VALIDATION_FAILED");
    }
    expect((await post("/auth/sign-in", "not json")).status).toBe(400);
    expect((await post("/auth/sign-in", "x".repeat(17 * 1024))).status).toBe(400);
    expect(kit.calls).toEqual([]);
  });

  it("passes on what Supabase said in its own few codes", async () => {
    const said: [number, string, string][] = [
      [400, "invalid_credentials", "INVALID_CREDENTIALS"],
      [400, "email_not_confirmed", "INVALID_CREDENTIALS"],
      [400, "user_banned", "INVALID_CREDENTIALS"],
      [400, "captcha_failed", "CAPTCHA_FAILED"],
      [429, "over_request_rate_limit", "RATE_LIMITED"],
      [500, "unexpected_failure", "UNAVAILABLE"],
    ];
    for (const [status, error_code, code] of said) {
      kit.answers["/token"] = () => Response.json({ error_code }, { status });
      const res = await post("/auth/sign-in", GIVEN);
      expect(await codeOf(res)).toBe(code);
      expect(res.headers.getSetCookie()).toEqual([]);
    }
  });

  it("counts tries per account under a hash, never the address, and refuses past the limit", async () => {
    kit.env.AP_AUTH_ACCOUNT_LIMIT = new Limiter(1);
    kit.answers["/token"] = () =>
      Response.json({ error_code: "invalid_credentials" }, { status: 400 });
    await post("/auth/sign-in", GIVEN);
    const res = await post("/auth/sign-in", { ...GIVEN, email: "ada@heydovo.example" });
    expect(await codeOf(res)).toBe("RATE_LIMITED");
    const [first, second] = kit.env.AP_AUTH_ACCOUNT_LIMIT.keys;
    expect(first).toMatch(/^account\|[0-9a-f]{64}$/);
    expect(second).toBe(first);
    expect(kit.calls).toHaveLength(1);
  });

  it("logs a refusal by its code and the id the page shows, with nothing personal", async () => {
    kit.answers["/token"] = () =>
      Response.json({ error_code: "invalid_credentials" }, { status: 400 });
    const res = await post("/auth/sign-in", GIVEN);
    const { error } = (await res.json()) as { error: { requestId: string } };
    expect(kit.logged).toHaveLength(1);
    expect(JSON.parse(kit.logged[0] ?? "")).toEqual({
      event: "auth_refused",
      route: "/auth/sign-in",
      status: "401",
      code: "INVALID_CREDENTIALS",
      requestId: error.requestId,
    });
  });

  it("goes on to set up an authenticator when the account has none, still with no session", async () => {
    kit.answers["/token"] = tokensAnswer(token("aal1", "s-1"), "rt-1");
    kit.answers["/user"] = () => Response.json({ factors: [] });
    const res = await post("/auth/sign-in", GIVEN);
    expect(await res.json()).toEqual({ next: "enrol" });
    expect(maxAgeOf(res, COOKIES.enrol)).toBe(900);
    noSession(res);
  });

  it("never sets one up for a store's account: that is support's to reset (D-203)", async () => {
    const store = token("aal1", "s-1", {
      app_metadata: { vendor_ids: ["v"], vendor_role: "owner" },
    });
    kit.answers["/token"] = tokensAnswer(store);
    kit.answers["/user"] = () => Response.json({ factors: [] });
    const res = await post("/auth/sign-in", GIVEN);
    expect(await codeOf(res)).toBe("TWO_FACTOR_REQUIRED");
    expect(setTo(res, COOKIES.enrol)).toBeUndefined();
    expect(kit.calls.at(-1)).toMatchObject({
      path: "/logout?scope=local",
      auth: `Bearer ${store}`,
    });
  });

  it("ends the session the password made when nothing can use it", async () => {
    const made = token("aal1", "s-1");
    kit.answers["/token"] = tokensAnswer(made);
    kit.answers["/user"] = () => new Response("down", { status: 500 });
    expect(await codeOf(await post("/auth/sign-in", GIVEN))).toBe("UNAVAILABLE");
    expect(kit.calls.at(-1)).toMatchObject({ path: "/logout?scope=local", auth: `Bearer ${made}` });
  });
});

describe("a sign-in over what this browser still had", () => {
  const halves = [token("aal1", "half-1"), token("aal1", "half-2")] as const;
  const cookies = `${pendingCookie(halves[0])}; ${enrolCookie(halves[1])}`;
  const old = token("aal2", "old");
  const signInAgain = () => {
    kit.answers["/token?grant_type=password"] = tokensAnswer(token("aal1", "s-1"), "rt-1");
    kit.answers["/user"] = () => Response.json(verified);
    return post("/auth/sign-in", GIVEN, cookies);
  };
  const codeOver = (cookie: string) => {
    codesAnswer(tokensAnswer(token("aal2", "s-1"), "rt-2"));
    const pending = pendingCookie(token("aal1", "s-1"));
    return post("/auth/verify", { code: "123456" }, `${pending}; ${cookie}`);
  };
  const logouts = () => asked().filter((line) => line.startsWith("/logout"));

  it("ends the half-done sign-ins that the new one takes the place of", async () => {
    expect(await (await signInAgain()).json()).toEqual({ next: "code" });
    await settled();
    expect(logouts()).toEqual(halves.map((half) => `/logout?scope=local Bearer ${half}`));
  });

  it("ends the old session once the new one is made", async () => {
    const res = await codeOver(sessionCookie(old));
    expect(res.status).toBe(200);
    expect(setTo(res, COOKIES.refresh)).toMatch(/\.rt-2$/);
    await settled();
    expect(logouts()).toEqual([`/logout?scope=local Bearer ${old}`]);
  });

  it("renews the old one's token first when it is running out", async () => {
    const fresh = token("aal2", "old");
    kit.answers["/token?grant_type=refresh_token"] = tokensAnswer(fresh, "rt-9");
    await codeOver(sessionCookie(token("aal2", "old", { expIn: 30 }), "rt-old"));
    await settled();
    expect(kit.calls.find((c) => c.path.startsWith("/token"))?.body).toContain("rt-old");
    expect(logouts()).toEqual([`/logout?scope=local Bearer ${fresh}`]);
  });

  it("never ends the session it has just made (the same code step sent twice)", async () => {
    await codeOver(sessionCookie(token("aal2", "s-1")));
    await settled();
    expect(logouts()).toEqual([]);
  });

  it("neither waits for that nor fails with it", async () => {
    for (const answer of [
      () => new Promise<Response>(() => undefined),
      () => Promise.reject(new TypeError("fetch failed")),
    ]) {
      kit.answers["/logout"] = answer;
      expect((await signInAgain()).status).toBe(200);
      expect((await codeOver(sessionCookie(old))).status).toBe(200);
    }
  });
});

describe("the code step", () => {
  it("makes the session of a right code: 30 minutes, and the step's own cookie gone", async () => {
    const access = token("aal2", "s-1");
    codesAnswer(tokensAnswer(access, "rt-2"));
    const res = await post(
      "/auth/verify",
      { code: "123456" },
      `${pendingCookie(token("aal1", "s-1"))}; ${COOKIES.said}=idle`,
    );
    expect(await res.json()).toEqual({ ok: true });
    expect(setTo(res, COOKIES.access)).toBe(access);
    expect(setTo(res, COOKIES.refresh)).toMatch(/^\d+\.rt-2$/);
    expect(maxAgeOf(res, COOKIES.refresh)).toBe(1_800);
    expect(setTo(res, COOKIES.seen)).toBe("1");
    expect(cleared(res, COOKIES.pending) && cleared(res, COOKIES.said)).toBe(true);
  });

  it("needs the password step first, and takes no two-step token in its cookie", async () => {
    for (const cookie of [
      undefined,
      `${COOKIES.pending}=odd`,
      pendingCookie(token("aal2", "s-1")),
    ]) {
      const res = await post("/auth/verify", { code: "123456" }, cookie);
      expect(res.status).toBe(401);
      expect(await codeOf(res)).toBe("SESSION_INVALID");
    }
    expect(kit.calls).toEqual([]);
  });

  it("asks Supabase nothing for what is not six digits", async () => {
    for (const code of ["12345", "1234567", "12345a", 123456, undefined]) {
      const res = await post("/auth/verify", { code }, pendingCookie(token("aal1", "s-1")));
      expect(await codeOf(res)).toBe("CODE_INVALID");
    }
    expect(kit.calls).toEqual([]);
  });

  it("never makes a session of a one-step answer (AAL1)", async () => {
    codesAnswer(tokensAnswer(token("aal1", "s-1")));
    const res = await post("/auth/verify", { code: "123456" }, pendingCookie(token("aal1", "s-1")));
    expect(await codeOf(res)).toBe("TWO_FACTOR_REQUIRED");
    noSession(res);
  });

  it("keeps the step when Supabase does not answer, and ends it when the sign-in is over", async () => {
    codesAnswer(() => new Response("down", { status: 502 }));
    const cookie = pendingCookie(token("aal1", "s-1"));
    const lost = await post("/auth/verify", { code: "123456" }, cookie);
    expect(await codeOf(lost)).toBe("UNAVAILABLE");
    expect(cleared(lost, COOKIES.pending)).toBe(false);
    codesAnswer(() => Response.json({ error_code: "session_not_found" }, { status: 403 }));
    const over = await post("/auth/verify", { code: "123456" }, cookie);
    expect(await codeOf(over)).toBe("SESSION_INVALID");
    expect(cleared(over, COOKIES.pending)).toBe(true);
    expect(setTo(over, COOKIES.said)).toBe("late");
  });

  it("ends the step of an account banned meanwhile, and does not speak of a password", async () => {
    kit.answers["/factors/factor-1/challenge"] = () =>
      Response.json({ error_code: "user_banned" }, { status: 403 });
    const pending = pendingCookie(token("aal1", "s-1"));
    const res = await post("/auth/verify", { code: "123456" }, pending);
    expect(await codeOf(res)).toBe("SESSION_INVALID");
    expect(cleared(res, COOKIES.pending)).toBe(true);
    kit.answers["/user"] = () => Response.json({ error_code: "user_banned" }, { status: 403 });
    const start = await post("/auth/enrol/start", {}, enrolCookie(token("aal1", "s-1")));
    expect(await codeOf(start)).toBe("SESSION_INVALID");
    expect(cleared(start, COOKIES.enrol)).toBe(true);
  });
});

describe("too many wrong codes (finding 2): the browser's cookie decides nothing", () => {
  const SESSION = "11111111-1111-4111-8111-111111111111";

  it("ends the sign-in at Supabase on the sixth code in a minute, when the very same cookie is sent each time", async () => {
    kit.env.AP_AUTH_CODE_LIMIT = new Limiter(5);
    codesAnswer(wrongCode);
    const pending = token("aal1", SESSION);
    // Replayed as it was at first: its own count of wrong codes is always none.
    const replayed = pendingCookie(pending);
    for (let i = 1; i <= 5; i += 1)
      expect(await codeOf(await post("/auth/verify", { code: "000000" }, replayed))).toBe(
        "CODE_INVALID",
      );
    const asked = kit.calls.filter((c) => c.path.endsWith("/verify")).length;
    const sixth = await post("/auth/verify", { code: "000000" }, replayed);
    expect(sixth.status).toBe(429);
    expect(await codeOf(sixth)).toBe("TOO_MANY_CODES");
    expect(kit.calls.filter((c) => c.path.endsWith("/verify"))).toHaveLength(asked);
    expect(kit.calls.at(-1)).toMatchObject({
      path: "/logout?scope=local",
      auth: `Bearer ${pending}`,
    });
    expect(kit.env.AP_AUTH_CODE_LIMIT.keys.every((k) => k === `code|${SESSION}`)).toBe(true);
    expect(cleared(sixth, COOKIES.pending)).toBe(true);
    expect(setTo(sixth, COOKIES.said)).toBe("codes");
  });

  it("takes no code once the password is 5 minutes old, by the time Supabase signed into the token", async () => {
    codesAnswer(tokensAnswer(token("aal2", SESSION)));
    const old = token("aal1", SESSION, { passwordAgo: 301 });
    // The cookie itself is as fresh as the browser likes: a kept one would never run out by itself.
    const res = await post("/auth/verify", { code: "123456" }, pendingCookie(old));
    expect(await codeOf(res)).toBe("SESSION_INVALID");
    expect(cleared(res, COOKIES.pending)).toBe(true);
    expect(setTo(res, COOKIES.said)).toBe("late");
    expect(kit.calls).toEqual([
      expect.objectContaining({ path: "/logout?scope=local", auth: `Bearer ${old}` }),
    ]);
    const young = token("aal1", SESSION, { passwordAgo: 295 });
    expect((await post("/auth/verify", { code: "123456" }, pendingCookie(young))).status).toBe(200);
  });

  it("takes no code from a token that does not say when the password was given, or says later", async () => {
    codesAnswer(tokensAnswer(token("aal2", SESSION)));
    for (const amr of [undefined, [], [{ method: "totp", timestamp: now() }]]) {
      const res = await post(
        "/auth/verify",
        { code: "123456" },
        pendingCookie(token("aal1", SESSION, { amr })),
      );
      expect(await codeOf(res)).toBe("SESSION_INVALID");
    }
    const ahead = token("aal1", SESSION, { passwordAgo: -600 });
    expect(await codeOf(await post("/auth/verify", { code: "123456" }, pendingCookie(ahead)))).toBe(
      "SESSION_INVALID",
    );
    expect(kit.calls.filter((c) => c.path.includes("/factors/"))).toEqual([]);
  });

  it("checks no code without its limiter, or when it fails", async () => {
    for (const limiter of [undefined, { limit: () => Promise.reject(new Error("down")) }]) {
      Object.assign(kit.env, { AP_AUTH_CODE_LIMIT: limiter });
      const res = await post(
        "/auth/verify",
        { code: "123456" },
        pendingCookie(token("aal1", SESSION)),
      );
      expect(await codeOf(res)).toBe("UNAVAILABLE");
    }
    expect(kit.calls).toEqual([]);
  });

  it("as a convenience, an honest browser's fifth wrong code ends the sign-in however slowly it came", async () => {
    codesAnswer(wrongCode);
    const pending = token("aal1", SESSION);
    let cookie = pendingCookie(pending);
    for (let i = 1; i <= 4; i += 1) {
      const res = await post("/auth/verify", { code: "000000" }, cookie);
      expect(await codeOf(res)).toBe("CODE_INVALID");
      cookie = after(cookie, res);
    }
    const fifth = await post("/auth/verify", { code: "000000" }, cookie);
    expect(await codeOf(fifth)).toBe("TOO_MANY_CODES");
    expect(kit.calls.at(-1)?.path).toBe("/logout?scope=local");
    expect(cleared(fifth, COOKIES.pending)).toBe(true);
  });
});

describe("setting up the first authenticator", () => {
  const made = {
    id: "factor-9",
    totp: {
      secret: "ABCDEFGHIJKLMNOP",
      uri: "otpauth://totp/Hey%20Dovo%20staff:ada?secret=ABCDEFGHIJKLMNOP",
      qr_code: "",
    },
  };

  it("gives the page the key once, and removes what an earlier visit left unfinished", async () => {
    kit.answers["/user"] = () =>
      Response.json({ factors: [{ id: "old", factor_type: "totp", status: "unverified" }] });
    kit.answers["/factors"] = () => Response.json(made);
    const res = await post("/auth/enrol/start", {}, enrolCookie(token("aal1", "s-1")));
    expect(await res.json()).toEqual({ secret: made.totp.secret, uri: made.totp.uri });
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(kit.calls.map((c) => c.path)).toEqual(["/user", "/factors/old", "/factors"]);
    expect(JSON.parse(kit.calls[2]?.body ?? "")).toEqual({
      factor_type: "totp",
      issuer: "Hey Dovo staff",
    });
    noSession(res);
  });

  it("makes the session of the first right code", async () => {
    kit.answers["/factors/factor-9/challenge"] = challenge;
    kit.answers["/factors/factor-9/verify"] = tokensAnswer(token("aal2", "s-1"));
    const cookie = enrolCookie(token("aal1", "s-1"), "factor-9");
    const res = await post("/auth/enrol/verify", { code: "123456" }, cookie);
    expect(res.status).toBe(200);
    expect(setTo(res, COOKIES.access)).toBeDefined();
    expect(cleared(res, COOKIES.enrol)).toBe(true);
  });

  it("is refused without the password step, for an account that has one, and for a store's", async () => {
    const start = (cookie?: string) => post("/auth/enrol/start", {}, cookie);
    expect(await codeOf(await start())).toBe("SESSION_INVALID");
    kit.answers["/user"] = () => Response.json(verified);
    const has = await start(enrolCookie(token("aal1", "s-1")));
    expect(await codeOf(has)).toBe("SESSION_INVALID");
    expect(cleared(has, COOKIES.enrol)).toBe(true);
    expect(kit.calls.at(-1)?.path).toBe("/logout?scope=local");
    const before = kit.calls.length;
    const store = token("aal1", "s-1", { app_metadata: { vendor_role: "staff" } });
    expect(await codeOf(await start(enrolCookie(store)))).toBe("SESSION_INVALID");
    expect(kit.calls).toHaveLength(before);
  });

  it("takes no code before it was started, and ends 15 minutes after the password", async () => {
    const early = await post(
      "/auth/enrol/verify",
      { code: "123456" },
      enrolCookie(token("aal1", "s")),
    );
    expect(await codeOf(early)).toBe("SESSION_INVALID");
    const old = token("aal1", "s-1", { passwordAgo: 901 });
    for (const path of ["/auth/enrol/start", "/auth/enrol/verify"]) {
      const res = await post(path, { code: "123456" }, enrolCookie(old, "factor-9"));
      expect(await codeOf(res), path).toBe("SESSION_INVALID");
      expect(cleared(res, COOKIES.enrol)).toBe(true);
    }
    expect(kit.calls.some((c) => c.path.startsWith("/factors"))).toBe(false);
  });

  it("is limited as the code step is, by the session and not the cookie", async () => {
    kit.env.AP_AUTH_CODE_LIMIT = new Limiter(5);
    kit.answers["/factors/factor-9/challenge"] = challenge;
    kit.answers["/factors/factor-9/verify"] = wrongCode;
    const same = enrolCookie(token("aal1", "s-7"), "factor-9");
    for (let i = 0; i < 5; i += 1) await post("/auth/enrol/verify", { code: "000000" }, same);
    const sixth = await post("/auth/enrol/verify", { code: "000000" }, same);
    expect(await codeOf(sixth)).toBe("TOO_MANY_CODES");
    expect(kit.calls.at(-1)?.path).toBe("/logout?scope=local");
  });

  it("waits for nothing forever: Supabase gets a deadline on each call", async () => {
    const signals: unknown[] = [];
    vi.stubGlobal("fetch", (_: unknown, init: RequestInit) => {
      signals.push(init.signal);
      return Promise.resolve(Response.json({}, { status: 500 }));
    });
    await post("/auth/sign-in", GIVEN);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });
});
