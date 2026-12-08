import { describe, expect, it } from "vitest";

import {
  FALLBACK_HTML_CSP,
  NON_HTML_CSP,
  PAGE_HEADERS,
  STATIC_SECURITY_HEADERS,
  TURNSTILE_ORIGIN,
  buildCsp,
  createNonce,
} from "../src/lib/security-headers";

const NONCE = "AAAAAAAAAAAAAAAAAAAAAA==";

function directives(csp: string): Map<string, string[]> {
  return new Map(
    csp.split(";").map((part) => {
      const [name = "", ...values] = part.trim().split(/\s+/);
      return [name, values];
    }),
  );
}

describe("the portal's CSP (docs/SECURITY.md, D-167)", () => {
  it("runs only scripts with this request's nonce, and what they load", () => {
    const d = directives(buildCsp({ nonce: NONCE }));
    expect(d.get("script-src")).toEqual([
      "'self'",
      `'nonce-${NONCE}'`,
      "'strict-dynamic'",
      TURNSTILE_ORIGIN,
    ]);
  });

  it("never allows inline styles, eval, a service worker, framing or a form post", () => {
    const csp = buildCsp({ nonce: NONCE });
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    const d = directives(csp);
    expect(d.get("style-src")).toEqual(["'self'"]);
    expect(d.get("worker-src")).toEqual(["'none'"]);
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
    expect(d.get("form-action")).toEqual(["'none'"]);
    expect(d.get("object-src")).toEqual(["'none'"]);
    expect(d.get("base-uri")).toEqual(["'none'"]);
  });

  it("talks only to its own origin and Turnstile; never to Supabase from the browser", () => {
    const d = directives(buildCsp({ nonce: NONCE }));
    expect(d.get("connect-src")).toEqual(["'self'", TURNSTILE_ORIGIN]);
    expect(d.get("frame-src")).toEqual([TURNSTILE_ORIGIN]);
    expect(d.get("img-src")).toEqual(["'self'", "data:"]);
    expect(buildCsp({ nonce: NONCE })).not.toContain("supabase");
  });

  it("refuses a nonce that is not base64 of at least 12 bytes", () => {
    expect(() => buildCsp({ nonce: "short" })).toThrow();
    expect(() => buildCsp({ nonce: "'; script-src *" })).toThrow();
  });

  it("makes a fresh 16-byte nonce each time", () => {
    const a = createNonce();
    expect(atob(a)).toHaveLength(16);
    expect(createNonce()).not.toBe(a);
  });

  it("keeps everything else shut: non-HTML answers and pages the middleware missed", () => {
    expect(NON_HTML_CSP).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(directives(FALLBACK_HTML_CSP).get("script-src")).toEqual(["'none'"]);
  });

  it("sends the static headers and never lets a page be stored or indexed", () => {
    expect(STATIC_SECURITY_HEADERS["X-Frame-Options"]).toBe("DENY");
    expect(STATIC_SECURITY_HEADERS["Referrer-Policy"]).toBe("no-referrer");
    expect(STATIC_SECURITY_HEADERS["Permissions-Policy"]).toContain("camera=()");
    expect(PAGE_HEADERS["Cache-Control"]).toBe("no-store, no-transform");
    expect(PAGE_HEADERS["X-Robots-Tag"]).toBe("noindex, nofollow");
  });
});
