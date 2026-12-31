import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TURNSTILE_SCRIPT } from "../src/lib/security-headers";
import {
  type TurnstileApi,
  TurnstileSilent,
  type WidgetOptions,
  createTurnstile,
  loadTurnstileScript,
} from "../src/lib/turnstile";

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
  const api: TurnstileApi = { render, execute, reset, remove: vi.fn() };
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
});

/**
 * Cloudflare's widget with its answers in the test's hands. Each render is one widget, with the
 * callbacks it was given; `at` says which widget each `execute` ran.
 */
function silentApi() {
  const widgets: { options: WidgetOptions; removed: boolean }[] = [];
  const at: string[] = [];
  const api: TurnstileApi = {
    render: (_el, options) => {
      widgets.push({ options, removed: false });
      return `w${String(widgets.length)}`;
    },
    execute: (id) => {
      at.push(id);
    },
    reset: () => undefined,
    remove: (id) => {
      const widget = widgets[Number(id.slice(1)) - 1];
      if (widget !== undefined) widget.removed = true;
    },
  };
  return { api, widgets, at };
}

type Outcome = { token: string } | { error: unknown };

/** What a press comes to, so a test can look before the time is up. */
function press(solve: () => Promise<string>): { now: () => Outcome | undefined } {
  let outcome: Outcome | undefined;
  solve().then(
    (token) => (outcome = { token }),
    (error: unknown) => (outcome = { error }),
  );
  return { now: () => outcome };
}

const seconds = (n: number): Promise<unknown> => vi.advanceTimersByTimeAsync(n * 1000);

