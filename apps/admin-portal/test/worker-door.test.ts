import { describe, expect, it } from "vitest";

import { COOKIES } from "../src/worker/session";
import {
  Limiter,
  ORIGIN,
  after,
  cleared,
  codeOf,
  ctx,
  get,
  kit,
  maxAgeOf,
  pendingCookie,
  enrolCookie,
  post,
  sessionCookie,
  setTo,
  token,
  useKit,
  worker,
  workerWith,
} from "./worker-kit";

/** Before any sign-in step: the flag, the methods, the Origin, the limits, the headers, the pages. */

useKit();

const AUTH = [
  "/auth/sign-in",
  "/auth/verify",
  "/auth/enrol/start",
  "/auth/enrol/verify",
  "/auth/session",
  "/auth/sign-out",
];

describe("the flag (off by default)", () => {
  it("answers nothing but 404 while it is off: no page, no sign-in, no call past this Worker", async () => {
    for (const off of [undefined, false, "true", ""]) {
      const closed = workerWith(off);
      const cookie = sessionCookie(token("aal2", "s-1"));
      for (const path of ["/", "/sign-in", "/anything"]) {
        const res = await get(path, cookie, {}, closed);
        expect(res.status, path).toBe(404);
        expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
        expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
        expect(res.headers.getSetCookie()).toEqual([]);
      }
      for (const path of AUTH) expect((await post(path, {}, cookie, {}, closed)).status).toBe(404);
    }
    expect([kit.pages, kit.calls.length, kit.gateway.length]).toEqual([0, 0, 0]);
  });

  it("refuses to serve a build made for another environment, whatever the flag", async () => {
    const res = await get("/sign-in", undefined, {}, workerWith(true, "staging"));
    expect(res.status).toBe(500);
    expect(kit.pages).toBe(0);
  });
});

describe("the Origin check (CSRF) on every state-changing request", () => {
  it("refuses another origin, or none, before anything else runs", async () => {
    const cookie = sessionCookie(token("aal2", "s-1"));
    for (const path of AUTH) {
      for (const origin of [
        "https://evil.example",
        "null",
        "https://admin.heydovo.com.evil.example",
      ]) {
        const res = await post(path, {}, cookie, { origin });
        expect(res.status, `${path} from ${origin}`).toBe(403);
        expect(await codeOf(res)).toBe("FORBIDDEN");
        expect(res.headers.getSetCookie()).toEqual([]);
      }
      const bare = new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: { cookie },
        body: "{}",
      });
      expect((await worker.fetch(bare, kit.env, ctx)).status).toBe(403);
    }
    expect([kit.calls.length, kit.gateway.length]).toEqual([0, 0]);
    expect(kit.env.AP_AUTH_IP_LIMIT.keys).toEqual([]);
  });

  it("takes POST only on /auth/*, and only GET and HEAD on a page", async () => {
    const auth = await get("/auth/sign-out");
    expect([auth.status, auth.headers.get("allow")]).toEqual([405, "POST"]);
    const page = await post("/sign-in");
    expect([page.status, page.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
  });
});

describe("what is not there", () => {
  it("passes nothing on to the gateway but the staff check: every /api/ path is 404", async () => {
    const cookie = sessionCookie(token("aal2", "s-1"));
    for (const path of [
      "/api/admin-service/listReviewItems",
      "/api/auth-security-service/listBlocks",
    ])
      expect((await post(path, {}, cookie)).status).toBe(404);
    expect(kit.gateway).toEqual([]);
  });

  it("has no sign-up and no password reset (D-247)", async () => {
    for (const path of [
      "/auth/sign-up",
      "/auth/recover",
      "/auth/reset",
      "/auth/step-up",
      "/auth/refresh",
    ])
      expect((await post(path)).status, path).toBe(404);
    expect(kit.calls).toEqual([]);
  });
});

/**
 * The steps of signing in. Signing out still does something for the browser past the limit
 * (worker-sign-out.test.ts), and the staff check has a count of its own (worker-session.test.ts).
 */
const STEPS = AUTH.filter((p) => p !== "/auth/sign-out" && p !== "/auth/session");

