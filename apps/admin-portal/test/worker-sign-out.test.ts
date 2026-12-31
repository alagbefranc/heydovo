import { describe, expect, it } from "vitest";

import { COOKIES } from "../src/worker/session";
import {
  Limiter,
  after,
  cleared,
  codeOf,
  enrolCookie,
  get,
  kit,
  maxAgeOf,
  pendingCookie,
  post,
  sessionCookie,
  setTo,
  token,
  tokensAnswer,
  useKit,
} from "./worker-kit";

/** Signing out (finding 1): the answer says exactly what happened, and nothing else says it. */

useKit();

const GONE = [COOKIES.access, COOKIES.refresh, COOKIES.pending, COOKIES.enrol, COOKIES.seen];
const allCleared = (res: Response) => GONE.every((name) => cleared(res, name));

describe("signing out", () => {
  it("ends the session at Supabase and here, and says both", async () => {
    const access = token("aal2", "s-1");
    const res = await post("/auth/sign-out", {}, sessionCookie(access));
    expect(await res.json()).toEqual({ signedOut: true, everywhere: true });
    expect(allCleared(res)).toBe(true);
    expect(setTo(res, COOKIES.said)).toBe("out");
    expect(kit.calls).toEqual([
      expect.objectContaining({ path: "/logout?scope=local", auth: `Bearer ${access}` }),
    ]);
  });

  it("says so when Supabase did not answer: signed out on this browser only", async () => {
    kit.answers["/logout"] = () => new Response("down", { status: 500 });
    const res = await post("/auth/sign-out", {}, sessionCookie(token("aal2", "s-1")));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedOut: true, everywhere: false });
    expect(allCleared(res)).toBe(true);
    expect(setTo(res, COOKIES.said)).toBe("out-local");
  });

  it("says the same when Supabase could not be reached at all", async () => {
    kit.answers["/logout"] = () => Promise.reject(new TypeError("fetch failed"));
    const res = await post("/auth/sign-out", {}, sessionCookie(token("aal2", "s-1")));
    expect(await res.json()).toEqual({ signedOut: true, everywhere: false });
    expect(allCleared(res)).toBe(true);
    expect(setTo(res, COOKIES.said)).toBe("out-local");
  });

  it("still signs this browser out past the limit, or with no limiter, and says that was why", async () => {
    for (const [limiter, said] of [
      [new Limiter(0), "out-limit"],
      [undefined, "out-local"],
    ] as const) {
      Object.assign(kit.env, { AP_AUTH_IP_LIMIT: limiter });
      const res = await post("/auth/sign-out", {}, sessionCookie(token("aal2", "s-1")));
      expect(await res.json()).toEqual({ signedOut: true, everywhere: false });
      expect(allCleared(res)).toBe(true);
      expect(setTo(res, COOKIES.said)).toBe(said);
    }
    expect(kit.calls).toEqual([]);
  });

  it("says no such thing to another site's page, and touches nothing", async () => {
    const res = await post("/auth/sign-out", {}, sessionCookie(token("aal2", "s-1")), {
      origin: "https://evil.example",
    });
    expect(await codeOf(res)).toBe("FORBIDDEN");
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("renews a token about to run out, so it can still end the session", async () => {
    const fresh = token("aal2", "s-1");
    kit.answers["/token"] = tokensAnswer(fresh);
    await post("/auth/sign-out", {}, sessionCookie(token("aal2", "s-1", { expIn: 30 })));
    expect(kit.calls.map((c) => c.path)).toEqual([
      "/token?grant_type=refresh_token",
      "/logout?scope=local",
    ]);
    expect(kit.calls[1]?.auth).toBe(`Bearer ${fresh}`);
  });

  it("claims no more than this browser when that renewal does not show the session is over", async () => {
    const runningOut = sessionCookie(token("aal2", "s-1", { expIn: 30 }));
    const refused = (status: number, error_code?: string) => () =>
      Response.json({ error_code }, { status });
    const answers = [
      refused(500),
      () => Promise.reject(new TypeError("fetch failed")),
      refused(401),
      // Someone else has used it: they hold a live token of this very session.
      refused(400, "refresh_token_already_used"),
      refused(400, "user_banned"),
    ];
    for (const answer of answers) {
      kit.answers["/token"] = answer;
      const res = await post("/auth/sign-out", {}, runningOut);
      expect(await res.json()).toEqual({ signedOut: true, everywhere: false });
      expect(allCleared(res)).toBe(true);
      expect(setTo(res, COOKIES.said)).toBe("out-local");
    }
    kit.answers["/token"] = refused(400, "refresh_token_not_found");
    const over = await post("/auth/sign-out", {}, runningOut);
    expect(await over.json()).toEqual({ signedOut: true, everywhere: true });
  });

  it("nor when its token is running out and there is nothing left to renew it with", async () => {
    const cookie = `${COOKIES.access}=${token("aal2", "s-1", { expIn: 30 })}`;
    const res = await post("/auth/sign-out", {}, cookie);
    expect(await res.json()).toEqual({ signedOut: true, everywhere: false });
    expect(kit.calls).toEqual([]);
  });

  it("keeps a late answer out also when the session could not be renewed or ended (finding 3)", async () => {
    kit.answers["/token"] = () => new Response("down", { status: 500 });
    const before = sessionCookie(token("aal2", "s-1", { expIn: 30 }));
    const out = await post("/auth/sign-out", {}, before);
    // Another tab's answer, with a new token of the same session, comes after it.
    const jar = `${after(before, out)}; ${sessionCookie(token("aal2", "s-1"), "rt-2")}`;
    expect((await get("/", jar)).headers.get("location")).toBe("/sign-in");
    expect(await codeOf(await post("/auth/session", {}, jar))).toBe("SESSION_INVALID");
    expect(kit.gateway).toEqual([]);
  });

  it("remembers which sessions ended, as hashes, for an hour (finding 3)", async () => {
    const res = await post(
      "/auth/sign-out",
      {},
      `${sessionCookie(token("aal2", "s-1"))}; ${pendingCookie(token("aal1", "s-2"))}`,
    );
    const ended = setTo(res, COOKIES.ended) ?? "";
    expect(ended).toMatch(/^[0-9a-f]{32}(\.[0-9a-f]{32})?$/);
    expect(ended).not.toContain("s-1");
    expect(maxAgeOf(res, COOKIES.ended)).toBe(3_600);
    // The next one is added to it, and the list does not grow for ever.
    let jar = `${COOKIES.ended}=${ended}`;
    for (const id of ["s-3", "s-4", "s-5", "s-6"]) {
      const next = await post("/auth/sign-out", {}, `${jar}; ${sessionCookie(token("aal2", id))}`);
      jar = `${COOKIES.ended}=${setTo(next, COOKIES.ended) ?? ""}`;
    }
    expect(jar.split("=")[1]?.split(".")).toHaveLength(4);
    // The newest is on it.
    const page = await get("/", `${jar}; ${sessionCookie(token("aal2", "s-6"))}`);
    expect(page.headers.get("location")).toBe("/sign-in");
  });
});

