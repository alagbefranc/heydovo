import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { MARKS } from "../src/lib/photos";
import {
  FALLBACK_HTML_CSP,
  MUSE_MARK_CSP,
  MUSE_MARK_PATH,
  NON_HTML_CSP,
  STATIC_SECURITY_HEADERS,
  buildCsp,
  createNonce,
  staticAssetHeadersFile,
} from "../src/lib/security-headers";

const NONCE = "m6ohQmUsqKkvw71gbIekzg==";

function directives(csp: string): Map<string, string[]> {
  return new Map(
    csp.split(";").map((part) => {
      const [name = "", ...values] = part.trim().split(/\s+/);
      return [name, values];
    }),
  );
}

describe("buildCsp (production)", () => {
  const csp = buildCsp({ nonce: NONCE });
  const d = directives(csp);

  it("has no 'unsafe-inline' and no 'unsafe-eval' anywhere", () => {
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("unsafe-hashes");
  });

  it("runs only scripts that carry this request's nonce, and what they load ('strict-dynamic')", () => {
    expect(d.get("script-src")).toEqual([
      "'self'",
      `'nonce-${NONCE}'`,
      "'strict-dynamic'",
      "https://static.cloudflareinsights.com",
    ]);
  });

  it("lists the Cloudflare beacon's host only as a CSP2 fallback: with 'strict-dynamic' it must carry the nonce", () => {
    // CSP level 3 browsers ignore host sources (and 'self') in a script-src that has 'strict-dynamic'.
    // The analytics beacon added in part 2 therefore needs nonce={nonce} on its <script> tag; the host
    // entry only matters to CSP level 2 browsers, which ignore 'strict-dynamic' instead.
    const scriptSrc = d.get("script-src") ?? [];
    expect(scriptSrc).toContain("'strict-dynamic'");
    expect(scriptSrc.some((source) => source.startsWith("'nonce-"))).toBe(true);
  });

  it("takes styles, images, fonts and connections only from the allowed places", () => {
    expect(d.get("default-src")).toEqual(["'self'"]);
    expect(d.get("style-src")).toEqual(["'self'"]);
    expect(d.get("img-src")).toEqual(["'self'", "data:"]);
    expect(d.get("font-src")).toEqual(["'self'"]);
    expect(d.get("connect-src")).toEqual(["'self'", "https://cloudflareinsights.com"]);
  });

  it("refuses framing, frames, media, base and form targets, plugins and service workers", () => {
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
    expect(d.get("frame-src")).toEqual(["'none'"]);
    expect(d.get("media-src")).toEqual(["'none'"]);
    expect(d.get("base-uri")).toEqual(["'none'"]);
    expect(d.get("form-action")).toEqual(["'none'"]);
    expect(d.get("object-src")).toEqual(["'none'"]);
    expect(d.get("worker-src")).toEqual(["'none'"]);
  });

  it("rejects a nonce that is not long base64 (no directive injection)", () => {
    expect(() => buildCsp({ nonce: "short" })).toThrow();
    expect(() => buildCsp({ nonce: `${NONCE}; script-src *` })).toThrow();
    expect(() => buildCsp({ nonce: "'unsafe-inline'aaaaaaaaaaaaaaaa" })).toThrow();
  });
});

describe("buildCsp (next dev only)", () => {
  it("adds what the dev server needs, and nothing reaches production", () => {
    const csp = buildCsp({ nonce: NONCE, dev: true });
    expect(directives(csp).get("script-src")).toContain("'unsafe-eval'");
    expect(directives(csp).get("style-src")).toContain("'unsafe-inline'");
    expect(buildCsp({ nonce: NONCE, dev: false })).not.toContain("unsafe");
  });
});

describe("createNonce", () => {
  it("is 16 random bytes in base64, different every time", () => {
    const a = createNonce();
    const b = createNonce();
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(atob(a)).toHaveLength(16);
    expect(a).not.toBe(b);
    expect(() => buildCsp({ nonce: a })).not.toThrow();
  });
});

