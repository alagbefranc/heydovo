import { expect, test } from "@playwright/test";

/**
 * `/health` on the built Worker (infra/CLAUDE.md, "Monitoring and backups"): ops-monitor and the
 * staging deploy check want a 200 whose JSON says `"status": "ok"`. It is not a page, so it takes
 * the locked-down non-HTML CSP from worker.ts, like the plain-text files.
 */

const STATIC_HEADERS = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
} as const;

/** What the server under test was built for (see legal.spec.ts): only production is indexed. */
const INDEXABLE = (process.env["ENVIRONMENT"] ?? "local") === "production";

test("/health answers 200 with the JSON ops-monitor reads, never cached, with every header", async ({
  request,
}) => {
  const res = await request.get("/health", { maxRedirects: 0 });
  expect(res.status()).toBe(200);
  expect(await res.text()).toBe('{"status":"ok","service":"website"}');
  const headers = res.headers();
  expect(headers["content-type"]).toBe("application/json; charset=utf-8");
  expect(headers["cache-control"]).toBe("no-store");
  expect(headers["content-security-policy"]).toBe("default-src 'none'; frame-ancestors 'none'");
  for (const [name, value] of Object.entries(STATIC_HEADERS))
    expect(headers[name], name).toBe(value);
  expect(headers["x-robots-tag"]).toBe(INDEXABLE ? undefined : "noindex, nofollow");
  expect(headers["set-cookie"]).toBeUndefined();
});
