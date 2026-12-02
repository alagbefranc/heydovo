import { describe, expect, it } from "vitest";

import {
  createLiveSessionCheck,
  GONE_CODES,
  LIVE_CACHE_MAX,
  LIVE_CACHE_MS,
  LIVE_SESSION_EVENT,
  liveSessionInit,
  unconfiguredLiveSessions,
} from "../src/live-session";
import type { LiveSessionQuery } from "../src/live-session";
import { captureLogs, fixedClock, NOW_S, SUPABASE_URL } from "./helpers";

/**
 * The live-session check (D-083 item 3, D-084 item 1): Supabase Auth's `GET /auth/v1/user` with
 * the person's own token and the project's publishable key. Live only on a 200 naming the token's
 * own user; SESSION_INVALID only when Supabase says the session or user is gone (a known
 * `error_code`); UNAVAILABLE for anything else. Live answers are cached 30 s, gone answers until
 * the token's `exp`, failures never.
 */

const invalid = { code: "SESSION_INVALID", status: 401 };
const unavailable = { code: "UNAVAILABLE", status: 503 };
const KEY = "sb_publishable_made-up-for-tests";
const JWT = "header.payload.signature";

type Answer = Response | "network" | "hang" | (() => Promise<Response>);

function fakeSupabase(answer: (call: number) => Answer) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchFn: typeof fetch = (input, init) => {
    calls.push({ url: input instanceof Request ? input.url : input.toString(), init });
    const next = answer(calls.length);
    if (next === "network") return Promise.reject(new TypeError("network down"));
    if (next === "hang") return new Promise<Response>(() => undefined);
    if (typeof next === "function") return next();
    return Promise.resolve(next);
  };
  return { calls, fetch: fetchFn };
}

function setup(answer: (call: number) => Answer, timeoutMs = 3_000) {
  const supabase = fakeSupabase(answer);
  const clock = fixedClock();
  const logs = captureLogs();
  const check = createLiveSessionCheck({
    supabaseUrl: SUPABASE_URL,
    publishableKey: KEY,
    fetch: supabase.fetch,
    now: clock.now,
    timeoutMs,
  });
  const log = logs.logger("0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b");
  return { supabase, clock, logs, check, log };
}

const query = (overrides: Partial<LiveSessionQuery> = {}): LiveSessionQuery => ({
  jwt: JWT,
  sub: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
  exp: NOW_S + 3000,
  ...overrides,
});

const user = (id: string, extra: Record<string, unknown> = {}, status = 200) =>
  Response.json({ id, aud: "authenticated", role: "authenticated", ...extra }, { status });

const gone = (status: number, errorCode = "session_not_found") =>
  Response.json({ code: status, error_code: errorCode, msg: "gone" }, { status });

