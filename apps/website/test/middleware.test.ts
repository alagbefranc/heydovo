import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { STATIC_SECURITY_HEADERS } from "../src/lib/security-headers";
import { config, middleware } from "../src/middleware";

const ORIGIN = "http://127.0.0.1:8787";

function nonceOf(csp: string | null): string | undefined {
  return /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp ?? "")?.[1];
}

function run(path: string, headers: Record<string, string> = {}) {
  return middleware(new NextRequest(`${ORIGIN}${path}`, { headers }));
}

describe("middleware", () => {
  it.each([
    ["a page", "/", {}],
    ["the French page", "/fr", {}],
    ["a router prefetch", "/fr", { "next-router-prefetch": "1", rsc: "1" }],
    ["a browser prefetch", "/", { purpose: "prefetch" }],
    ["a public file", "/images/saturday-kitchen-264.webp", {}],
    ["a missing page", "/does-not-exist", {}],
  ])(
    "sets the page CSP with a fresh nonce and the static headers on %s",
    (_name, path, headers) => {
      const response = run(path, headers);
      const csp = response.headers.get("Content-Security-Policy");
      expect(nonceOf(csp)).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(csp).toContain("'strict-dynamic'");
      expect(csp).not.toContain("unsafe");
      for (const [name, value] of Object.entries(STATIC_SECURITY_HEADERS)) {
        expect(response.headers.get(name), name).toBe(value);
      }
    },
  );

  it("makes a different nonce for every request", () => {
    const nonces = new Set(
      Array.from({ length: 20 }, () => nonceOf(run("/").headers.get("Content-Security-Policy"))),
    );
    expect(nonces.size).toBe(20);
  });

  it("hands Next.js the same CSP on the request, so it puts the nonce on its scripts", () => {
    const response = run("/");
    expect(response.headers.get("x-middleware-request-content-security-policy")).toBe(
      response.headers.get("Content-Security-Policy"),
    );
    expect(response.headers.get("x-middleware-override-headers")).toContain(
      "content-security-policy",
    );
  });

  it("never takes a nonce or a CSP from the client", () => {
    const sent = "AAAAAAAAAAAAAAAAAAAAAA==";
    const response = run("/", {
      "x-nonce": sent,
      "content-security-policy": `script-src 'nonce-${sent}'`,
    });
    expect(response.headers.get("Content-Security-Policy")).not.toContain(sent);
    expect(response.headers.get("x-middleware-request-content-security-policy")).not.toContain(
      sent,
    );
  });
});

describe("middleware matcher", () => {
  const [source] = config.matcher;
  const matches = (path: string): boolean => new RegExp(`^${source ?? ""}$`).test(path);

  it("is the one pattern, with no prefetch exclusion", () => {
    expect(config.matcher).toEqual([
      "/((?!_next/static|_next/image|robots\\.txt$|sitemap\\.xml$|\\.well-known/|health$).*)",
    ]);
  });

  it.each([
    "/",
    "/fr",
    "/fr/terms",
    "/start",
    "/start?src=robots.txt",
    "/security",
    "/robots.txt-not",
    "/healthz",
    "/health/x",
    "/fr/health",
    "/images/a.webp",
    "/favicon.ico",
    "/_next/data/x.json",
  ])("runs on %s", (path) => {
    expect(matches(path)).toBe(true);
  });

  it.each([
    "/_next/static/chunks/a.js",
    "/_next/static/media/f.woff2",
    "/_next/image",
    "/robots.txt",
    "/sitemap.xml",
    "/.well-known/security.txt",
    "/health",
  ])(
    "skips %s (static files on Cloudflare; the optimizer is answered 404 by worker.ts; text files and /health take the non-HTML CSP there)",
    (path) => {
      expect(matches(path)).toBe(false);
    },
  );
});