describe("when Cloudflare asks the person, or never answers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setUp() {
    const cloudflare = silentApi();
    const asked: boolean[] = [];
    const solve = createTurnstile({
      siteKey: "k",
      container,
      locale: "en",
      load: () => Promise.resolve(cloudflare.api),
      onAsk: (yes) => {
        asked.push(yes);
      },
    });
    return { ...cloudflare, asked, solve };
  }

  it("says when the person is needed, and waits for the tick far longer than for silence", async () => {
    const { widgets, asked, solve } = setUp();
    const first = press(solve);
    await seconds(1);
    expect(asked).toEqual([]);
    widgets[0]?.options["before-interactive-callback"]();
    expect(asked).toEqual([true]);
    await seconds(85);
    expect(first.now()).toBeUndefined();
    // Cloudflare's own order: out of interactive mode, then the token.
    widgets[0]?.options["after-interactive-callback"]();
    expect(asked).toEqual([true, false]);
    widgets[0]?.options.callback("ticked");
    await seconds(0);
    expect(first.now()).toEqual({ token: "ticked" });
    expect(asked).toEqual([true, false]);
  });

  it("gives up on a box nobody ticks, says the asking is over, and does not blame a blocker", async () => {
    const { widgets, asked, solve } = setUp();
    const first = press(solve);
    await seconds(1);
    widgets[0]?.options["before-interactive-callback"]();
    await seconds(91);
    const outcome = first.now();
    expect(outcome).toHaveProperty("error");
    expect(outcome).not.toHaveProperty("error", expect.any(TurnstileSilent));
    expect(asked).toEqual([true, false]);
  });

  it("never takes longer in all than it always has: a PIN waits in its call meanwhile", async () => {
    const { widgets, asked, solve } = setUp();
    const first = press(solve);
    await seconds(15);
    widgets[0]?.options["before-interactive-callback"]();
    await seconds(74);
    expect(first.now()).toBeUndefined();
    // 90 seconds since the call was made, not since the box showed; a second box adds nothing.
    widgets[0]?.options["after-interactive-callback"]();
    widgets[0]?.options["before-interactive-callback"]();
    await seconds(2);
    expect(first.now()).toHaveProperty("error");
    expect(first.now()).not.toHaveProperty("error", expect.any(TurnstileSilent));
    expect(asked).toEqual([true, false, true, false]);
    expect(widgets[0]?.removed).toBe(true);
    // Its clock is not the next one's.
    const second = press(solve);
    await seconds(1);
    widgets[1]?.options["before-interactive-callback"]();
    await seconds(85);
    expect(second.now()).toBeUndefined();
    widgets[1]?.options.callback("fresh");
    await seconds(0);
    expect(second.now()).toEqual({ token: "fresh" });
  });

  it("gives up on silence within 20 seconds, and the next press starts a new widget", async () => {
    const { widgets, at, asked, solve } = setUp();
    const first = press(solve);
    await seconds(19);
    // A slow phone on a slow network still has its time.
    expect(first.now()).toBeUndefined();
    await seconds(2);
    expect(first.now()).toEqual({ error: expect.any(TurnstileSilent) as unknown });
    expect(widgets[0]?.removed).toBe(true);
    const second = press(solve);
    await seconds(1);
    expect(at).toEqual(["w1", "w2"]);
    // What the dead widget still says is nobody's.
    widgets[0]?.options["before-interactive-callback"]();
    widgets[0]?.options.callback("late");
    await seconds(0);
    expect(asked).toEqual([]);
    expect(second.now()).toBeUndefined();
    widgets[1]?.options.callback("fresh");
    await seconds(0);
    expect(second.now()).toEqual({ token: "fresh" });
  });

  it("goes back to the short wait once the box is ticked", async () => {
    const { widgets, solve } = setUp();
    const first = press(solve);
    await seconds(1);
    widgets[0]?.options["before-interactive-callback"]();
    await seconds(10);
    widgets[0]?.options["after-interactive-callback"]();
    await seconds(21);
    expect(first.now()).toEqual({ error: expect.any(TurnstileSilent) as unknown });
  });

  it("is refused at once in a browser Cloudflare does not support", async () => {
    const { widgets, solve } = setUp();
    const first = press(solve);
    await seconds(0);
    widgets[0]?.options["unsupported-callback"]();
    await seconds(0);
    expect(first.now()).toHaveProperty("error");
    expect(first.now()).not.toHaveProperty("error", expect.any(TurnstileSilent));
  });

  it("leaves nothing behind when Cloudflare's own code breaks, so the next press works", async () => {
    const { api, widgets, asked, solve } = setUp();
    vi.spyOn(api, "execute").mockImplementationOnce(() => {
      throw new Error("broken");
    });
    const first = press(solve);
    await seconds(0);
    expect(first.now()).toHaveProperty("error");
    await seconds(10);
    const second = press(solve);
    await seconds(1);
    widgets[1]?.options["before-interactive-callback"]();
    // Past the first one's 20 seconds: its clock must not end the second.
    await seconds(15);
    expect(second.now()).toBeUndefined();
    expect(asked).toEqual([true]);
    widgets[1]?.options.callback("fresh");
    await seconds(0);
    expect(second.now()).toEqual({ token: "fresh" });
  });

  it("runs one check at a time for two presses, each with its own token", async () => {
    const { widgets, at, solve } = setUp();
    const [first, second] = [press(solve), press(solve)];
    await seconds(1);
    expect(at).toEqual(["w1"]);
    widgets[0]?.options.callback("one");
    await seconds(1);
    expect(first.now()).toEqual({ token: "one" });
    expect(second.now()).toBeUndefined();
    expect(at).toEqual(["w1", "w1"]);
    widgets[0]?.options.callback("two");
    await seconds(0);
    expect(second.now()).toEqual({ token: "two" });
  });
});

