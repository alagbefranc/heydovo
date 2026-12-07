import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { ENDPOINTS } from "../src/lib/api";
import { FALLBACK_HTML_CSP, NON_HTML_CSP } from "../src/lib/security-headers";
import { type SecurePagesEnv, secureWorker } from "../src/worker/secure-worker";
import { must } from "./helpers";

const TOKEN = "A".repeat(43);

function html(): Response {
  return new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
}

function setup(env: Partial<SecurePagesEnv> = {}, stamp: unknown = "local") {
  const inner = { fetch: vi.fn(() => Promise.resolve(html())) };
  const gateway = {
    fetch: vi.fn((_req: Request) => Promise.resolve(Response.json({ ok: true }))),
  };
  const worker = secureWorker(inner, { buildEnvironment: stamp });
  const fullEnv: SecurePagesEnv = { ENVIRONMENT: "local", API_GATEWAY: gateway, ...env };
  return { inner, gateway, worker, env: fullEnv };
}

function apiRequest(path: string, init: RequestInit = {}): Request {
  return new Request(`https://heydovo.com/l/api/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-link-token": TOKEN,
      "x-turnstile-token": "t",
      origin: "https://heydovo.com",
    },
    body: "{}",
    ...init,
  });
}

describe("secureWorker", () => {
  it("refuses to serve when the build stamp and the runtime environment differ", async () => {
    const { worker, env, inner } = setup({ ENVIRONMENT: "production" }, "staging");
    const res = await worker.fetch(new Request("https://heydovo.com/l/x"), env, {});
    expect(res.status).toBe(500);
    expect(inner.fetch).not.toHaveBeenCalled();
  });

  it("passes /l/api/<service>/<method> to api-gateway as /api/<service>/<method>, headers and body unchanged", async () => {
    const { worker, env, gateway, inner } = setup();
    const res = await worker.fetch(apiRequest("auth-security-service/resolveLink"), env, {});
    expect(res.status).toBe(200);
    expect(inner.fetch).not.toHaveBeenCalled();
    const forwarded = must(gateway.fetch.mock.calls[0]?.[0]);
    expect(forwarded).toBeInstanceOf(Request);
    expect(new URL(forwarded.url).pathname).toBe("/api/auth-security-service/resolveLink");
    expect(forwarded.method).toBe("POST");
    expect(forwarded.headers.get("x-link-token")).toBe(TOKEN);
    expect(forwarded.headers.get("x-turnstile-token")).toBe("t");
    expect(forwarded.headers.get("origin")).toBe("https://heydovo.com");
    expect(await forwarded.text()).toBe("{}");
    expect(res.headers.get("Cache-Control")).toBe("no-store, no-transform");
    expect(res.headers.get("Content-Security-Policy")).toBe(NON_HTML_CSP);
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  });

  it("answers anything but POST on the API path with 405 and never calls the gateway", async () => {
    const { worker, env, gateway } = setup();
    const res = await worker.fetch(
      new Request("https://heydovo.com/l/api/auth-security-service/resolveLink"),
      env,
      {},
    );
    expect(res.status).toBe(405);
    expect(gateway.fetch).not.toHaveBeenCalled();
  });

  it("refuses an API path that is not exactly one service and one method", async () => {
    const { worker, env, gateway } = setup();
    for (const path of ["x", "a/b/c", "Auth/x", "auth-security-service/resolveLink?x=1"]) {
      const res = await worker.fetch(apiRequest(path), env, {});
      expect(res.status).toBe(404);
    }
    // A dot segment is resolved by the URL parser before the Worker sees it: never the gateway.
    await worker.fetch(apiRequest("../admin/x"), env, {});
    expect(gateway.fetch).not.toHaveBeenCalled();
  });

  it("passes only this app's own routes (ENDPOINTS): never a vendor, admin or other link route", async () => {
    const { worker, env, gateway } = setup();
    for (const path of [
      "order-booking-service/markReady",
      "admin-service/listReviewItems",
      "vendor-service/updateLocation",
      "auth-security-service/createSecureLink",
      "auth-security-service/verifyStaffSession",
    ]) {
      const res = await worker.fetch(apiRequest(path), env, {});
      expect(res.status).toBe(404);
    }
    expect(gateway.fetch).not.toHaveBeenCalled();
    for (const { service, method } of Object.values(ENDPOINTS)) {
      const res = await worker.fetch(apiRequest(`${service}/${method}`), env, {});
      expect(res.status).toBe(200);
    }
    expect(gateway.fetch).toHaveBeenCalledTimes(Object.keys(ENDPOINTS).length);
  });

  it("answers UNAVAILABLE (503) when the gateway binding is missing", async () => {
    const { worker, env } = setup();
    delete env.API_GATEWAY;
    const res = await worker.fetch(apiRequest("auth-security-service/resolveLink"), env, {});
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("UNAVAILABLE");
  });

  it("answers UNAVAILABLE (503) with the headers when the gateway binding throws", async () => {
    const { worker, env, gateway } = setup();
    gateway.fetch.mockRejectedValueOnce(new Error("no such service"));
    const res = await worker.fetch(apiRequest("auth-security-service/resolveLink"), env, {});
    expect(res.status).toBe(503);
    expect(res.headers.get("Cache-Control")).toBe("no-store, no-transform");
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("UNAVAILABLE");
  });

  it("puts the page headers on every page and a script-less CSP where a page has none", async () => {
    const { worker, env } = setup();
    const res = await worker.fetch(new Request(`https://heydovo.com/l/${TOKEN}`), env, {});
    expect(res.headers.get("Cache-Control")).toBe("no-store, no-transform");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Content-Security-Policy")).toBe(FALLBACK_HTML_CSP);
  });

  it("keeps the middleware's CSP when the page has one", async () => {
    const { worker, env, inner } = setup();
    inner.fetch.mockResolvedValueOnce(
      new Response("<html></html>", {
        headers: { "Content-Type": "text/html", "Content-Security-Policy": "script-src 'self'" },
      }),
    );
    const res = await worker.fetch(new Request(`https://heydovo.com/l/${TOKEN}`), env, {});
    expect(res.headers.get("Content-Security-Policy")).toBe("script-src 'self'");
  });

  it.each([
    "/l/paid",
    "/l/pay-cancelled",
    "/l/paid?session_id=cs_test_1",
    "/l/pay-cancelled?x=1",
    "/l/pay",
    "/l/vault",
  ])(
    "serves the static page %s (Stripe return pages, /l/pay, /l/vault) as a page, with the page headers",
    async (path) => {
      const { worker, env, inner, gateway } = setup();
      const res = await worker.fetch(new Request(`https://heydovo.com${path}`), env, {});
      expect(res.status).toBe(200);
      expect(inner.fetch).toHaveBeenCalledTimes(1);
      expect(gateway.fetch).not.toHaveBeenCalled();
      expect(res.headers.get("Cache-Control")).toBe("no-store, no-transform");
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res.headers.get("Content-Security-Policy")).toBe(FALLBACK_HTML_CSP);
    },
  );

  it("serves nothing outside /l/", async () => {
    const { worker, env, inner } = setup();
    const res = await worker.fetch(new Request("https://heydovo.com/"), env, {});
    expect(res.status).toBe(404);
    expect(inner.fetch).not.toHaveBeenCalled();
  });

  it("drops any Set-Cookie an upstream answer carries (no cookies on this origin)", async () => {
    const { worker, env, inner } = setup();
    inner.fetch.mockResolvedValueOnce(
      new Response("x", { headers: { "Content-Type": "text/html", "Set-Cookie": "a=b" } }),
    );
    const res = await worker.fetch(new Request(`https://heydovo.com/l/${TOKEN}`), env, {});
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
});

describe("wrangler.jsonc", () => {
  it("keeps invocation logs off: a page or API request URL carries the link token (SECURITY.md rule 8)", () => {
    const raw = readFileSync(fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)), "utf8");
    // JSONC: drop line comments and trailing commas, then parse.
    const json = raw.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1");
    const config = JSON.parse(json) as {
      observability?: { enabled?: boolean; logs?: { invocation_logs?: boolean } };
    };
    expect(config.observability?.logs?.invocation_logs).toBe(false);
  });
});