describe("leaving a sign-in half-way", () => {
  it("ends it at Supabase, and says nothing of a session there never was", async () => {
    for (const cookie of [
      pendingCookie(token("aal1", "s-1")),
      enrolCookie(token("aal1", "s-1"), "factor-9"),
    ]) {
      kit.calls.length = 0;
      const res = await post("/auth/sign-out", { reason: "cancel" }, cookie);
      expect(await res.json()).toEqual({ signedOut: true, everywhere: true });
      expect(kit.calls.map((c) => c.path)).toEqual(["/logout?scope=local"]);
      expect(cleared(res, COOKIES.pending) && cleared(res, COOKIES.enrol)).toBe(true);
      expect(setTo(res, COOKIES.said)).toBeUndefined();
    }
  });
});

describe("30 minutes without use", () => {
  it("signs out once they are over, and says that is why", async () => {
    const cookie = sessionCookie(token("aal2", "s-1"), "rt-1", 0);
    const res = await post("/auth/sign-out", { reason: "idle" }, cookie);
    expect(await res.json()).toEqual({ signedOut: true, everywhere: true });
    expect(setTo(res, COOKIES.said)).toBe("idle");
    expect(kit.calls.map((c) => c.path)).toEqual(["/logout?scope=local"]);
  });

  it("does not when another tab was in use meanwhile, and says how long is left", async () => {
    const cookie = sessionCookie(token("aal2", "s-1"), "rt-1", 900);
    const res = await post("/auth/sign-out", { reason: "idle" }, cookie);
    expect(await res.json()).toEqual({ signedOut: false, idleInS: 900 });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(kit.calls).toEqual([]);
  });

  it("does when the browser no longer has the session at all", async () => {
    const res = await post("/auth/sign-out", { reason: "idle" }, `${COOKIES.seen}=1`);
    expect(await res.json()).toEqual({ signedOut: true, everywhere: true });
    expect(setTo(res, COOKIES.said)).toBe("idle");
  });
});
