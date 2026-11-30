import { describe, expect, it } from "vitest";

import { classifyResponse, createBreaker, ProviderUnavailableError } from "../src";

class Clock {
  at = 1_000_000;
  now = (): number => this.at;
}

const failing = (): Promise<never> => Promise.reject(new Error("boom"));
const ok = (): Promise<string> => Promise.resolve("ok");
const useFallback = { timeoutMs: 1_000, fallback: () => "fallback" } as const;

function breaker(clock: Clock, extra: Partial<Parameters<typeof createBreaker>[0]> = {}) {
  return createBreaker({ provider: "test", now: clock.now, random: () => 0, ...extra });
}

describe("circuit breaker", () => {
  it("opens after 5 failures in a row, then answers with the fallback without calling", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    for (let i = 0; i < 5; i++) expect(await b.call(failing, useFallback)).toBe("fallback");
    expect(b.state()).toBe("open");
    let called = false;
    await b.call(() => {
      called = true;
      return ok();
    }, useFallback);
    expect(called).toBe(false);
  });

  it("opens on a failure rate too", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    for (let i = 0; i < 10; i++) await b.call(i % 2 === 0 ? failing : ok, useFallback);
    expect(b.state()).toBe("open");
  });

  it("lets exactly one probe through when the open period ends; success closes it", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    for (let i = 0; i < 5; i++) await b.call(failing, useFallback);
    clock.at += 20_001;
    expect(b.state()).toBe("half-open");
    let release: (value: string) => void = () => undefined;
    const probe = b.call(() => new Promise<string>((resolve) => (release = resolve)), useFallback);
    expect(await b.call(ok, useFallback)).toBe("fallback");
    release("ok");
    expect(await probe).toBe("ok");
    expect(b.state()).toBe("closed");
  });

  it("reopens for twice as long when the probe fails, up to the maximum", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    for (let i = 0; i < 5; i++) await b.call(failing, useFallback);
    clock.at += 20_001;
    await b.call(failing, useFallback);
    expect(b.state()).toBe("open");
    clock.at += 39_000;
    expect(b.state()).toBe("open");
    clock.at += 2_000;
    expect(b.state()).toBe("half-open");
  });

  it("counts timeouts, and takes the fallback with the reason", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    const reasons: string[] = [];
    const result = await b.call(() => new Promise<string>(() => undefined), {
      timeoutMs: 5,
      fallback: (reason) => {
        reasons.push(reason);
        return "fallback";
      },
    });
    expect(result).toBe("fallback");
    expect(reasons).toEqual(["timeout"]);
  });

  it("fails closed when asked: no answer means an UNAVAILABLE error, never a guess", async () => {
    const clock = new Clock();
    const b = breaker(clock, { provider: "stripe" });
    await expect(b.call(failing, { timeoutMs: 1_000, fallback: "throw" })).rejects.toMatchObject({
      code: "UNAVAILABLE",
      provider: "stripe",
      reason: "failure",
    });
    await expect(b.call(failing, { timeoutMs: 1_000, fallback: "throw" })).rejects.toBeInstanceOf(
      ProviderUnavailableError,
    );
  });

  it("never retries: one call to the provider per call to the breaker", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    let calls = 0;
    await b.call(() => {
      calls++;
      return failing();
    }, useFallback);
    expect(calls).toBe(1);
  });

  it("reads HTTP answers: 5xx, 408 and 429 count; other 4xx do not; 401/403 alert without opening", async () => {
    expect(classifyResponse(new Response(null, { status: 503 }))).toBe("failure");
    expect(classifyResponse(new Response(null, { status: 408 }))).toBe("failure");
    expect(classifyResponse(new Response(null, { status: 404 }))).toBe("ok");
    expect(classifyResponse(new Response(null, { status: 401 }))).toBe("credentials");
    expect(
      classifyResponse(new Response(null, { status: 429, headers: { "retry-after": "30" } })),
    ).toEqual({ failure: true, retryAfterMs: 30_000 });

    const clock = new Clock();
    const alerts: string[] = [];
    const b = breaker(clock, { onCredentialsRejected: (provider) => alerts.push(provider) });
    for (let i = 0; i < 6; i++) {
      await b.call(() => Promise.resolve(new Response(null, { status: 401 })), {
        timeoutMs: 1_000,
        fallback: () => new Response(null, { status: 599 }),
      });
    }
    expect(alerts).toHaveLength(6);
    expect(b.state()).toBe("closed");
  });

  it("counts a 429 like any failure, and keeps the breaker open for its Retry-After once it trips", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    const rateLimited = () =>
      Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
    const options = { timeoutMs: 1_000, fallback: () => new Response(null, { status: 599 }) };
    await b.call(rateLimited, options);
    expect(b.state()).toBe("closed");
    for (let i = 0; i < 4; i++) await b.call(rateLimited, options);
    expect(b.state()).toBe("open");
    clock.at += 30_000;
    expect(b.state()).toBe("open");
    clock.at += 31_000;
    expect(b.state()).toBe("half-open");
  });

  it("takes the fallback while a feature flag switches the provider off", async () => {
    const clock = new Clock();
    let off = true;
    const b = breaker(clock, { forceOpen: () => off });
    expect(await b.call(ok, useFallback)).toBe("fallback");
    off = false;
    expect(await b.call(ok, useFallback)).toBe("ok");
  });

  it("lets a caller say an error is not the provider's fault", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    for (let i = 0; i < 6; i++) {
      await expect(b.call(failing, { ...useFallback, isFailure: () => false })).rejects.toThrow(
        "boom",
      );
    }
    expect(b.state()).toBe("closed");
  });

  it("counts each failure once when it fails closed: 5 failures open it, not 3", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    const states: string[] = [];
    for (let i = 0; i < 5; i++) {
      await b
        .call(() => Promise.resolve(new Response(null, { status: 500 })), {
          timeoutMs: 1_000,
          fallback: "throw",
        })
        .catch(() => undefined);
      states.push(b.state());
    }
    expect(states).toEqual(["closed", "closed", "closed", "closed", "open"]);
  });

  it("does not count a caller's own failing fallback against the provider", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    for (let i = 0; i < 4; i++) {
      await b
        .call(failing, {
          timeoutMs: 1_000,
          fallback: () => {
            throw new Error("fallback broke");
          },
        })
        .catch(() => undefined);
    }
    expect(b.state()).toBe("closed");
  });

  it("opens once for a burst of calls already in flight, not again and again", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    let fail: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (fail = resolve));
    const burst = Array.from({ length: 20 }, () =>
      b.call(() => gate.then(() => Promise.reject(new Error("500"))), useFallback),
    );
    fail();
    await Promise.all(burst);
    expect(b.state()).toBe("open");
    clock.at += 20_001;
    expect(b.state()).toBe("half-open");
  });

  it("does not let a call that started before it opened pass for the probe", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    let finishLate: (value: string) => void = () => undefined;
    const straggler = b.call(() => new Promise<string>((resolve) => (finishLate = resolve)), {
      timeoutMs: 60_000,
      fallback: () => "fallback",
    });
    for (let i = 0; i < 5; i++) await b.call(failing, useFallback);
    clock.at += 20_001;
    expect(b.state()).toBe("half-open");
    finishLate("ok");
    await straggler;
    expect(b.state()).toBe("half-open");
  });

  it("caps a provider's Retry-After at the maximum open time, and reads the date form", async () => {
    const clock = new Clock();
    const b = breaker(clock);
    for (let i = 0; i < 5; i++) {
      await b.call(
        () =>
          Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": "86400" } })),
        { timeoutMs: 1_000, fallback: () => new Response(null, { status: 599 }) },
      );
    }
    expect(b.state()).toBe("open");
    clock.at += 120_001;
    expect(b.state()).toBe("half-open");
    const inAMinute = new Date(Date.now() + 60_000).toUTCString();
    const verdict = classifyResponse(
      new Response(null, { status: 429, headers: { "retry-after": inAMinute } }),
    );
    expect(typeof verdict === "object" && verdict.retryAfterMs > 50_000).toBe(true);
  });
});