describe("static security headers", () => {
  it("are the decided values", () => {
    expect(STATIC_SECURITY_HEADERS).toEqual({
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    });
  });

  it("never preload HSTS (D-060) and never allow a service worker scope", () => {
    expect(STATIC_SECURITY_HEADERS["Strict-Transport-Security"]).not.toContain("preload");
    expect(Object.keys(STATIC_SECURITY_HEADERS)).not.toContain("Service-Worker-Allowed");
  });

  it("are what public/_headers gives Cloudflare's static assets, with the non-HTML CSP", () => {
    const file = readFileSync(
      fileURLToPath(new URL("../public/_headers", import.meta.url)),
      "utf8",
    );
    expect(file).toBe(staticAssetHeadersFile());
    for (const [name, value] of Object.entries(STATIC_SECURITY_HEADERS)) {
      expect(file).toContain(`  ${name}: ${value}\n`);
    }
    expect(file).toContain(`  Content-Security-Policy: ${NON_HTML_CSP}\n`);
  });

  it("keep the staging hostname's static files out of search engines (they never reach the Worker)", () => {
    expect(staticAssetHeadersFile()).toContain(
      "\nhttps://www-staging.heydovo.com/*\n  X-Robots-Tag: noindex, nofollow\n",
    );
    // Only staging: the production rule (/*) carries no X-Robots-Tag.
    const production = staticAssetHeadersFile().split("\n\n")[0] ?? "";
    expect(production).not.toContain("X-Robots-Tag");
  });
});

describe("the one static file with its own CSP: Muse's official mark (D-071)", () => {
  /** The rules of public/_headers: a path line, then its indented lines. */
  const rules = staticAssetHeadersFile()
    .split("\n\n")
    .map((block) => block.split("\n").filter((line) => line !== "" && !line.startsWith("#")))
    .filter((lines) => lines.length > 0)
    .map(([path = "", ...lines]) => ({ path, lines }));

  it("is scoped to that one file, after the rule for every file, and detaches its CSP first", () => {
    expect(MUSE_MARK_PATH).toBe(MARKS.muse.src);
    expect(rules.map((r) => r.path)).toEqual([
      "/*",
      MUSE_MARK_PATH,
      "/_next/static/*",
      "https://www-staging.heydovo.com/*",
    ]);
    expect(MUSE_MARK_PATH).not.toMatch(/[*:]/);
    const muse = rules[1];
    expect(muse?.lines).toEqual([
      "  ! Content-Security-Policy",
      `  Content-Security-Policy: ${MUSE_MARK_CSP}`,
    ]);
  });

  it("caches Next.js's hashed build files for a year, and nothing else", () => {
    expect(rules[2]?.lines).toEqual(["  Cache-Control: public, max-age=31536000, immutable"]);
    expect(staticAssetHeadersFile().split("Cache-Control").length - 1).toBe(1);
  });

  it("adds only inline styles to the non-HTML CSP: no script, nothing loaded, no framing", () => {
    const muse = directives(MUSE_MARK_CSP);
    const base = directives(NON_HTML_CSP);
    expect(muse.get("default-src")).toEqual(["'none'"]);
    expect(muse.get("frame-ancestors")).toEqual(["'none'"]);
    expect(muse.get("style-src")).toEqual(["'unsafe-inline'"]);
    expect([...muse.keys()].sort()).toEqual([...base.keys(), "style-src"].sort());
    expect(MUSE_MARK_CSP).not.toMatch(/script|unsafe-eval|\*/);
  });

  it("leaves every other static file on the non-HTML CSP, and 'unsafe-inline' nowhere else", () => {
    const file = staticAssetHeadersFile();
    expect(rules[0]?.lines).toContain(`  Content-Security-Policy: ${NON_HTML_CSP}`);
    expect(file.split("'unsafe-inline'").length - 1).toBe(1);
    expect(file.split("Content-Security-Policy:").length - 1).toBe(2);
    for (const rule of rules.filter((r) => r.path !== MUSE_MARK_PATH)) {
      expect(rule.lines.join("\n")).not.toContain("unsafe");
      expect(rule.lines.join("\n")).not.toContain("! ");
    }
  });
});

describe("the CSPs for responses the middleware does not reach", () => {
  it("lets nothing load or frame a non-HTML response", () => {
    expect(NON_HTML_CSP).toBe("default-src 'none'; frame-ancestors 'none'");
  });

  it("lets an HTML page without the middleware's CSP show, but run no script", () => {
    const d = directives(FALLBACK_HTML_CSP);
    expect(d.get("script-src")).toEqual(["'none'"]);
    expect(d.get("frame-ancestors")).toEqual(["'none'"]);
    expect(FALLBACK_HTML_CSP).not.toContain("unsafe");
  });
});

it("only enables local film playback for the cinematic preview", () => {
  const normal = directives(buildCsp({ nonce: NONCE }));
  const cinema = directives(buildCsp({ nonce: NONCE, cinema: true }));
  expect(cinema.get("media-src")).toEqual(["'self'"]);
  normal.set("media-src", ["'self'"]);
  expect(cinema).toEqual(normal);
});