describe("the live-session check", () => {
  it("asks Supabase's user endpoint with the person's token and the publishable key, no redirects", async () => {
    const q = query();
    const t = setup(() => user(q.sub));
    await t.check.check(q, t.log);
    expect(t.supabase.calls).toHaveLength(1);
    expect(t.supabase.calls[0]?.url).toBe(`${SUPABASE_URL}/auth/v1/user`);
    const init = t.supabase.calls[0]?.init;
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${JWT}`);
    expect(new Headers(init?.headers).get("apikey")).toBe(KEY);
  });

  it("builds a request the Workers runtime accepts", () => {
    const init = liveSessionInit(JWT, KEY, new AbortController().signal);
    expect(() => new Request(`${SUPABASE_URL}/auth/v1/user`, init)).not.toThrow();
  });

  it("refuses (SESSION_INVALID) a 4xx carrying a known gone error_code", async () => {
    for (const status of [401, 403, 404]) {
      for (const code of GONE_CODES) {
        const t = setup(() => gone(status, code));
        await expect(t.check.check(query(), t.log)).rejects.toMatchObject(invalid);
        expect(t.logs.lines).toEqual([]);
      }
    }
  });

  it("treats a 401 or 403 without a gone error_code as a failure of the call (UNAVAILABLE, logged)", async () => {
    for (const answer of [
      () => Response.json({ message: "Invalid API key" }, { status: 401 }),
      () => new Response("Forbidden", { status: 403 }),
      () => new Response(null, { status: 403 }),
      () => Response.json({ error_code: "no_authorization" }, { status: 401 }),
      () => Response.json({ error_code: "session_not_found" }, { status: 500 }),
    ]) {
      const t = setup(answer);
      await expect(t.check.check(query(), t.log)).rejects.toMatchObject(unavailable);
      expect(t.logs.lines.filter((l) => l.includes(LIVE_SESSION_EVENT))).toHaveLength(1);
    }
  });

  it("counts only a 200 as live: a 201 or 204 naming the user is UNAVAILABLE", async () => {
    const q = query();
    for (const status of [201, 202]) {
      const t = setup(() => user(q.sub, {}, status));
      await expect(t.check.check(q, t.log)).rejects.toMatchObject(unavailable);
    }
    const empty = setup(() => new Response(null, { status: 204 }));
    await expect(empty.check.check(q, empty.log)).rejects.toMatchObject(unavailable);
  });

  it("refuses (SESSION_INVALID) a 200 naming another user, a deleted user or a banned one", async () => {
    const q = query();
    const other = setup(() => user(crypto.randomUUID()));
    await expect(other.check.check(q, other.log)).rejects.toMatchObject(invalid);
    const deleted = setup(() => user(q.sub, { deleted_at: "2026-12-01T00:00:00Z" }));
    await expect(deleted.check.check(q, deleted.log)).rejects.toMatchObject(invalid);
    const banned = setup(() => user(q.sub, { banned_until: "2099-01-01T00:00:00Z" }));
    await expect(banned.check.check(q, banned.log)).rejects.toMatchObject(invalid);
    // A ban that has ended is no ban.
    const ended = setup(() => user(q.sub, { banned_until: "2020-01-01T00:00:00Z" }));
    await expect(ended.check.check(q, ended.log)).resolves.toBe(undefined);
  });

  it("answers UNAVAILABLE on a network error, a 5xx, a 429, a redirect or a garbled body", async () => {
    const q = query();
    const answers: (() => Answer)[] = [
      () => "network",
      () => new Response("down", { status: 500 }),
      () => new Response("down", { status: 503 }),
      () => new Response("slow down", { status: 429 }),
      () =>
        new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }),
      () => new Response("not json", { status: 200 }),
      () => Response.json({ no: "id" }),
      () => Response.json({ id: "not-a-uuid" }),
      () => new Response(`{"id":"${q.sub}","pad":"${"x".repeat(70 * 1024)}"}`, { status: 200 }),
    ];
    for (const answer of answers) {
      const t = setup(answer);
      await expect(t.check.check(q, t.log)).rejects.toMatchObject(unavailable);
    }
  });

  it("times out (UNAVAILABLE) when Supabase does not answer", async () => {
    const t = setup(() => "hang", 30);
    await expect(t.check.check(query(), t.log)).rejects.toMatchObject(unavailable);
    expect(t.logs.lines[0]).toContain('"reason":"timeout"');
  });

  it("times out when the headers come but the body never ends, and cancels the read", async () => {
    let cancelled = false;
    const t = setup(
      () => () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"id":'));
              },
              cancel() {
                cancelled = true;
              },
            }),
            { status: 200 },
          ),
        ),
      30,
    );
    await expect(t.check.check(query(), t.log)).rejects.toMatchObject(unavailable);
    expect(t.logs.lines[0]).toContain('"reason":"timeout"');
    expect(cancelled).toBe(true);
  });

  it("logs each failure of the call at error under one fixed event name, with no token or id", async () => {
    const q = query();
    const t = setup(() => "network");
    await expect(t.check.check(q, t.log)).rejects.toMatchObject(unavailable);
    expect(t.logs.lines).toHaveLength(1);
    const line = JSON.parse(t.logs.lines[0] ?? "{}") as Record<string, unknown>;
    expect(line).toMatchObject({ level: "error", message: LIVE_SESSION_EVENT, reason: "network" });
    expect(LIVE_SESSION_EVENT).toBe("live_session_check_failed");
    for (const secret of [JWT, q.sub, q.sessionId, KEY])
      expect(t.logs.lines[0]).not.toContain(secret);
  });

  it("caches a live answer about 30 seconds per session id, then asks again", async () => {
    const q = query();
    const t = setup(() => user(q.sub));
    await t.check.check(q, t.log);
    t.clock.advance(LIVE_CACHE_MS - 1);
    await t.check.check({ ...q, jwt: "another.token.string" }, t.log);
    expect(t.supabase.calls).toHaveLength(1);
    t.clock.advance(1);
    await t.check.check(q, t.log);
    expect(t.supabase.calls).toHaveLength(2);
    expect(LIVE_CACHE_MS).toBe(30_000);
  });

  it("never lets a cached answer serve another user's token with the same session id", async () => {
    const q = query();
    const t = setup((call) => (call === 1 ? user(q.sub) : gone(403)));
    await t.check.check(q, t.log);
    await expect(t.check.check({ ...q, sub: crypto.randomUUID() }, t.log)).rejects.toMatchObject(
      invalid,
    );
    expect(t.supabase.calls).toHaveLength(2);
    // And the other user's gone answer does not touch the first user's live one.
    await t.check.check(q, t.log);
    expect(t.supabase.calls).toHaveLength(2);
  });

  it("remembers a gone session until the token's exp, then asks again", async () => {
    const q = query({ exp: NOW_S + 600 });
    const t = setup(() => gone(403));
    await expect(t.check.check(q, t.log)).rejects.toMatchObject(invalid);
    t.clock.advance(599_000);
    await expect(t.check.check(q, t.log)).rejects.toMatchObject(invalid);
    expect(t.supabase.calls).toHaveLength(1);
    t.clock.advance(1_000);
    await expect(t.check.check(q, t.log)).rejects.toMatchObject(invalid);
    expect(t.supabase.calls).toHaveLength(2);
  });

  it("never caches a failure: the next check asks again", async () => {
    const q = query();
    let answer: Answer = "network";
    const t = setup(() => answer);
    await expect(t.check.check(q, t.log)).rejects.toMatchObject(unavailable);
    answer = new Response("down", { status: 503 });
    await expect(t.check.check(q, t.log)).rejects.toMatchObject(unavailable);
    answer = user(q.sub);
    await t.check.check(q, t.log);
    expect(t.supabase.calls).toHaveLength(3);
  });

  it("revocation takes effect once the cached live answer ends (no stale grace)", async () => {
    const q = query();
    let answer: Answer = user(q.sub);
    const t = setup(() => answer);
    await t.check.check(q, t.log);
    answer = gone(403);
    t.clock.advance(LIVE_CACHE_MS);
    await expect(t.check.check(q, t.log)).rejects.toMatchObject(invalid);
  });

  it("shares one call between concurrent checks of the same session", async () => {
    const q = query();
    let release: (response: Response) => void = () => undefined;
    const t = setup(() => () => new Promise<Response>((resolve) => (release = resolve)));
    const all = Promise.all([
      t.check.check(q, t.log),
      t.check.check(q, t.log),
      t.check.check(q, t.log),
    ]);
    await Promise.resolve();
    release(user(q.sub));
    await all;
    expect(t.supabase.calls).toHaveLength(1);
  });

  it("shares a failure too, logged once, and does not cache it", async () => {
    const q = query();
    let release: (response: Response) => void = () => undefined;
    const t = setup((call) =>
      call === 1 ? () => new Promise<Response>((resolve) => (release = resolve)) : user(q.sub),
    );
    const both = Promise.allSettled([t.check.check(q, t.log), t.check.check(q, t.log)]);
    await Promise.resolve();
    release(new Response("down", { status: 502 }));
    const results = await both;
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(t.supabase.calls).toHaveLength(1);
    expect(t.logs.lines.filter((l) => l.includes(LIVE_SESSION_EVENT))).toHaveLength(1);
    await t.check.check(q, t.log);
    expect(t.supabase.calls).toHaveLength(2);
  });

  it("keeps its cache bounded", async () => {
    const sub = crypto.randomUUID();
    const t = setup(() => user(sub));
    const first = query({ sub });
    await t.check.check(first, t.log);
    for (let i = 0; i < LIVE_CACHE_MAX; i++) {
      await t.check.check(query({ sub }), t.log);
    }
    expect(t.check.cacheSize()).toBeLessThanOrEqual(LIVE_CACHE_MAX);
    const before = t.supabase.calls.length;
    // The oldest entry made room for the newer ones: asked again.
    await t.check.check(first, t.log);
    expect(t.supabase.calls.length).toBe(before + 1);
  });

  it("without a publishable key, refuses every check (UNAVAILABLE) and logs it at error", async () => {
    const logs = captureLogs();
    await expect(
      unconfiguredLiveSessions.check(query(), logs.logger("0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b")),
    ).rejects.toMatchObject(unavailable);
    expect(JSON.parse(logs.lines[0] ?? "{}")).toMatchObject({
      level: "error",
      message: LIVE_SESSION_EVENT,
      reason: "not_configured",
    });
  });
});
