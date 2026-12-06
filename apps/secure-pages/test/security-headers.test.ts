import { describe, expect, it } from "vitest";

import {
  NON_HTML_CSP,
  PAGE_HEADERS,
  STATIC_SECURITY_HEADERS,
  STRIPE_API,
  STRIPE_FRAMES,
  STRIPE_JS,
  STRIPE_SCRIPT,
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

describe("buildCsp", () => {
  const csp = directives(buildCsp({ nonce: NONCE }));

  it("runs scripts only under the request's nonce, plus Turnstile and Stripe.js (D-152)", () => {
    expect(csp.get("script-src")).toEqual([
      "'self'",
      `'nonce-${NONCE}'`,
      "'strict-dynamic'",
      TURNSTILE_ORIGIN,
      "https://js.stripe.com",
      "https://*.js.stripe.com",
    ]);
    expect(STRIPE_JS).toEqual(["https://js.stripe.com", "https://*.js.stripe.com"]);
    expect(STRIPE_SCRIPT).toBe("https://js.stripe.com/clover/stripe.js");
  });

  it("has no unsafe-inline or unsafe-eval outside next dev", () => {
    expect(buildCsp({ nonce: NONCE })).not.toMatch(/unsafe-(inline|eval)/);
  });

  it("calls only its own origin (api-gateway through this Worker), Turnstile and Stripe's API", () => {
    expect(csp.get("connect-src")).toEqual(["'self'", TURNSTILE_ORIGIN, STRIPE_API]);
    expect(STRIPE_API).toBe("https://api.stripe.com");
  });

  it("keeps styles to its own files: Stripe's frames style themselves (style-src 'self')", () => {
    expect(csp.get("style-src")).toEqual(["'self'"]);
    expect(csp.get("img-src")).toEqual(["'self'", "data:"]);
  });

  it("frames only Turnstile and Stripe, is never framed, posts no form and registers no worker", () => {
    expect(csp.get("frame-src")).toEqual([
      TURNSTILE_ORIGIN,
      "https://js.stripe.com",
      "https://*.js.stripe.com",
      "https://hooks.stripe.com",
    ]);
    expect(STRIPE_FRAMES).toEqual([...STRIPE_JS, "https://hooks.stripe.com"]);
    expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
    expect(csp.get("form-action")).toEqual(["'none'"]);
    expect(csp.get("worker-src")).toEqual(["'none'"]);
    expect(csp.get("object-src")).toEqual(["'none'"]);
    expect(csp.get("base-uri")).toEqual(["'none'"]);
  });

  it("refuses a malformed nonce", () => {
    expect(() => buildCsp({ nonce: "x'; script-src *" })).toThrow();
  });

  it("allows eval and inline styles only for next dev", () => {
    const dev = directives(buildCsp({ nonce: NONCE, dev: true }));
    expect(dev.get("script-src")).toContain("'unsafe-eval'");
    expect(dev.get("style-src")).toContain("'unsafe-inline'");
  });
});

describe("headers", () => {
  it("sends no referrer, denies framing and keeps HSTS for a year with subdomains", () => {
    expect(STATIC_SECURITY_HEADERS["Referrer-Policy"]).toBe("no-referrer");
    expect(STATIC_SECURITY_HEADERS["X-Frame-Options"]).toBe("DENY");
    expect(STATIC_SECURITY_HEADERS["Strict-Transport-Security"]).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(STATIC_SECURITY_HEADERS["X-Content-Type-Options"]).toBe("nosniff");
  });

  it("lets the page use passkeys, and payments only for itself and Stripe.js (Apple Pay, Google Pay)", () => {
    const policy = STATIC_SECURITY_HEADERS["Permissions-Policy"] ?? "";
    expect(policy).toContain("publickey-credentials-get=(self)");
    expect(policy).toContain("publickey-credentials-create=(self)");
    expect(policy).toContain("camera=()");
    expect(policy).toContain("microphone=()");
    expect(policy).toContain("geolocation=()");
    expect(policy).toContain('payment=(self "https://js.stripe.com" "https://*.js.stripe.com")');
    expect(policy).not.toContain("payment=()");
  });

  it("is never cached, never transformed and never indexed", () => {
    expect(PAGE_HEADERS["Cache-Control"]).toBe("no-store, no-transform");
    expect(PAGE_HEADERS["X-Robots-Tag"]).toBe("noindex, nofollow");
  });

  it("locks down anything that is not a page", () => {
    expect(NON_HTML_CSP).toBe("default-src 'none'; frame-ancestors 'none'");
  });

  it("makes a fresh 16-byte nonce each time", () => {
    const a = createNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(createNonce()).not.toBe(a);
  });
});
