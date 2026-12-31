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
/** Its window. */
let around: EventTarget;
beforeEach(() => {
  page = new EventTarget();
  around = new EventTarget();
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", around);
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

const container = { clientWidth: 342 } as HTMLElement;

describe("createTurnstile", () => {
  it("gives each call a widget of its own, gone once it ends, and a fresh token", async () => {
    const { api, render, remove, options } = fakeApi();
    const t = createTurnstile({
      siteKey: "1x00000000000000000000AA",
      container,
      load: () => Promise.resolve(api),
      locale: "fr",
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

  it("asks for Cloudflare's small box where its usual one does not fit", async () => {
    // 272 px: the sign-in column of a 320 px phone.
    for (const [clientWidth, size] of [
      [272, "compact"],
      [299, "compact"],
      [300, "normal"],
      [342, "normal"],
    ] as const) {
      const { api, options } = fakeApi();
      const load = () => Promise.resolve(api);
      const narrow = { clientWidth } as HTMLElement;
      await createTurnstile({ siteKey: "k", container: narrow, load, locale: "en" })();
      expect(options()?.size).toBe(size);
    }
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

  it("gives the whole 90 seconds from the box, however long the check took to ask", async () => {
    const { widgets, solve } = setUp();
    const first = press(solve);
    await seconds(19);
    widgets[0]?.options["before-interactive-callback"]();
    await seconds(89);
    expect(first.now()).toBeUndefined();
    widgets[0]?.options["after-interactive-callback"]();
    widgets[0]?.options.callback("ticked");
    await seconds(0);
    expect(first.now()).toEqual({ token: "ticked" });
  });
});

describe("a phone that slept while the check was on its way", () => {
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
      locale: "en",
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
    // Cloudflare's own order for a tick: the asking over, then the token.
    widgets[0]?.options["after-interactive-callback"]();
    widgets[0]?.options.callback("an hour late");
    await seconds(0);
    expect(first.now()).toEqual(NOT_TICKED);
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

  it("shows no box for a press an hour old", async () => {
    const { widgets, asked, solve } = setUp();
    const first = press(solve);
    await seconds(1);
    sleeps(3600);
    widgets[0]?.options["before-interactive-callback"]();
    await seconds(0);
    expect(first.now()).toEqual(NOT_TICKED);
    expect(asked).toEqual([]);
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

  it("counts the sleep: back in time, only what is left of the 90 seconds is left", async () => {
    const { widgets, asked, solve } = setUp();
    const first = press(solve);
    await seconds(1);
    widgets[0]?.options["before-interactive-callback"]();
    sleeps(60);
    await looksAgain();
    await seconds(29);
    expect(first.now()).toBeUndefined();
    await seconds(2);
    expect(first.now()).toEqual(NOT_TICKED);
    expect(asked).toEqual([true, false]);
  });

  it.each(["focus", "pageshow"])("sees it too when the page only says %s", async (says) => {
    const { widgets, asked, solve } = setUp();
    const first = press(solve);
    await seconds(1);
    widgets[0]?.options["before-interactive-callback"]();
    sleeps(3600);
    around.dispatchEvent(new Event(says));
    await seconds(0);
    expect(first.now()).toEqual(NOT_TICKED);
    expect(asked).toEqual([true, false]);
  });

  it("does not take the sleep for a content blocker", async () => {
    const { solve } = setUp();
    const first = press(solve);
    await seconds(5);
    sleeps(3600);
    // Awake again, the timer that stood still goes on before anything says the page is back.
    await seconds(15);
    expect(first.now()).toEqual(NOT_TICKED);
  });

  it("waits no longer for a clock that is put back", async () => {
    const { solve } = setUp();
    const first = press(solve);
    await seconds(5);
    sleeps(-3600);
    await looksAgain();
    await seconds(21);
    expect(first.now()).toEqual({ error: expect.any(TurnstileSilent) as unknown });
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

  it("lets go of a press that waited for its turn meanwhile, and only of such a one", async () => {
    const { widgets, at, solve } = setUp();
    const [first, second] = [press(solve), press(solve)];
    await seconds(1);
    widgets[0]?.options["before-interactive-callback"]();
    sleeps(3600);
    await looksAgain();
    expect(first.now()).toEqual(NOT_TICKED);
    expect(second.now()).toEqual(NOT_TICKED);
    expect(at).toEqual(["w1"]);

    // The longest wait there is without a sleep: the one before takes its whole time.
    const [third, fourth] = [press(solve), press(solve)];
    await seconds(19);
    widgets[1]?.options["before-interactive-callback"]();
    await seconds(89);
    widgets[1]?.options.callback("three");
    await seconds(1);
    expect(third.now()).toEqual({ token: "three" });
    widgets[2]?.options.callback("four");
    await seconds(0);
    expect(fourth.now()).toEqual({ token: "four" });
  });
});

describe("a check that does not end as it should", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** What the page still hears, by name; empty once nothing of a check is left. */
  function setUp(signal?: AbortSignal) {
    const heard: string[] = [];
    for (const target of [page, around]) {
      vi.spyOn(target, "addEventListener").mockImplementation((type) => void heard.push(type));
      vi.spyOn(target, "removeEventListener").mockImplementation((type) => {
        heard.splice(heard.indexOf(type), 1);
      });
    }
    const cloudflare = silentApi();
    const asked: boolean[] = [];
    const solve = createTurnstile({
      ...{ siteKey: "k", container, locale: "en", ...(signal === undefined ? {} : { signal }) },
      load: () => Promise.resolve(cloudflare.api),
      onAsk: (yes) => {
        asked.push(yes);
      },
    });
    return { ...cloudflare, asked, heard, solve };
  }

  it("leaves nothing listening to the page, however it ends", async () => {
    const { api, widgets, heard, solve } = setUp();
    const ends: ((o: WidgetOptions | undefined) => unknown)[] = [
      (o) => o?.callback("one"),
      (o) => o?.["error-callback"](),
      (o) => o?.["expired-callback"](),
      (o) => o?.["timeout-callback"](),
      () => seconds(21),
    ];
    for (const [i, end] of ends.entries()) {
      const one = press(solve);
      await seconds(1);
      expect(new Set(heard)).toEqual(new Set(["focus", "pageshow", "visibilitychange"]));
      await end(widgets[i]?.options);
      await seconds(0);
      expect(one.now()).toBeDefined();
      expect(heard).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    }
    // Cloudflare's own code breaks as the box is drawn, or draws none.
    for (const broken of [
      () => {
        throw new Error("broken");
      },
      () => undefined,
    ]) {
      vi.spyOn(api, "render").mockImplementationOnce(broken);
      const one = press(solve);
      await seconds(0);
      expect(one.now()).toHaveProperty("error");
      expect(heard).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it("keeps the token when Cloudflare's box does not go away as asked", async () => {
    const { api, widgets, solve } = setUp();
    vi.spyOn(api, "remove").mockImplementationOnce(() => {
      throw new Error("broken");
    });
    const first = press(solve);
    await seconds(1);
    widgets[0]?.options.callback("one");
    await seconds(0);
    expect(first.now()).toEqual({ token: "one" });
  });

  it.each(["timeout-callback", "expired-callback", "error-callback"] as const)(
    "ends the asking when a box that waits says %s",
    async (says) => {
      const { widgets, asked, solve } = setUp();
      const first = press(solve);
      await seconds(1);
      widgets[0]?.options["before-interactive-callback"]();
      widgets[0]?.options[says]();
      await seconds(0);
      expect(first.now()).toHaveProperty("error");
      expect(asked).toEqual([true, false]);
      expect(widgets[0]?.removed).toBe(true);
    },
  );

  it("asks again as Cloudflare does after a tick it refused, but not without end", async () => {
    const { widgets, asked, solve } = setUp();
    const first = press(solve);
    await seconds(1);
    const asks = (): void => widgets[0]?.options["before-interactive-callback"]();
    const ticked = (): void => widgets[0]?.options["after-interactive-callback"]();
    asks();
    await seconds(80);
    ticked();
    asks();
    // 150 seconds in all: the script's 20, the answer's 20, the person's 90 and the token's 20.
    await seconds(68);
    expect(first.now()).toBeUndefined();
    await seconds(2);
    expect(first.now()).toEqual(NOT_TICKED);
    expect(asked).toEqual([true, false, true, false]);
  });

  it("is over when the person leaves the form, and says nothing to it any more", async () => {
    const left = new AbortController();
    const { widgets, at, asked, heard, solve } = setUp(left.signal);
    const [first, second] = [press(solve), press(solve)];
    await seconds(1);
    widgets[0]?.options["before-interactive-callback"]();
    left.abort();
    await seconds(0);
    expect(first.now()).toHaveProperty("error");
    expect(second.now()).toHaveProperty("error");
    expect(widgets[0]?.removed).toBe(true);
    expect(at).toEqual(["w1"]);
    expect(heard).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(asked).toEqual([true, false]);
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
    const load = () => Promise.resolve(api);
    const solve = createTurnstile({ siteKey: "k", container, locale: "en", load });
    const first = press(solve);
    await seconds(0);
    widgets[0]?.options.callback("one");
    await seconds(0);
    expect(first.now()).toEqual({ token: "one" });
    const second = press(solve);
    await seconds(1);
    // The first widget says it again, and says another, while the second one runs.
    widgets[0]?.options.callback("one");
    widgets[0]?.options.callback("stray");
    widgets[0]?.options["error-callback"]();
    await seconds(0);
    expect(second.now()).toBeUndefined();
    // Cloudflare's test keys give every check the same token, so it is not told by its value.
    widgets[1]?.options.callback("one");
    await seconds(0);
    expect(second.now()).toEqual({ token: "one" });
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
  let site: EventTarget & { turnstile?: TurnstileApi };

  beforeEach(() => {
    vi.useFakeTimers();
    scripts = [];
    site = new EventTarget();
    vi.stubGlobal("window", site);
    vi.stubGlobal("document", {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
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
    site.turnstile = api;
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
