import { createHash } from "node:crypto";

import { authSecurityMethods, webInput, webPath } from "@heydovo/contracts";
import { describe, expect, it, vi } from "vitest";

import { COOKIES } from "../src/worker/session";
import {
  Limiter,
  ORIGIN,
  after,
  asked,
  cleared,
  codeOf,
  errorOf,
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

/** `/auth/session`: the one question the page asks once signed in, answered by the gateway. */

useKit();

/** The staff route that is asked (open to all four roles, a read, D-080). */
const CHECK = authSecurityMethods.listBlocks;
const ACCESS = "eyJhbGciOiJSUzI1NiJ9.made-up.access-assertion";
const refusal =
  (status: number, code: string, requestId = "7f3c2a10-9b1e-4c57-8a40-1d2e3f4a5b6c") =>
  () =>
    Response.json(
      { error: { code, message: "The request could not be completed", requestId } },
      { status },
    );

describe("the two locks: the gateway decides (D-080)", () => {
  it("asks one staff route with the person's token and Cloudflare's header as it came, and nothing else of the browser's", async () => {
    const access = token("aal2", "s-1");
    const res = await post("/auth/session", {}, sessionCookie(access), {
      "cf-access-jwt-assertion": ACCESS,
      "x-forwarded-for": "1.2.3.4",
      authorization: "Bearer from-the-page",
    });
    expect(await res.json()).toEqual({ ok: true, email: "ada@heydovo.example", idleInS: 1_800 });
    expect(kit.gateway).toHaveLength(1);
    const [check] = kit.gateway;
    if (check === undefined) throw new Error("nothing was asked");
    expect([check.method, new URL(check.url).pathname]).toEqual(["POST", webPath(CHECK)]);
    expect([...check.headers.entries()].sort()).toEqual([
      ["authorization", `Bearer ${access}`],
      ["cf-access-jwt-assertion", ACCESS],
      ["content-type", "application/json"],
      ["origin", ORIGIN],
    ]);
    // A redirect in answer is not followed with them.
    expect(check.redirect).toBe("manual");
    // What it asks is a question the contract takes, about nobody.
    const body: unknown = await check.json();
    expect(webInput(CHECK).safeParse(body).success).toBe(true);
  });

  it("sends no made-up header when Cloudflare's is missing: the gateway says no", async () => {
    kit.gatewayAnswer = refusal(401, "UNAUTHENTICATED");
    const res = await post("/auth/session", {}, sessionCookie(token("aal2", "s-1")));
    expect(kit.gateway[0]?.headers.has("cf-access-jwt-assertion")).toBe(false);
    expect(await codeOf(res)).toBe("UNAUTHENTICATED");
  });

  it("gives the page nothing of the gateway's answer but that it was let in", async () => {
    kit.gatewayAnswer = () =>
      Response.json(
        { blocks: [{ secret: "x" }] },
        { headers: { "set-cookie": "gw=1", "x-gw": "1" } },
      );
    const res = await post("/auth/session", {}, sessionCookie(token("aal2", "s-1")));
    expect(res.headers.getSetCookie().join()).not.toContain("gw=1");
    expect(res.headers.has("x-gw")).toBe(false);
    expect(await res.text()).not.toContain("secret");
  });
});

describe("a refused staff check (finding 5): the gateway's own code, and what becomes of the session", () => {
  it("passes each code on with the gateway's id, and only an ended session ends here", async () => {
    const codes: [number, string][] = [
      [401, "UNAUTHENTICATED"],
      [403, "FORBIDDEN"],
      [403, "TWO_FACTOR_REQUIRED"],
      [429, "RATE_LIMITED"],
      [503, "UNAVAILABLE"],
      [500, "INTERNAL_ERROR"],
      [400, "VALIDATION_FAILED"],
      [404, "NOT_FOUND"],
      [405, "METHOD_NOT_ALLOWED"],
    ];
    const cookie = sessionCookie(token("aal2", "s-1"));
    for (const [status, code] of codes) {
      kit.gatewayAnswer = refusal(status, code);
      const res = await post("/auth/session", {}, cookie);
      expect(res.status, code).toBe(status);
      expect(await errorOf(res)).toEqual({
        code,
        requestId: "7f3c2a10-9b1e-4c57-8a40-1d2e3f4a5b6c",
      });
      // The person can put it right and try again; the 30 minutes are not started again either.
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    kit.gatewayAnswer = refusal(401, "SESSION_INVALID");
    const over = await post("/auth/session", {}, cookie);
    expect(await codeOf(over)).toBe("SESSION_INVALID");
    expect(cleared(over, COOKIES.access) && cleared(over, COOKIES.refresh)).toBe(true);
    expect(cleared(over, COOKIES.seen)).toBe(true);
    expect(setTo(over, COOKIES.said)).toBe("ended");
  });

  it("reads anything else as unavailable: no gateway, one that fails, an answer that is not its own", async () => {
    const cookie = sessionCookie(token("aal2", "s-1"));
    const odd: (() => Response | Promise<Response>)[] = [
      () => Promise.reject(new Error("binding down")),
      () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }),
      () => Response.json({ error: { code: "MADE_UP" } }, { status: 418 }),
      () => new Response(null, { status: 302, headers: { location: "https://login.example" } }),
      () => Response.json({ error: { code: "toString" } }, { status: 400 }),
      // A 200 is a yes only with the list that was asked for in it.
      () => Response.json({}),
      () => Response.json({ blocks: "none" }),
      () => Response.json(null),
      () => Response.json({ blocks: [] }, { status: 202 }),
    ];
    for (const answer of odd) {
      kit.gatewayAnswer = answer;
      const res = await post("/auth/session", {}, cookie);
      expect(res.status).toBe(503);
      expect(await codeOf(res)).toBe("UNAVAILABLE");
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    delete kit.env.API_GATEWAY;
    expect(await codeOf(await post("/auth/session", {}, cookie))).toBe("UNAVAILABLE");
  });

  it("waits 20 seconds for the gateway and no longer", async () => {
    const limit = new AbortController();
    const waits = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    kit.gatewayAnswer = () =>
      new Promise((_, reject) => {
        kit.gateway[0]?.signal.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
        limit.abort();
      });
    const res = await post("/auth/session", {}, sessionCookie(token("aal2", "s-1")));
    expect(await codeOf(res)).toBe("UNAVAILABLE");
    expect(waits.mock.calls).toEqual([[20_000]]);
  });

  it("ends the session at Supabase too when the gateway says it is over", async () => {
    const access = token("aal2", "s-1");
    kit.gatewayAnswer = refusal(401, "SESSION_INVALID");
    await post("/auth/session", {}, sessionCookie(access));
    await settled();
    expect(asked()).toEqual([`/logout?scope=local Bearer ${access}`]);
    // Any other refusal keeps it.
    kit.calls.length = 0;
    kit.gatewayAnswer = refusal(403, "FORBIDDEN");
    await post("/auth/session", {}, sessionCookie(access));
    await settled();
    expect(asked()).toEqual([]);
  });

  it("neither waits for that nor changes its answer when it does not work", async () => {
    kit.gatewayAnswer = refusal(401, "SESSION_INVALID");
    const cookie = sessionCookie(token("aal2", "s-1"));
    kit.answers["/logout"] = () => new Promise(() => undefined);
    expect(await codeOf(await post("/auth/session", {}, cookie))).toBe("SESSION_INVALID");
    kit.later.length = 0;
    kit.answers["/logout"] = () => Promise.reject(new TypeError("fetch failed"));
    expect(await codeOf(await post("/auth/session", {}, cookie))).toBe("SESSION_INVALID");
    await settled();
  });

  it("never shows an id that is not a plain one", async () => {
    kit.gatewayAnswer = refusal(403, "FORBIDDEN", "<b>x</b>");
    const res = await post("/auth/session", {}, sessionCookie(token("aal2", "s-1")));
    expect((await errorOf(res)).requestId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("the 30 minutes", () => {
  it("start again only when the gateway let the person in", async () => {
    const cookie = sessionCookie(token("aal2", "s-1"), "rt-1", 60);
    const res = await post("/auth/session", {}, cookie);
    expect(maxAgeOf(res, COOKIES.refresh)).toBe(1_800);
    expect(setTo(res, COOKIES.refresh)).toBe(`${String(now() + 1_800)}.rt-1`);
    expect(setTo(res, COOKIES.seen)).toBe("1");
  });

  it("are over at the deadline: nothing is asked, the cookies go, and sign-in says why", async () => {
    const res = await post("/auth/session", {}, sessionCookie(token("aal2", "s-1"), "rt-1", -1));
    expect(res.status).toBe(401);
    expect(await codeOf(res)).toBe("SESSION_INVALID");
    expect(setTo(res, COOKIES.said)).toBe("idle");
    expect([kit.calls.length, kit.gateway.length]).toEqual([0, 0]);
    // Never signed in here: refused the same, with nothing said.
    const never = await post("/auth/session");
    expect(await codeOf(never)).toBe("SESSION_INVALID");
    expect(setTo(never, COOKIES.said)).toBeUndefined();
  });

  it("takes no one-step token from a renewal either", async () => {
    kit.answers["/token"] = tokensAnswer(token("aal1", "s-1"), "rt-9");
    const res = await post("/auth/session", {}, `${COOKIES.refresh}=${String(now() + 1_800)}.rt-1`);
    expect(await codeOf(res)).toBe("SESSION_INVALID");
    expect(setTo(res, COOKIES.access)).toBeUndefined();
    expect(kit.gateway).toEqual([]);
  });

  it("takes no one-step token, whatever cookie it is in", async () => {
    const res = await post("/auth/session", {}, sessionCookie(token("aal1", "s-1")));
    expect(await codeOf(res)).toBe("SESSION_INVALID");
    expect(cleared(res, COOKIES.access)).toBe(true);
    expect(kit.gateway).toEqual([]);
  });

  it("are covered by the token: one that would not outlast them is renewed first, once", async () => {
    const fresh = token("aal2", "s-1");
    kit.answers["/token?grant_type=refresh_token"] = tokensAnswer(fresh, "rt-2");
    const res = await post(
      "/auth/session",
      {},
      sessionCookie(token("aal2", "s-1", { expIn: 1_800 })),
    );
    expect(kit.calls.map((c) => c.path)).toEqual(["/token?grant_type=refresh_token"]);
    expect(kit.gateway[0]?.headers.get("authorization")).toBe(`Bearer ${fresh}`);
    expect(setTo(res, COOKIES.access)).toBe(fresh);
    expect(setTo(res, COOKIES.refresh)).toMatch(/\.rt-2$/);
    kit.calls.length = 0;
    await post("/auth/session", {}, sessionCookie(token("aal2", "s-1", { expIn: 2_400 })));
    expect(kit.calls).toEqual([]);
  });

  it("keep the renewed tokens when the gateway then refuses, with the deadline they had", async () => {
    // Supabase has spent the old refresh token: dropping the new one would sign the person out.
    kit.answers["/token"] = tokensAnswer(token("aal2", "s-1"), "rt-2");
    kit.gatewayAnswer = refusal(503, "UNAVAILABLE");
    const deadline = now() + 600;
    const cookie = sessionCookie(token("aal2", "s-1", { expIn: 60 }), "rt-1", 600);
    const res = await post("/auth/session", {}, cookie);
    expect(await codeOf(res)).toBe("UNAVAILABLE");
    expect(setTo(res, COOKIES.refresh)).toBe(`${String(deadline)}.rt-2`);
  });

  it("end when Supabase says the session is over, and not when it does not answer", async () => {
    const cookie = sessionCookie(token("aal2", "s-1", { expIn: 60 }));
    kit.answers["/token"] = () => new Response("down", { status: 500 });
    const down = await post("/auth/session", {}, cookie);
    expect(await codeOf(down)).toBe("UNAVAILABLE");
    expect(down.headers.getSetCookie()).toEqual([]);
    kit.answers["/token"] = () =>
      Response.json({ error_code: "refresh_token_not_found" }, { status: 400 });
    const over = await post("/auth/session", {}, cookie);
    expect(await codeOf(over)).toBe("SESSION_INVALID");
    expect(setTo(over, COOKIES.said)).toBe("ended");
    // A banned account's is over as well: trying again would never help.
    kit.answers["/token"] = () => Response.json({ error_code: "user_banned" }, { status: 400 });
    expect(await codeOf(await post("/auth/session", {}, cookie))).toBe("SESSION_INVALID");
    // Supabase did not take our own key: nothing is said about the session.
    kit.answers["/token"] = () => Response.json({ message: "Invalid API key" }, { status: 401 });
    expect(await codeOf(await post("/auth/session", {}, cookie))).toBe("UNAVAILABLE");
    expect(kit.gateway).toEqual([]);
  });
});

describe("its own limit (finding 4), on top of the per-IP one", () => {
  it("counts each session under a hash of its id, and refuses past the limit before the gateway", async () => {
    kit.env.AP_AUTH_ACCOUNT_LIMIT = new Limiter(1);
    const cookie = sessionCookie(token("aal2", "s-1"));
    expect((await post("/auth/session", {}, cookie)).status).toBe(200);
    const res = await post("/auth/session", {}, cookie);
    expect(await codeOf(res)).toBe("RATE_LIMITED");
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(kit.gateway).toHaveLength(1);
    const hash = createHash("sha256").update("s-1").digest("hex");
    expect(kit.env.AP_AUTH_ACCOUNT_LIMIT.keys).toEqual([`session|${hash}`, `session|${hash}`]);
    // Another session has its own count.
    expect((await post("/auth/session", {}, sessionCookie(token("aal2", "s-2")))).status).toBe(200);
  });

  it("asks nothing when that limiter is missing", async () => {
    Reflect.deleteProperty(kit.env, "AP_AUTH_ACCOUNT_LIMIT");
    const res = await post("/auth/session", {}, sessionCookie(token("aal2", "s-1")));
    expect(await codeOf(res)).toBe("UNAVAILABLE");
    expect(kit.gateway).toEqual([]);
  });
});

describe("an answer that comes after a sign-out in another tab (finding 3)", () => {
  it("does not bring the session back: what it set is refused and cleared wherever it is used", async () => {
    const before = sessionCookie(token("aal2", "s-1"));
    // Tab one asks; its answer is on its way while tab two signs out.
    const late = await post("/auth/session", {}, before);
    const out = await post("/auth/sign-out", {}, before);
    // The browser takes the sign-out's cookies first, then the late answer's.
    const jar = after(after(before, out), late);
    expect(jar).toContain(COOKIES.refresh);
    kit.gateway.length = 0;
    const page = await get("/", jar);
    expect(page.headers.get("location")).toBe("/sign-in");
    expect(cleared(page, COOKIES.refresh) && cleared(page, COOKIES.access)).toBe(true);
    const again = await post("/auth/session", {}, jar);
    expect(await codeOf(again)).toBe("SESSION_INVALID");
    expect(cleared(again, COOKIES.refresh)).toBe(true);
    expect(kit.gateway).toEqual([]);
    // Sign-in opens: that browser is signed out.
    expect((await get("/sign-in", jar)).status).toBe(200);
  });

  it("does not either when the access cookie is gone and only the refresh one came back", async () => {
    const before = sessionCookie(token("aal2", "s-1"));
    const out = await post("/auth/sign-out", {}, before);
    kit.answers["/token"] = tokensAnswer(token("aal2", "s-1"), "rt-9");
    const jar = `${after(before, out)}; ${COOKIES.refresh}=${String(now() + 1_800)}.rt-1`;
    const res = await post("/auth/session", {}, jar);
    expect(await codeOf(res)).toBe("SESSION_INVALID");
    expect(setTo(res, COOKIES.refresh)).toBeUndefined();
    expect(kit.gateway).toEqual([]);
  });

  it("does not bring a cancelled sign-in's step back either", async () => {
    const step = pendingCookie(token("aal1", "s-1"));
    const out = await post("/auth/sign-out", { reason: "cancel" }, step);
    kit.calls.length = 0;
    // The password step's answer came after it, with the step's cookie.
    const res = await post("/auth/verify", { code: "123456" }, `${after("", out)}; ${step}`);
    expect(await codeOf(res)).toBe("SESSION_INVALID");
    expect(cleared(res, COOKIES.pending)).toBe(true);
    expect(kit.calls).toEqual([]);
  });

  it("leaves the next sign-in on that browser alone", async () => {
    const out = await post("/auth/sign-out", {}, sessionCookie(token("aal2", "s-1")));
    const jar = `${after("", out)}; ${sessionCookie(token("aal2", "s-2"))}`;
    expect((await get("/", jar)).status).toBe(200);
    expect((await post("/auth/session", {}, jar)).status).toBe(200);
  });
});
