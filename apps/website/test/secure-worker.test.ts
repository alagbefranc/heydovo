import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FALLBACK_HTML_CSP,
  NON_HTML_CSP,
  STATIC_SECURITY_HEADERS,
} from "../src/lib/security-headers";
import { checkBuildStamp } from "../src/worker/build-stamp";
import {
  type WebsiteEnv,
  isDisabledPath,
  secureResponse,
  secureWorker,
} from "../src/worker/secure-worker";

const PAGE_CSP = "default-src 'self'; script-src 'self' 'nonce-abc' 'strict-dynamic'";

function expectStatic(response: Response): void {
  for (const [name, value] of Object.entries(STATIC_SECURITY_HEADERS)) {
    expect(response.headers.get(name), name).toBe(value);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("secureResponse", () => {
  it("adds the static headers and keeps the page's own CSP", async () => {
    const page = new Response("<!doctype html><p>hi</p>", {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP },
    });
    const secured = secureResponse(page, "production");
    expectStatic(secured);
    expect(secured.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    expect(secured.status).toBe(200);
    expect(await secured.text()).toBe("<!doctype html><p>hi</p>");
  });

  it("gives a non-HTML response without a CSP the locked-down one", () => {
    const rsc = new Response("0:[]", { headers: { "Content-Type": "text/x-component" } });
    const secured = secureResponse(rsc, "production");
    expectStatic(secured);
    expect(secured.headers.get("Content-Security-Policy")).toBe(NON_HTML_CSP);
  });

  it("gives an HTML response that missed the middleware a CSP that runs no script", () => {
    const html = new Response("<p>x</p>", { headers: { "Content-Type": "TEXT/HTML" } });
    expect(secureResponse(html, "production").headers.get("Content-Security-Policy")).toBe(
      FALLBACK_HTML_CSP,
    );
  });

  it("overrides weaker values set upstream", () => {
    const weak = new Response(null, {
      status: 304,
      headers: { "X-Frame-Options": "SAMEORIGIN", "Referrer-Policy": "unsafe-url" },
    });
    const secured = secureResponse(weak, "production");
    expectStatic(secured);
    expect(secured.status).toBe(304);
  });

  it("keeps the status, status text and other headers", () => {
    const original = new Response("gone", {
      status: 410,
      statusText: "Gone",
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain" },
    });
    const secured = secureResponse(original, "production");
    expect(secured.status).toBe(410);
    expect(secured.statusText).toBe("Gone");
    expect(secured.headers.get("Cache-Control")).toBe("no-store");
  });

  it("keeps staging and local out of search engines on every response; production is indexable", () => {
    const html = (): Response =>
      new Response("<p>x</p>", { headers: { "Content-Type": "text/html" } });
    expect(secureResponse(html(), "staging").headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(secureResponse(html(), "local").headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(secureResponse(html(), "production").headers.get("X-Robots-Tag")).toBeNull();
    // An upstream header never makes staging indexable.
    const upstream = new Response("x", { headers: { "X-Robots-Tag": "all" } });
    expect(secureResponse(upstream, "staging").headers.get("X-Robots-Tag")).toBe(
      "noindex, nofollow",
    );
  });
});

describe("secureWorker", () => {
  const local: WebsiteEnv = { ENVIRONMENT: "local" };

  it("secures every response from the wrapped Worker", async () => {
    const inner = {
      fetch: vi.fn(() =>
        Promise.resolve(new Response("{}", { headers: { "Content-Type": "application/json" } })),
      ),
    };
    const worker = secureWorker(inner, { buildEnvironment: "local" });
    const response = await worker.fetch(new Request("https://www.heydovo.com/whatever"), local, {});
    expect(inner.fetch).toHaveBeenCalledOnce();
    expectStatic(response);
    expect(response.headers.get("Content-Security-Policy")).toBe(NON_HTML_CSP);
  });

  it.each([
    "/_next/image?url=%2Fimages%2Fa.webp&w=640&q=75",
    "/_next/image/",
    "/cdn-cgi/image/width=640/images/a.webp",
  ])(
    "answers the unused image optimizer %s with a secured 404, without calling Next",
    async (path) => {
      const inner = { fetch: vi.fn(() => Promise.resolve(new Response("should not run"))) };
      const response = await secureWorker(inner, { buildEnvironment: "local" }).fetch(
        new Request(`https://www.heydovo.com${path}`),
        local,
        {},
      );
      expect(response.status).toBe(404);
      expect(inner.fetch).not.toHaveBeenCalled();
      expectStatic(response);
      expect(response.headers.get("Content-Security-Policy")).toBe(NON_HTML_CSP);
    },
  );

  it("disables only those paths", () => {
    expect(isDisabledPath("/_next/image")).toBe(true);
    expect(isDisabledPath("/_next/images")).toBe(false);
    expect(isDisabledPath("/images/a.webp")).toBe(false);
    expect(isDisabledPath("/")).toBe(false);
  });
});

describe("the build stamp", () => {
  it("passes only when the runtime ENVIRONMENT is the build's own", () => {
    expect(checkBuildStamp("staging", "staging")).toEqual({ ok: true, environment: "staging" });
    expect(checkBuildStamp("production", "production")).toEqual({
      ok: true,
      environment: "production",
    });
    expect(checkBuildStamp("staging", "production")).toEqual({
      ok: false,
      built: "staging",
      runtime: "production",
    });
    expect(checkBuildStamp("production", undefined)).toEqual({
      ok: false,
      built: "production",
      runtime: "(missing)",
    });
    expect(checkBuildStamp(undefined, "local").ok).toBe(false);
    // A value that is no environment never matches, even when both sides agree, and is never logged.
    expect(checkBuildStamp("prod", "prod")).toEqual({
      ok: false,
      built: "(not a build environment)",
      runtime: "(not a build environment)",
    });
  });

  it.each([
    ["staging", "production"],
    ["production", "staging"],
    ["local", "production"],
    ["production", undefined],
    [undefined, "production"],
  ])(
    "a %s build with runtime ENVIRONMENT=%s refuses every request: a plain 500, logged, Next never runs",
    async (built, runtime) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const inner = { fetch: vi.fn(() => Promise.resolve(new Response("the site"))) };
      const worker = secureWorker(inner, { buildEnvironment: built });
      const response = await worker.fetch(
        new Request("https://www.heydovo.com/"),
        { ENVIRONMENT: runtime },
        {},
      );
      expect(response.status).toBe(500);
      expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
      expectStatic(response);
      const body = await response.text();
      expect(body).toMatch(/unavailable/);
      expect(body).not.toMatch(/staging|production|local/);
      expect(inner.fetch).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledOnce();
      const logged = JSON.parse(String(errors.mock.calls[0]?.[0])) as Record<string, string>;
      expect(logged["event"]).toBe("build_stamp_mismatch");
      expect(logged["built"]).toBe(built ?? "(missing)");
      expect(logged["runtime"]).toBe(runtime ?? "(missing)");
    },
  );

  it("serves when they match, with noindex outside production", async () => {
    const inner = {
      fetch: vi.fn(() =>
        Promise.resolve(new Response("<p>x</p>", { headers: { "Content-Type": "text/html" } })),
      ),
    };
    const staging = await secureWorker(inner, { buildEnvironment: "staging" }).fetch(
      new Request("https://www-staging.heydovo.com/"),
      { ENVIRONMENT: "staging" },
      {},
    );
    expect(staging.status).toBe(200);
    expect(staging.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    const production = await secureWorker(inner, { buildEnvironment: "production" }).fetch(
      new Request("https://www.heydovo.com/"),
      { ENVIRONMENT: "production" },
      {},
    );
    expect(production.status).toBe(200);
    expect(production.headers.get("X-Robots-Tag")).toBeNull();
  });
});

describe("/start is never shared by a cache", () => {
  it("answers private, no-store and varies on the headers that chose the layout", async () => {
    const inner = {
      fetch: vi.fn(() =>
        Promise.resolve(
          new Response("<p>start</p>", {
            headers: {
              "Content-Type": "text/html",
              "Cache-Control": "public, max-age=600",
              Vary: "rsc, next-router-state-tree",
            },
          }),
        ),
      ),
    };
    const worker = secureWorker(inner, { buildEnvironment: "local" });
    for (const path of ["/start?src=nav", "/fr/start", "/stop", "/fr/stop"]) {
      const response = await worker.fetch(
        new Request(`https://www.heydovo.com${path}`),
        { ENVIRONMENT: "local" },
        {},
      );
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("Vary")).toBe(
        "rsc, next-router-state-tree, User-Agent, Sec-CH-UA-Mobile, Sec-CH-UA-Platform",
      );
    }
    const home = await worker.fetch(
      new Request("https://www.heydovo.com/"),
      { ENVIRONMENT: "local" },
      {},
    );
    expect(home.headers.get("Cache-Control")).toBe("public, max-age=600");
    expect(home.headers.get("Vary")).toBe("rsc, next-router-state-tree");
  });

  it("does not repeat a Vary name already there", () => {
    const response = secureResponse(
      new Response("x", { headers: { Vary: "user-agent" } }),
      "production",
      { devicePage: true },
    );
    expect(response.headers.get("Vary")).toBe("user-agent, Sec-CH-UA-Mobile, Sec-CH-UA-Platform");
  });
});

describe("counting /start opens", () => {
  const html = (): Promise<Response> =>
    Promise.resolve(
      new Response("<p>start</p>", { headers: { "Content-Type": "text/html; charset=utf-8" } }),
    );
  const IPHONE =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

  it("writes one data point per /start view: src as a blob, the device type as the index", async () => {
    const writeDataPoint = vi.fn();
    const worker = secureWorker({ fetch: vi.fn(html) }, { buildEnvironment: "local" });
    await worker.fetch(
      new Request("https://www.heydovo.com/start?src=poster_7&ch=wa", {
        headers: { "User-Agent": IPHONE, "CF-Connecting-IP": "203.0.113.9" },
      }),
      { ENVIRONMENT: "local", START_EVENTS: { writeDataPoint } },
      {},
    );
    expect(writeDataPoint).toHaveBeenCalledOnce();
    expect(writeDataPoint).toHaveBeenCalledWith({
      blobs: ["poster_7", "ios", "en", "wa"],
      doubles: [1],
      indexes: ["ios"],
    });
    const written = JSON.stringify(writeDataPoint.mock.calls);
    expect(written).not.toContain("203.0.113.9");
    expect(written).not.toContain("Mozilla");
  });

  it("drops an invalid src and counts it as no tag", async () => {
    const writeDataPoint = vi.fn();
    const worker = secureWorker({ fetch: vi.fn(html) }, { buildEnvironment: "local" });
    await worker.fetch(
      new Request("https://www.heydovo.com/fr/start?src=%3Cscript%3E"),
      { ENVIRONMENT: "local", START_EVENTS: { writeDataPoint } },
      {},
    );
    expect(writeDataPoint).toHaveBeenCalledWith({
      blobs: ["", "desktop", "fr", ""],
      doubles: [1],
      indexes: ["desktop"],
    });
  });

  it.each(["4165550123", "call-6475551234", "a1234567"])(
    "drops a phone-like src (%s: seven digits or more in a row)",
    async (src) => {
      const writeDataPoint = vi.fn();
      const worker = secureWorker({ fetch: vi.fn(html) }, { buildEnvironment: "local" });
      await worker.fetch(
        new Request(`https://www.heydovo.com/start?src=${src}`, {
          headers: { "User-Agent": IPHONE },
        }),
        { ENVIRONMENT: "local", START_EVENTS: { writeDataPoint } },
        {},
      );
      expect(writeDataPoint).toHaveBeenCalledWith({
        blobs: ["", "ios", "en", ""],
        doubles: [1],
        indexes: ["ios"],
      });
      expect(JSON.stringify(writeDataPoint.mock.calls)).not.toMatch(/\d{7}/);
    },
  );

  it("indexes only on the four device types, never on the tag", async () => {
    const indexes = new Set<string>();
    const writeDataPoint = vi.fn((event: { indexes?: string[] }) => {
      for (const i of event.indexes ?? []) indexes.add(i);
    });
    const worker = secureWorker({ fetch: vi.fn(html) }, { buildEnvironment: "local" });
    for (const src of ["poster", "flyer-2", "shop_mama", "nav"]) {
      await worker.fetch(
        new Request(`https://www.heydovo.com/start?src=${src}`),
        { ENVIRONMENT: "local", START_EVENTS: { writeDataPoint } },
        {},
      );
    }
    expect([...indexes]).toEqual(["desktop"]);
  });

  it.each([
    ["another page", "https://www.heydovo.com/", {}],
    ["a router prefetch", "https://www.heydovo.com/start?src=nav", { RSC: "1" }],
    ...[
      "Googlebot/2.1 (+http://www.google.com/bot.html)",
      "facebookexternalhit/1.1",
      "WhatsApp/2.24.1 A",
      "Slackbot-LinkExpanding 1.0",
      "TelegramBot (like TwitterBot)",
      "Mozilla/5.0 (compatible; Discordbot/2.0)",
      "SomeCrawler/1.0",
      "Mozilla/5.0 LinkPreview",
    ].map((ua): [string, string, Record<string, string>] => [
      `a bot or link previewer (${ua})`,
      "https://www.heydovo.com/start?src=poster",
      { "User-Agent": ua },
    ]),
  ])("counts nothing for %s", async (_name, url, headers) => {
    const writeDataPoint = vi.fn();
    const worker = secureWorker({ fetch: vi.fn(html) }, { buildEnvironment: "local" });
    await worker.fetch(
      new Request(url, { headers }),
      { ENVIRONMENT: "local", START_EVENTS: { writeDataPoint } },
      {},
    );
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it.each([
    "Mozilla/5.0 (Linux; Android 13; CUBOT KINGKONG 9 Build/TP1A) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36 Edg/120 PreviewBuild",
  ])("counts a person whose browser name only contains 'bot' or 'preview' (%s)", async (ua) => {
    const writeDataPoint = vi.fn();
    const worker = secureWorker({ fetch: vi.fn(html) }, { buildEnvironment: "local" });
    await worker.fetch(
      new Request("https://www.heydovo.com/start?src=poster", { headers: { "User-Agent": ua } }),
      { ENVIRONMENT: "local", START_EVENTS: { writeDataPoint } },
      {},
    );
    expect(writeDataPoint).toHaveBeenCalledOnce();
  });

  it("serves the page when the binding is missing or the write fails", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const worker = secureWorker({ fetch: vi.fn(html) }, { buildEnvironment: "local" });
    const without = await worker.fetch(
      new Request("https://www.heydovo.com/start?src=nav"),
      { ENVIRONMENT: "local" },
      {},
    );
    expect(without.status).toBe(200);
    const failing = await worker.fetch(
      new Request("https://www.heydovo.com/start?src=nav"),
      {
        ENVIRONMENT: "local",
        START_EVENTS: {
          writeDataPoint: () => {
            throw new Error("quota");
          },
        },
      },
      {},
    );
    expect(failing.status).toBe(200);
    expect(await failing.text()).toBe("<p>start</p>");
    expect(errors).toHaveBeenCalledWith(JSON.stringify({ event: "start_event_not_recorded" }));
  });
});
