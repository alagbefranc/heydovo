import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TURNSTILE_SCRIPT } from "../src/lib/security-headers";
import {
  type TurnstileApi,
  TurnstileSilent,
  type WidgetOptions,
  createTurnstile,
  loadTurnstileScript,
} from "../src/lib/turnstile";

/** The page's own document, as far as a check needs it: it tells when the page is looked at again. */
let page: EventTarget;
beforeEach(() => {
  page = new EventTarget();
  vi.stubGlobal("document", page);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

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
  const remove = vi.fn();
  const api: TurnstileApi = { render, execute, remove };
  return { api, render, remove, options: () => options };
}

const container = { clientWidth: 350 } as HTMLElement;

describe("createTurnstile", () => {
  it("gives each call a widget of its own, gone once it ends, and a fresh token", async () => {
    const { api, render, remove, options } = fakeApi();
    const t = createTurnstile({
      siteKey: "1x00000000000000000000AA",
      container,
      load: () => Promise.resolve(api),
      locale: () => "fr",
    });
    expect(await t()).toBe("token-1");
    expect(remove).toHaveBeenCalledOnce();
    expect(await t()).toBe("token-2");
    expect(render).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(options()?.sitekey).toBe("1x00000000000000000000AA");
    expect(options()?.execution).toBe("execute");
    expect(options()?.appearance).toBe("interaction-only");
    expect(options()?.language).toBe("fr");
  });

  it("rejects when the challenge fails, without a site key, or when the script cannot load", async () => {
    const { api } = fakeApi("error");
    const load = () => Promise.resolve(api);
    await expect(
      createTurnstile({ siteKey: "k", container, load, locale: () => "en" })(),
    ).rejects.toThrow();
    await expect(
      createTurnstile({ siteKey: "", container, load, locale: () => "en" })(),
    ).rejects.toThrow();
    await expect(
      createTurnstile({
        siteKey: "k",
        container,
        load: () => Promise.reject(new Error("blocked")),
        locale: () => "en",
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

/** A phone that sleeps: its clock goes on and its timers stand still. */
const sleeps = (n: number): void => {
  vi.setSystemTime(Date.now() + n * 1000);
};

/** Someone looks at the page again. */
const looksAgain = async (): Promise<void> => {
  page.dispatchEvent(new Event("visibilitychange"));
  await seconds(0);
};

const NOT_TICKED = {
  error: expect.objectContaining({
    message: expect.stringMatching(/not ticked/) as unknown,
  }) as unknown,
};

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
      locale: () => "en",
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
    expect(at).toEqual(["w1", "w2"]);
    widgets[1]?.options.callback("two");
    await seconds(0);
    expect(second.now()).toEqual({ token: "two" });
  });
});

describe("a phone that slept while Cloudflare asked", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setUp(load?: () => Promise<void>) {
    const cloudflare = silentApi();
    const asked: boolean[] = [];
    const solve = createTurnstile({
      siteKey: "k",
      container,
      locale: () => "en",
      load: async () => {
        await load?.();
        return cloudflare.api;
      },
      onAsk: (yes) => {
        asked.push(yes);
      },
    });
    return { ...cloudflare, asked, solve };
  }

  it("sends nothing for a tick that comes an hour after the press", async () => {
    const { widgets, asked, solve } = setUp();
    const first = press(solve);
    await seconds(1);
    widgets[0]?.options["before-interactive-callback"]();
    sleeps(3600);
    widgets[0]?.options["after-interactive-callback"]();
    widgets[0]?.options.callback("an hour late");
    await seconds(0);
    expect(first.now()).toEqual(NOT_TICKED);
    expect(first.now()).not.toHaveProperty("error", expect.any(TurnstileSilent));
    expect(asked).toEqual([true, false]);
    expect(widgets[0]?.removed).toBe(true);
  });

  it("sends nothing for a token that comes unasked, an hour late", async () => {
    const { widgets, solve } = setUp();
    const first = press(solve);
    await seconds(1);
    sleeps(3600);
    widgets[0]?.options.callback("an hour late");
    await seconds(0);
    expect(first.now()).toEqual(NOT_TICKED);
  });

  it("leaves no dead box: looked at again past the limit, the check is over", async () => {
    const { widgets, asked, solve } = setUp();
    const first = press(solve);
    await seconds(1);
    widgets[0]?.options["before-interactive-callback"]();
    // Away for a moment (another app, a lock) and back in time: still theirs to tick.
    sleeps(60);
    await looksAgain();
    expect(first.now()).toBeUndefined();
    expect(widgets[0]?.removed).toBe(false);
    sleeps(30);
    await looksAgain();
    expect(first.now()).toEqual(NOT_TICKED);
    expect(asked).toEqual([true, false]);
    expect(widgets[0]?.removed).toBe(true);
    // The next press has its own time.
    const second = press(solve);
    await looksAgain();
    widgets[1]?.options.callback("fresh");
    await seconds(0);
    expect(second.now()).toEqual({ token: "fresh" });
  });

  it("starts no check when the script itself came an hour late", async () => {
    let comes = (): void => undefined;
    const { at, widgets, solve } = setUp(() => new Promise((resolve) => (comes = resolve)));
    const first = press(solve);
    await seconds(1);
    sleeps(3600);
    comes();
    await seconds(0);
    expect(first.now()).toEqual(NOT_TICKED);
    expect(at).toEqual([]);
    expect(widgets).toEqual([]);
  });

  it("lets go of a call that waited for its turn meanwhile, and only of such a one", async () => {
    const { widgets, at, solve } = setUp();
    const [first, second] = [press(solve), press(solve)];
    await seconds(1);
    widgets[0]?.options["before-interactive-callback"]();
    sleeps(3600);
    await looksAgain();
    expect(first.now()).toEqual(NOT_TICKED);
    // The second press is an hour old too: its call may hold a PIN.
    expect(second.now()).toEqual(NOT_TICKED);
    expect(at).toEqual(["w1"]);

    const [third, fourth] = [press(solve), press(solve)];
    await seconds(1);
    widgets[1]?.options["before-interactive-callback"]();
    await seconds(80);
    widgets[1]?.options.callback("three");
    await seconds(1);
    expect(third.now()).toEqual({ token: "three" });
    widgets[2]?.options.callback("four");
    await seconds(0);
    expect(fourth.now()).toEqual({ token: "four" });
  });
});

describe("each check has a widget of its own", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("so a token given twice answers no other check", async () => {
    const { api, widgets } = silentApi();
    const solve = createTurnstile({
      siteKey: "k",
      container,
      locale: () => "en",
      load: () => Promise.resolve(api),
    });
    const first = press(solve);
    await seconds(0);
    widgets[0]?.options.callback("one");
    // Said twice at once, again once the check is over, and again while the next one runs.
    widgets[0]?.options.callback("one");
    await seconds(0);
    expect(first.now()).toEqual({ token: "one" });
    widgets[0]?.options.callback("one");
    const second = press(solve);
    await seconds(1);
    widgets[0]?.options.callback("one");
    // Another token the first widget may still bring is nobody's either.
    widgets[0]?.options.callback("stray");
    await seconds(0);
    expect(second.now()).toBeUndefined();
    // Cloudflare's test keys give every check the same token, so it is not told by its value.
    widgets[1]?.options.callback("one");
    await seconds(0);
    expect(second.now()).toEqual({ token: "one" });
  });

  it("in the page's language as each check starts, never drawn anew while one waits", async () => {
    const { api, widgets } = silentApi();
    let locale: "en" | "fr" = "en";
    const solve = createTurnstile({
      siteKey: "k",
      container,
      locale: () => locale,
      load: () => Promise.resolve(api),
    });
    const first = press(solve);
    await seconds(1);
    widgets[0]?.options["before-interactive-callback"]();
    locale = "fr";
    await seconds(5);
    expect(widgets.map((w) => [w.options.language, w.removed])).toEqual([["en", false]]);
    widgets[0]?.options.callback("one");
    await seconds(0);
    expect(first.now()).toEqual({ token: "one" });
    const second = press(solve);
    await seconds(1);
    expect(widgets.map((w) => [w.options.language, w.removed])).toEqual([
      ["en", true],
      ["fr", false],
    ]);
    widgets[1]?.options.callback("two");
    await seconds(0);
    expect(second.now()).toEqual({ token: "two" });
  });

  it("small where the page is too narrow for the usual 300 px", async () => {
    const { api, widgets } = silentApi();
    const holder = { clientWidth: 280 };
    const solve = createTurnstile({
      siteKey: "k",
      container: holder as HTMLElement,
      locale: () => "en",
      load: () => Promise.resolve(api),
    });
    for (const [width, size] of [
      [280, "compact"],
      [299, "compact"],
      [300, "normal"],
      [440, "normal"],
      [155, "compact"],
    ] as const) {
      holder.clientWidth = width;
      const one = press(solve);
      await seconds(0);
      expect(widgets.at(-1)?.options.size).toBe(size);
      widgets.at(-1)?.options.callback("ok");
      await seconds(0);
      expect(one.now()).toEqual({ token: "ok" });
    }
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
  let browser: { turnstile?: TurnstileApi };

  beforeEach(() => {
    vi.useFakeTimers();
    scripts = [];
    browser = {};
    vi.stubGlobal("window", browser);
    Object.assign(page, {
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
    vi.useRealTimers();
  });

  const arrives = (n: number, api: TurnstileApi): void => {
    browser.turnstile = api;
    scripts[n]?.onload?.();
  };

  it("is given up on within 20 seconds when it never loads, and a fresh press fetches it again", async () => {
    const { api, widgets } = silentApi();
    const solve = createTurnstile({ siteKey: "k", container, locale: () => "en" });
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
    const first = press(createTurnstile({ siteKey: "k", container, locale: () => "en" }));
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
