import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * The nonce only works if every page renders on request: a page prerendered at build time would
 * carry no nonce (or a stale one) and its scripts would be blocked. These tests fail if the root
 * layouts stop forcing dynamic rendering or RootDocument stops reading the request headers.
 */

const headersMock = vi.hoisted(() => vi.fn(() => Promise.resolve(new Headers())));
vi.mock("next/headers", () => ({ headers: headersMock }));
vi.mock("next/font/local", () => ({
  default: () => ({ className: "font", variable: "font-variable", style: {} }),
}));

describe("per-request rendering", () => {
  it("forces both root layouts to render on request", async () => {
    const english = await import("../src/app/(en)/layout");
    const french = await import("../src/app/(fr)/layout");
    expect(english.dynamic).toBe("force-dynamic");
    expect(french.dynamic).toBe("force-dynamic");
  });

  it("reads the request headers in RootDocument and themes <html> in its language", async () => {
    const { RootDocument } = await import("../src/components/RootDocument");
    headersMock.mockClear();
    const tree = await RootDocument({ lang: "fr-CA", children: <p>bonjour</p> });
    expect(headersMock).toHaveBeenCalledOnce();
    const html = renderToStaticMarkup(tree);
    expect(html).toMatch(/^<html lang="fr-CA"/);
    expect(html).toContain('data-astryx-theme="heydovo"');
    expect(html).not.toMatch(/\sstyle=/);
  });
});

describe("/health renders on request and says only that the website is up", () => {
  it("answers 200 with the JSON ops-monitor reads, never cached", async () => {
    const route = await import("../src/app/health/route");
    expect(route.dynamic).toBe("force-dynamic");
    const response = route.GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe('{"status":"ok","service":"website"}');
  });
});

describe("the text files render on request too", () => {
  it.each([
    "../src/app/robots.txt/route",
    "../src/app/sitemap.xml/route",
    "../src/app/.well-known/security.txt/route",
  ])("%s", async (path) => {
    const route = (await import(path)) as { dynamic: string; GET: () => Response };
    expect(route.dynamic).toBe("force-dynamic");
    const response = route.GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toMatch(
      /^(text\/plain|application\/xml); charset=utf-8$/,
    );
  });
});
