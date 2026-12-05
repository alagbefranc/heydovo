import { describe, expect, it, vi } from "vitest";

import { type TurnstileApi, type WidgetOptions, createTurnstile } from "../src/lib/turnstile";

function fakeApi(outcome: "ok" | "error" = "ok") {
  let options: WidgetOptions | undefined;
  let n = 0;
  const render = vi.fn((_el: HTMLElement, o: WidgetOptions) => {
    options = o;
    return "w1";
  });
  const execute = vi.fn(() => {
    n += 1;
    if (outcome === "ok") options?.callback(`token-${String(n)}`);
    else options?.["error-callback"]();
  });
  const reset = vi.fn();
  const api: TurnstileApi = { render, execute, reset };
  return { api, render, reset, options: () => options };
}

const container = {} as HTMLElement;

describe("createTurnstile", () => {
  it("renders one widget, executes it per call and gives a fresh token each time", async () => {
    const { api, render, reset, options } = fakeApi();
    const t = createTurnstile({
      siteKey: "1x00000000000000000000AA",
      container,
      load: () => Promise.resolve(api),
      locale: "fr",
    });
    expect(await t()).toBe("token-1");
    expect(await t()).toBe("token-2");
    expect(render).toHaveBeenCalledOnce();
    expect(reset).toHaveBeenCalledTimes(2);
    expect(options()?.sitekey).toBe("1x00000000000000000000AA");
    expect(options()?.execution).toBe("execute");
    expect(options()?.appearance).toBe("interaction-only");
    expect(options()?.language).toBe("fr");
  });

  it("rejects when the challenge fails, without a site key, or when the script cannot load", async () => {
    const { api } = fakeApi("error");
    const load = () => Promise.resolve(api);
    await expect(
      createTurnstile({ siteKey: "k", container, load, locale: "en" })(),
    ).rejects.toThrow();
    await expect(
      createTurnstile({ siteKey: "", container, load, locale: "en" })(),
    ).rejects.toThrow();
    await expect(
      createTurnstile({
        siteKey: "k",
        container,
        load: () => Promise.reject(new Error("blocked")),
        locale: "en",
      })(),
    ).rejects.toThrow();
  });

  it("gives up on a challenge that never answers, so the page can offer to try again", async () => {
    vi.useFakeTimers();
    try {
      const api: TurnstileApi = {
        render: () => "w1",
        execute: () => undefined,
        reset: () => undefined,
      };
      const solve = createTurnstile({
        siteKey: "k",
        container,
        load: () => Promise.resolve(api),
        locale: "en",
        timeoutMs: 1000,
      });
      const result = solve().then(
        () => "solved",
        () => "gave up",
      );
      await vi.advanceTimersByTimeAsync(1001);
      expect(await result).toBe("gave up");
    } finally {
      vi.useRealTimers();
    }
  });
});