describe("the limit per client IP (finding 4)", () => {
  it("counts every sign-in step, and refuses past the limit before anything is asked", async () => {
    const cookie = sessionCookie(token("aal2", "s-1"));
    for (const path of STEPS) {
      kit.env.AP_AUTH_IP_LIMIT = new Limiter(0);
      kit.calls.length = 0;
      const res = await post(path, {}, cookie);
      expect(res.status, path).toBe(429);
      expect(await codeOf(res)).toBe("RATE_LIMITED");
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(kit.env.AP_AUTH_IP_LIMIT.keys).toEqual(["ip|203.0.113.7"]);
      expect([kit.calls.length, kit.gateway.length]).toEqual([0, 0]);
    }
  });

  it("does not count the staff check: an office behind one address goes on working", async () => {
    kit.env.AP_AUTH_IP_LIMIT = new Limiter(0);
    for (const id of ["s-1", "s-2", "s-3"])
      expect((await post("/auth/session", {}, sessionCookie(token("aal2", id)))).status).toBe(200);
    expect(kit.env.AP_AUTH_IP_LIMIT.keys).toEqual([]);
    expect(kit.env.AP_AUTH_ACCOUNT_LIMIT.keys).toHaveLength(3);
  });

  it("refuses when the limiter is missing or fails: never through without a count", async () => {
    const cookie = sessionCookie(token("aal2", "s-1"));
    const broken = { limit: () => Promise.reject(new Error("down")) };
    for (const limiter of [undefined, broken]) {
      Object.assign(kit.env, { AP_AUTH_IP_LIMIT: limiter });
      for (const path of STEPS) {
        const res = await post(path, {}, cookie);
        expect(res.status, path).toBe(503);
        expect(await codeOf(res)).toBe("UNAVAILABLE");
      }
    }
    expect([kit.calls.length, kit.gateway.length]).toEqual([0, 0]);
  });

  it("counts an IPv6 address by its /64, and does not count one the edge did not vouch for", async () => {
    await post("/auth/sign-in", {}, undefined, { "cf-connecting-ip": "2001:db8:0:7:aaaa::1" });
    expect(kit.env.AP_AUTH_IP_LIMIT.keys).toEqual(["ip|2001:db8:0:7::/64"]);
    const unmarked = new Request(`${ORIGIN}/auth/sign-in`, {
      method: "POST",
      headers: { origin: ORIGIN, "cf-connecting-ip": "203.0.113.9" },
      body: "{}",
    });
    await worker.fetch(unmarked, kit.env, ctx);
    expect(kit.env.AP_AUTH_IP_LIMIT.keys).toHaveLength(1);
  });
});

describe("the headers of every answer", () => {
  it("are the security headers, noindex, and only this Worker's own cookies", async () => {
    const answers = [
      await get("/sign-in"),
      await get("/"),
      await get("/auth/sign-in"),
      await post("/auth/session"),
      await post("/api/x/y"),
    ];
    for (const res of answers) {
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("strict-transport-security")).toContain("max-age=31536000");
      expect(res.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(res.headers.getSetCookie().join()).not.toContain("leak");
    }
    // A page that came without the middleware's CSP runs no script at all.
    expect(answers[0]?.headers.get("content-security-policy")).toContain("script-src 'none'");
  });
});

describe("the pages", () => {
  const to = async (path: string, cookie?: string) => {
    const res = await get(path, cookie);
    return { status: res.status, location: res.headers.get("location"), res };
  };

  it("sends a visit with no session to sign-in, with nothing said about it", async () => {
    for (const path of ["/", "/anything", "/deep/er"]) {
      const { status, location, res } = await to(path);
      expect([status, location], path).toEqual([303, "/sign-in"]);
      expect(res.headers.getSetCookie()).toEqual([]);
    }
  });

  it("says 30 minutes went by only when this browser's session ran out, and says it once", async () => {
    const { location, res } = await to("/", `${COOKIES.seen}=1`);
    expect(location).toBe("/sign-in");
    expect(setTo(res, COOKIES.said)).toBe("idle");
    expect(maxAgeOf(res, COOKIES.said)).toBe(60);
    expect(cleared(res, COOKIES.seen)).toBe(true);
  });

  it("opens Home and what is not there for a signed-in browser, and skips sign-in", async () => {
    const cookie = sessionCookie(token("aal2", "s-1"));
    for (const path of ["/", "/anything"]) {
      const { status, res } = await to(path, cookie);
      expect(status).toBe(200);
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    expect((await to("/sign-in", cookie)).location).toBe("/");
  });

  it("takes neither a session past its 30 minutes nor a one-step token for a session", async () => {
    expect((await to("/", sessionCookie(token("aal2", "s-1"), "rt", -1))).location).toBe(
      "/sign-in",
    );
    const { location, res } = await to("/", sessionCookie(token("aal1", "s-1")));
    expect(location).toBe("/sign-in");
    expect(cleared(res, COOKIES.access) && cleared(res, COOKIES.refresh)).toBe(true);
  });

  it("opens the code step and the authenticator step only after the step before", async () => {
    expect((await to("/sign-in/code")).location).toBe("/sign-in");
    expect((await to("/sign-in/authenticator")).location).toBe("/sign-in");
    expect((await to("/sign-in/code", pendingCookie(token("aal1", "s-1")))).status).toBe(200);
    expect((await to("/sign-in/authenticator", enrolCookie(token("aal1", "s-1")))).status).toBe(
      200,
    );
    expect((await to("/sign-in/code", enrolCookie(token("aal1", "s-1")))).location).toBe(
      "/sign-in",
    );
  });

  it("reloads once from this origin when the visit came from another site (Cloudflare's own login)", async () => {
    const cross = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
    const first = await get("/", undefined, cross);
    expect(first.status).toBe(200);
    expect(await first.text()).toContain('http-equiv="refresh"');
    expect(first.headers.get("content-security-policy")).toContain("default-src 'none'");
    const marked = after("", first);
    expect(marked).toBe(`${COOKIES.bounced}=1`);
    // Once: with the mark, a browser that has no session goes to sign-in.
    const second = await get("/", marked, cross);
    expect(second.headers.get("location")).toBe("/sign-in");
    // Its session came with the reload: the mark goes, for the next arrival.
    const through = await get("/", `${marked}; ${sessionCookie(token("aal2", "s-1"))}`);
    expect(cleared(through, COOKIES.bounced)).toBe(true);
  });
});
