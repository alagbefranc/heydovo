import { describe, expect, it, vi } from "vitest";

import {
  FALLBACK_HTML_CSP,
  NON_HTML_CSP,
  STATIC_SECURITY_HEADERS,
} from "../src/lib/security-headers";
import { isDisabledPath, secureResponse, secureWorker } from "../src/worker/secure-worker";

const PAGE_CSP = "default-src 'self'; script-src 'self' 'nonce-abc' 'strict-dynamic'";

function expectStatic(response: Response): void {
  for (const [name, value] of Object.entries(STATIC_SECURITY_HEADERS)) {
    expect(response.headers.get(name), name).toBe(value);
  }
}

describe("secureResponse", () => {
  it("adds the static headers and keeps the page's own CSP", async () => {
    const page = new Response("<!doctype html><p>hi</p>", {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PAGE_CSP },
    });
    const secured = secureResponse(page);
    expectStatic(secured);
    expect(secured.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
    expect(secured.status).toBe(200);
    expect(await secured.text()).toBe("<!doctype html><p>hi</p>");
  });

  it("gives a non-HTML response without a CSP the locked-down one", () => {
    const rsc = new Response("0:[]", { headers: { "Content-Type": "text/x-component" } });
    const secured = secureResponse(rsc);
    expectStatic(secured);
    expect(secured.headers.get("Content-Security-Policy")).toBe(NON_HTML_CSP);
  });

  it("gives an HTML response that missed the middleware a CSP that runs no script", () => {
    const html = new Response("<p>x</p>", { headers: { "Content-Type": "TEXT/HTML" } });
    expect(secureResponse(html).headers.get("Content-Security-Policy")).toBe(FALLBACK_HTML_CSP);
  });

  it("overrides weaker values set upstream", () => {
    const weak = new Response(null, {
      status: 304,
      headers: { "X-Frame-Options": "SAMEORIGIN", "Referrer-Policy": "unsafe-url" },
    });
    const secured = secureResponse(weak);
    expectStatic(secured);
    expect(secured.status).toBe(304);
  });

  it("keeps the status, status text and other headers", () => {
    const original = new Response("gone", {
      status: 410,
      statusText: "Gone",
      headers: { "Cache-Control": "no-store", "Content-Type": "text/plain" },
    });
    const secured = secureResponse(original);
    expect(secured.status).toBe(410);
    expect(secured.statusText).toBe("Gone");
    expect(secured.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("secureWorker", () => {
  it("secures every response from the wrapped Worker", async () => {
    const inner = {
      fetch: vi.fn(() =>
        Promise.resolve(new Response("{}", { headers: { "Content-Type": "application/json" } })),
      ),
    };
    const worker = secureWorker(inner);
    const response = await worker.fetch(new Request("https://www.heydovo.com/whatever"), {}, {});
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
      const response = await secureWorker(inner).fetch(
        new Request(`https://www.heydovo.com${path}`),
        {},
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
