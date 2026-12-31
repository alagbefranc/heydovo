import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { post, refusalOf, signOut } from "../src/lib/client";

/**
 * The page's way out. Every call shares the browser's one lock and signing out has it alone, so
 * nothing about the session is still on its way when it ends (finding 3). That the browser keeps
 * to it across tabs is shown in e2e/two-tabs.spec.ts; here the test gives each turn itself.
 */

interface Turn {
  mode: string;
  give: () => Promise<void>;
}
let turns: Turn[] = [];
let sent: { path: string; body: unknown }[] = [];
let answer: () => Response | Promise<Response>;

const locks = {
  request: (
    name: string,
    { mode, signal }: { mode: string; signal: AbortSignal },
    run: () => Promise<unknown>,
  ) =>
    new Promise((resolve, reject) => {
      expect(name).toBe("ap-session");
      const refuse = (): void => {
        turns = turns.filter((turn) => turn !== mine);
        reject(new DOMException("not in time", "AbortError"));
      };
      const mine: Turn = {
        mode,
        give: async () => {
          signal.removeEventListener("abort", refuse);
          turns = turns.filter((turn) => turn !== mine);
          resolve(await run());
        },
      };
      signal.addEventListener("abort", refuse);
      turns.push(mine);
    }),
};

beforeEach(() => {
  turns = [];
  sent = [];
  answer = () => Response.json({ ok: true });
  vi.useFakeTimers();
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
    sent.push({ path, body: JSON.parse(init.body as string) as unknown });
    // Never on to another site: Cloudflare's login answers a lapsed visit with a redirect to it.
    expect(init).toMatchObject({ redirect: "manual", credentials: "same-origin" });
    return new Promise((resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        reject(new DOMException("stopped", "AbortError"));
      });
      Promise.resolve()
        .then(() => answer())
        .then(resolve, reject);
    });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const LOST = { ok: false, status: 0, code: "LOST" };
const never = () => new Promise<Response>(() => undefined);

describe("refusalOf: a refusal's code and the id it is logged under", () => {
  const id = "7f3c2a10-9b1e-4c57-8a40-1d2e3f4a5b6c";
  it("reads both, and takes an answer that is not ours for a lost one", () => {
    expect(refusalOf({ error: { code: "FORBIDDEN", requestId: id } })).toEqual({
      code: "FORBIDDEN",
      requestId: id,
    });
    for (const body of [null, "<html>", {}, { error: null }, { error: { code: 7 } }])
      expect(refusalOf(body)).toEqual({ code: "LOST", requestId: undefined });
    for (const requestId of ["", "a b", "<b>x</b>", "x".repeat(65)])
      expect(refusalOf({ error: { code: "FORBIDDEN", requestId } }).requestId).toBeUndefined();
  });
});

describe("post", () => {
  it("gives the Worker's answer", async () => {
    answer = () => Response.json({ next: "code" });
    expect(await post("/auth/sign-in", { email: "a" })).toEqual({
      ok: true,
      status: 200,
      body: { next: "code" },
    });
    answer = () =>
      Response.json({ error: { code: "RATE_LIMITED", requestId: "r-1" } }, { status: 429 });
    expect(await post("/auth/sign-in")).toEqual({
      ok: false,
      status: 429,
      code: "RATE_LIMITED",
      requestId: "r-1",
    });
  });

  it("never takes a page in the Worker's place (Cloudflare's login, a proxy's) for a yes", async () => {
    answer = () => new Response("<!doctype html>Sign in", { status: 200 });
    expect(await post("/auth/verify")).toMatchObject({ ok: false, code: "LOST" });
    answer = () => new Response(null, { status: 302, headers: { location: "https://x.example" } });
    expect(await post("/auth/verify")).toMatchObject({ ok: false, code: "LOST" });
    answer = () => Promise.reject(new TypeError("offline"));
    expect(await post("/auth/verify")).toEqual(LOST);
  });

  it("waits for its turn beside the other calls, and goes out all the same once that is over", async () => {
    vi.stubGlobal("navigator", { locks });
    const first = post("/auth/session");
    const second = post("/auth/session");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(turns.map((t) => t.mode)).toEqual(["shared", "shared"]);
    expect(sent).toEqual([]);
    await turns[0]?.give();
    expect(await first).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(50_000);
    expect(await second).toMatchObject({ ok: true });
  });
});

describe("signOut: true only when the Worker said so (finding 1)", () => {
  it("passes on the Worker's own words", async () => {
    answer = () => Response.json({ signedOut: true, everywhere: false });
    expect(await signOut()).toEqual({ ended: true });
    expect(sent).toEqual([{ path: "/auth/sign-out", body: {} }]);
    answer = () => Response.json({ signedOut: false, idleInS: 900 });
    expect(await signOut("idle")).toEqual({ ended: false, idleInS: 900 });
    expect(sent[1]?.body).toEqual({ reason: "idle" });
  });

  it("is not a sign-out when the call never arrived, was refused, or anyone else answered", async () => {
    const others: (() => Response | Promise<Response>)[] = [
      () => Promise.reject(new TypeError("offline")),
      () => new Response("<!doctype html>Sign in", { status: 200 }),
      () => new Response(null, { status: 302, headers: { location: "https://x.example" } }),
      () => new Response("bad gateway", { status: 502 }),
      () => Response.json({ error: { code: "FORBIDDEN", requestId: "r" } }, { status: 403 }),
      () => Response.json({ ok: true }),
      () => Response.json({ signedOut: "true" }),
      () => Response.json(null),
      () => new Response(null, { status: 204 }),
    ];
    for (const other of others) {
      answer = other;
      expect(await signOut()).toEqual({ ended: false });
    }
  });

  it("does not wait for ever: a Worker that says nothing is not a sign-out either", async () => {
    answer = never;
    const left = signOut();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await left).toEqual({ ended: false });
  });
});

describe("a session answer still on its way when the person signs out (finding 3)", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", { locks });
  });

  it("is dropped in this tab, and signing out asks for the lock alone", async () => {
    answer = never;
    const checked = post("/auth/session");
    const given = turns[0]?.give();
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(1);
    const left = signOut();
    expect(await checked).toBeUndefined();
    await given;
    expect(turns.map((t) => t.mode)).toEqual(["exclusive"]);
    answer = () => Response.json({ signedOut: true, everywhere: true });
    await turns[0]?.give();
    expect(await left).toEqual({ ended: true });
  });

  it("does not hold a sign-out up for more than five seconds, whatever another tab is doing", async () => {
    answer = () => Response.json({ signedOut: true, everywhere: true });
    const left = signOut();
    await vi.advanceTimersByTimeAsync(4_900);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(await left).toEqual({ ended: true });
  });

  it("starts none while signing out, and calls go out again when it did not work", async () => {
    answer = never;
    const left = signOut();
    expect(await post("/auth/session")).toBeUndefined();
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_001 + 30_000);
    expect(await left).toEqual({ ended: false });
    answer = () => Response.json({ ok: true });
    const again = post("/auth/session");
    await turns[0]?.give();
    expect(await again).toMatchObject({ ok: true });
  });

  it("starts none after it worked: the page is on its way out", async () => {
    answer = () => Response.json({ signedOut: true, everywhere: true });
    const left = signOut();
    await turns[0]?.give();
    await left;
    expect(await post("/auth/session")).toBeUndefined();
    expect(sent.map((s) => s.path)).toEqual(["/auth/sign-out"]);
  });
});
