import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { alone, dropCalls, post } from "../src/lib/client";

/**
 * The page's calls and what changes the session's tokens take turns (D-249): every call shares the
 * browser's one lock, a fresh code has it alone. That the browser keeps to it, across tabs too, is
 * shown in e2e/step-up.spec.ts; here is what the page does at its edges, on a lock that is given
 * when the test says so. Nothing waits without end.
 */

interface Turn {
  mode: string;
  give: () => Promise<void>;
}
let turns: Turn[] = [];
let sent: string[] = [];

/** The Web Locks API as the browser has it, except that the test gives each turn itself. */
const locks = {
  request: (
    name: string,
    { mode, signal }: { mode: string; signal: AbortSignal },
    run: () => Promise<unknown>,
  ) =>
    new Promise((resolve, reject) => {
      expect(name).toBe("vp-session");
      const refuse = (): void => {
        turns = turns.filter((turn) => turn !== mine);
        reject(new DOMException("not in time", "AbortError"));
      };
      const mine: Turn = {
        mode,
        give: async () => {
          signal.removeEventListener("abort", refuse);
          turns = turns.filter((turn) => turn !== mine);
          const value = await run();
          resolve(value);
        },
      };
      signal.addEventListener("abort", refuse);
      turns.push(mine);
    }),
};

beforeEach(() => {
  vi.useFakeTimers();
  turns = [];
  sent = [];
  vi.stubGlobal("navigator", { locks });
  vi.stubGlobal("window", { addEventListener: (_: string, run: () => void) => (back = run) });
  vi.stubGlobal("fetch", (path: string) => {
    sent.push(path);
    return Promise.resolve(Response.json({ path }));
  });
});
let back: () => void = () => undefined;

afterEach(() => {
  back();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const LIST = "/api/order-booking-service/listVendorOrders";

describe("a call of the page", () => {
  it("waits for its turn, shared with every other call, and only then goes out", async () => {
    const first = post(LIST);
    const second = post(LIST);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(turns.map((turn) => turn.mode)).toEqual(["shared", "shared"]);
    expect(sent).toEqual([]);
    for (const turn of [...turns]) await turn.give();
    expect(await Promise.all([first, second])).toHaveLength(2);
    expect(sent).toEqual([LIST, LIST]);
  });

  it("goes out all the same once whatever holds it back must be over", async () => {
    const answer = post(LIST);
    await vi.advanceTimersByTimeAsync(49_000);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await answer).toMatchObject({ ok: true });
    expect(sent).toEqual([LIST]);
  });

  it("never goes out when the person signed out while it waited, and signing out waits seconds", async () => {
    const answered = vi.fn();
    void post(LIST).then(answered);
    dropCalls();
    for (const turn of [...turns]) await turn.give();
    expect(sent).toEqual([]);
    const left = post("/auth/sign-out");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await left).toMatchObject({ ok: true });
    expect(sent).toEqual(["/auth/sign-out"]);
    expect(answered).not.toHaveBeenCalled();
  });
});

describe("a turn alone", () => {
  it("is asked for alone, and its own calls go out in it", async () => {
    const run = alone(async (ask) => (await ask("/auth/refresh")).ok);
    expect(turns.map((turn) => turn.mode)).toEqual(["exclusive"]);
    await turns[0]?.give();
    expect(await run).toBe(true);
    expect(sent).toEqual(["/auth/refresh"]);
  });

  it("gives up, with nothing sent, when the calls on their way do not end", async () => {
    const run = alone(async (ask) => (await ask("/auth/refresh")).ok);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await run).toBeUndefined();
    expect(sent).toEqual([]);
  });

  it("never runs in a browser with no such lock, where it could not be alone", async () => {
    vi.stubGlobal("navigator", {});
    expect(await alone((ask) => ask("/auth/refresh"))).toBeUndefined();
    expect(sent).toEqual([]);
    // The page's calls go on there as they always did.
    expect(await post(LIST)).toMatchObject({ ok: true });
  });

  it("ends in half a minute whatever its calls do, each as an answer that never came", async () => {
    vi.stubGlobal("fetch", (path: string, { signal }: { signal: AbortSignal }) => {
      sent.push(path);
      return new Promise((_, reject) => {
        const stop = (): void => {
          reject(new DOMException("stopped", "AbortError"));
        };
        if (signal.aborted) stop();
        signal.addEventListener("abort", stop);
      });
    });
    const run = alone(async (ask) => [await ask("/auth/step-up"), await ask("/auth/refresh")]);
    const given = turns[0]?.give();
    await vi.advanceTimersByTimeAsync(30_000);
    const lost = { ok: false, status: 0, code: "UNAVAILABLE" };
    expect(await run).toEqual([lost, lost]);
    await given;
  });

  it("is dropped by signing out, before it starts and while it runs, and tells nobody", async () => {
    const answered = vi.fn();
    void alone((ask) => ask("/auth/refresh")).then(answered);
    const waiting = turns[0];
    dropCalls();
    await waiting?.give();
    expect(sent).toEqual([]);
    back();

    const signals: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_: string, { signal }: { signal: AbortSignal }) => {
      signals.push(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new DOMException("stopped", "AbortError"));
        });
      });
    });
    void alone((ask) => ask("/auth/step-up")).then(answered);
    const running = turns[0]?.give();
    await vi.advanceTimersByTimeAsync(1);
    dropCalls();
    await running;
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
    expect(answered).not.toHaveBeenCalled();
  });
});