describe("Cloudflare's script", () => {
  interface FakeScript {
    src?: string;
    onload?: () => void;
    onerror?: () => void;
    inPage: boolean;
    remove: () => void;
  }
  let scripts: FakeScript[];
  let page: { turnstile?: TurnstileApi };

  beforeEach(() => {
    vi.useFakeTimers();
    scripts = [];
    page = {};
    vi.stubGlobal("window", page);
    vi.stubGlobal("document", {
      createElement: (): FakeScript => {
        const script: FakeScript = {
          inPage: false,
          remove: () => {
            script.inPage = false;
          },
        };
        return script;
      },
      head: {
        appendChild: (script: FakeScript) => {
          script.inPage = true;
          scripts.push(script);
        },
      },
    });
  });

  afterEach(async () => {
    // Nothing kept from one test to the next: a script still on its way is given up on.
    await vi.runAllTimersAsync();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const arrives = (n: number, api: TurnstileApi): void => {
    page.turnstile = api;
    scripts[n]?.onload?.();
  };

  it("is given up on within 20 seconds when it never loads, and a fresh press fetches it again", async () => {
    const { api, widgets } = silentApi();
    const solve = createTurnstile({ siteKey: "k", container, locale: "en" });
    const first = press(solve);
    await seconds(19);
    expect(first.now()).toBeUndefined();
    await seconds(2);
    expect(first.now()).toEqual({ error: expect.any(TurnstileSilent) as unknown });
    expect(scripts.map((script) => script.inPage)).toEqual([false]);

    const second = press(solve);
    await seconds(1);
    expect(scripts.map((script) => script.inPage)).toEqual([false, true]);
    // A browser joins a second request for the very same address to the one that still hangs.
    expect(scripts[0]?.src).toBe(TURNSTILE_SCRIPT);
    expect(scripts[1]?.src).not.toBe(TURNSTILE_SCRIPT);
    expect(scripts[1]?.src?.startsWith(`${TURNSTILE_SCRIPT}&`)).toBe(true);
    arrives(1, api);
    await seconds(1);
    widgets[0]?.options.callback("fresh");
    await seconds(0);
    expect(second.now()).toEqual({ token: "fresh" });
  });

  it("has its own wait, so a slow one leaves the check its whole time", async () => {
    const { api, widgets } = silentApi();
    const first = press(createTurnstile({ siteKey: "k", container, locale: "en" }));
    await seconds(15);
    arrives(0, api);
    await seconds(15);
    expect(first.now()).toBeUndefined();
    widgets[0]?.options.callback("slow");
    await seconds(0);
    expect(first.now()).toEqual({ token: "slow" });
  });

  it.each([
    ["refused (a content blocker)", (script: FakeScript | undefined) => script?.onerror?.()],
    ["loaded but never started", (script: FakeScript | undefined) => script?.onload?.()],
  ])("is fetched again after it was %s", async (_name, fail) => {
    const { api } = silentApi();
    const first = press(loadTurnstileScript as unknown as () => Promise<string>);
    fail(scripts[0]);
    await seconds(0);
    expect(first.now()).toEqual({ error: expect.any(TurnstileSilent) as unknown });
    const second = loadTurnstileScript();
    expect(scripts).toHaveLength(2);
    arrives(1, api);
    expect(await second).toBe(api);
  });

  it("is used as soon as any try brings it, also one that was given up on", async () => {
    const { api } = silentApi();
    const first = press(loadTurnstileScript as unknown as () => Promise<string>);
    await seconds(21);
    expect(first.now()).toHaveProperty("error");
    // Pressed again, the slow script comes after all while the second one is still on its way.
    const second = press(loadTurnstileScript as unknown as () => Promise<string>);
    await seconds(3);
    expect(second.now()).toBeUndefined();
    arrives(0, api);
    await seconds(0);
    expect(second.now()).toEqual({ token: api });
    // The second one, coming later still, changes nothing.
    arrives(1, api);
    expect(await loadTurnstileScript()).toBe(api);
    expect(scripts).toHaveLength(2);
  });

  it("that fails after it was given up on ends no later try, and is not counted twice", async () => {
    const first = press(loadTurnstileScript as unknown as () => Promise<string>);
    await seconds(21);
    expect(first.now()).toHaveProperty("error");
    const second = press(loadTurnstileScript as unknown as () => Promise<string>);
    scripts[0]?.onerror?.();
    scripts[0]?.onload?.();
    await seconds(0);
    expect(second.now()).toBeUndefined();
    const tryOf = (n: number): number =>
      Number(new URL(scripts[n]?.src ?? "").searchParams.get("try"));
    scripts[1]?.onerror?.();
    await seconds(0);
    expect(second.now()).toHaveProperty("error");
    void loadTurnstileScript().catch(() => undefined);
    expect(tryOf(2)).toBe(tryOf(1) + 1);
  });

  it("is not fetched twice when it arrives after it was given up on", async () => {
    const { api } = silentApi();
    const first = press(loadTurnstileScript as unknown as () => Promise<string>);
    await seconds(21);
    expect(first.now()).toHaveProperty("error");
    arrives(0, api);
    expect(await loadTurnstileScript()).toBe(api);
    expect(scripts).toHaveLength(1);
  });
});
