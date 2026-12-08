import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { ENDPOINTS, type EndpointName } from "../src/lib/api";
import { FALLBACK_HTML_CSP, NON_HTML_CSP } from "../src/lib/security-headers";
import { VAULT_PAGE_HEADER } from "../src/lib/vault-page";
import { type SecurePagesEnv, secureWorker } from "../src/worker/secure-worker";
import { must } from "./helpers";

const TOKEN = "A".repeat(43);

function html(): Response {
  return new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
}

function setup(env: Partial<SecurePagesEnv> = {}, stamp: unknown = "local") {
  const inner = { fetch: vi.fn((_req: Request) => Promise.resolve(html())) };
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
    // With the Vault page on, every route opens; with it off, see "the Vault page's own flag".
    const { worker, env, gateway } = setup({ VAULT_PAGE_ENABLED: "true" });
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

  it.each(["/l/paid", "/l/pay-cancelled", "/l/pay", "/l/vault"])(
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

  // Stripe adds its intent's client secret to the return address if it ever redirects (Task 2):
  // the browser would keep it in its history. A 303 to the bare address replaces that entry.
  it.each([
    [
      "/l/paid?payment_intent=pi_1&payment_intent_client_secret=pi_1_secret_x&redirect_status=succeeded",
      "/l/paid",
    ],
    ["/l/vault?setup_intent=seti_1&setup_intent_client_secret=seti_1_secret_x", "/l/vault"],
    ["/l/pay?payment_intent_client_secret=pi_1_secret_x", "/l/pay"],
    ["/l/pay-cancelled?x=1", "/l/pay-cancelled"],
    ["/l/paid?session_id=cs_test_1", "/l/paid"],
    ["/l/paid/?a=1", "/l/paid"],
  ])("sends %s to its bare address with a 303 and never renders it", async (path, bare) => {
    for (const method of ["GET", "HEAD"]) {
      const { worker, env, inner, gateway } = setup();
      const res = await worker.fetch(
        new Request(`https://heydovo.com${path}`, { method }),
        env,
        {},
      );
      expect(res.status).toBe(303);
      expect(res.headers.get("Location")).toBe(bare);
      expect(await res.text()).toBe("");
      expect(inner.fetch).not.toHaveBeenCalled();
      expect(gateway.fetch).not.toHaveBeenCalled();
      expect(res.headers.get("Cache-Control")).toBe("no-store, no-transform");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res.headers.get("Content-Security-Policy")).toBe(NON_HTML_CSP);
    }
  });

  it.each([
    `/l/${TOKEN}?a=1`,
    "/l/other?a=1",
    "/l/paid/x?a=1",
    "/l/_next/static/a.js?v=1",
    // An empty query has nothing to strip; other spellings of the path are not Stripe's return URL.
    "/l/paid?",
    "/l/%70aid?a=1",
    "/l//paid?a=1",
  ])("leaves any other page's query alone: %s", async (path) => {
    const { worker, env, inner } = setup();
    const res = await worker.fetch(new Request(`https://heydovo.com${path}`), env, {});
    expect(res.status).toBe(200);
    expect(inner.fetch).toHaveBeenCalledTimes(1);
    expect(must(inner.fetch.mock.calls[0])[0].url).toBe(`https://heydovo.com${path}`);
  });

  it("redirects Next's own RSC request for a return page too: a known constraint, so no client-side navigation may reach these pages", async () => {
    const { worker, env, inner } = setup();
    const res = await worker.fetch(
      new Request("https://heydovo.com/l/pay?_rsc=abc", { headers: { RSC: "1" } }),
      env,
      {},
    );
    expect(res.status).toBe(303);
    expect(inner.fetch).not.toHaveBeenCalled();
  });

  it("passes a return page's other methods on unchanged (only a page load is redirected)", async () => {
    const { worker, env, inner } = setup();
    const res = await worker.fetch(
      new Request("https://heydovo.com/l/paid?a=1", { method: "POST", body: "x" }),
      env,
      {},
    );
    expect(res.status).toBe(200);
    expect(inner.fetch).toHaveBeenCalledTimes(1);
  });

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

describe("the Vault page's own flag (D-156 owner amendment 2026-12-07, item 4)", () => {
  /** The Vault page's routes, named here rather than imported, so a change to the gated set shows. */
  const VAULT_ROUTES: readonly EndpointName[] = [
    "verifyVaultPin",
    "getVault",
    "startCardSetup",
    "setDefaultCard",
    "removeCard",
  ];
  const pathOf = (name: EndpointName) => `${ENDPOINTS[name].service}/${ENDPOINTS[name].method}`;
  const OFF: readonly unknown[] = [undefined, "false", "TRUE", "1", "", true];

  it.each(OFF)(
    "with VAULT_PAGE_ENABLED %j, the Vault's routes answer 404 and never reach the gateway",
    async (flag) => {
      for (const name of VAULT_ROUTES) {
        const { worker, env, gateway, inner } = setup({ VAULT_PAGE_ENABLED: flag });
        const res = await worker.fetch(apiRequest(pathOf(name)), env, {});
        expect(res.status, name).toBe(404);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NOT_FOUND");
        expect(gateway.fetch, name).not.toHaveBeenCalled();
        expect(inner.fetch).not.toHaveBeenCalled();
        expect(res.headers.get("Cache-Control")).toBe("no-store, no-transform");
        expect(res.headers.get("Content-Security-Policy")).toBe(NON_HTML_CSP);
      }
    },
  );

  it("a GET on a closed Vault route is 404 too: the route does not exist, so no Allow header", async () => {
    const { worker, env, gateway } = setup();
    const res = await worker.fetch(
      new Request(`https://heydovo.com/l/api/${pathOf("getVault")}`),
      env,
      {},
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("Allow")).toBeNull();
    expect(gateway.fetch).not.toHaveBeenCalled();
  });

  it('with VAULT_PAGE_ENABLED "true", the Vault\'s routes pass to the gateway', async () => {
    for (const name of VAULT_ROUTES) {
      const { worker, env, gateway } = setup({ VAULT_PAGE_ENABLED: "true" });
      const res = await worker.fetch(apiRequest(pathOf(name)), env, {});
      expect(res.status, name).toBe(200);
      const forwarded = must(gateway.fetch.mock.calls[0]?.[0]);
      expect(new URL(forwarded.url).pathname).toBe(`/api/${pathOf(name)}`);
    }
  });

  /**
   * Every route the flag leaves open, named here: a new endpoint fails this test until it is
   * placed in one list or the other, so a later Vault route cannot ship open by default.
   */
  const OPEN_ROUTES: readonly EndpointName[] = [
    "resolveLink",
    "startOtp",
    "verifyOtp",
    "setPin",
    "verifyPin",
    "startPinReset",
    "freeze",
    "unfreeze",
    "startPasskeyCheck",
    "finishPasskeyCheck",
    "startEmailCode",
    "finishEmailCode",
    "startPasskeyRegistration",
    "finishPasskeyRegistration",
    "addEmail",
    "startFactorAdd",
    "removeFactor",
    "cancelFactor",
    "confirmEmail",
    "getStatus",
    "getFinalQuote",
    "answerFinalQuote",
    "getPaymentSession",
    "getCheckoutUrl",
    "listCards",
    "recordConsent",
    "exportData",
    "closeAccount",
    "listClients",
    "unlinkClient",
  ];

  it("every endpoint is either a Vault route or named as open: a new one must be placed", () => {
    expect([...Object.keys(ENDPOINTS)].sort()).toEqual([...VAULT_ROUTES, ...OPEN_ROUTES].sort());
  });

  it("every other route, the approve page's listCards included, passes whatever the flag", async () => {
    const others = OPEN_ROUTES;
    for (const flag of [undefined, "false", "true"]) {
      for (const name of others) {
        const { worker, env, gateway } = setup({ VAULT_PAGE_ENABLED: flag });
        const res = await worker.fetch(apiRequest(pathOf(name)), env, {});
        expect(res.status, `${name} with ${String(flag)}`).toBe(200);
        expect(gateway.fetch).toHaveBeenCalledTimes(1);
      }
    }
  });

  it.each([
    [undefined, "off"],
    ["false", "off"],
    ["true", "on"],
  ] as const)(
    "with VAULT_PAGE_ENABLED %j a page request reaches Next.js with the page header %s",
    async (flag, expected) => {
      const { worker, env, inner } = setup({ VAULT_PAGE_ENABLED: flag });
      await worker.fetch(new Request(`https://heydovo.com/l/${TOKEN}`), env, {});
      const passed = must(inner.fetch.mock.calls[0]?.[0]);
      expect(passed.headers.get(VAULT_PAGE_HEADER)).toBe(expected);
      expect(new URL(passed.url).pathname).toBe(`/l/${TOKEN}`);
    },
  );

  it("a page header sent by the browser is always overwritten, never trusted", async () => {
    for (const [flag, sent, expected] of [
      [undefined, "on", "off"],
      ["true", "off", "on"],
    ] as const) {
      const { worker, env, inner } = setup({ VAULT_PAGE_ENABLED: flag });
      await worker.fetch(
        new Request(`https://heydovo.com/l/${TOKEN}`, { headers: { [VAULT_PAGE_HEADER]: sent } }),
        env,
        {},
      );
      const passed = must(inner.fetch.mock.calls[0]?.[0]);
      expect(passed.headers.get(VAULT_PAGE_HEADER)).toBe(expected);
    }
  });

  it("the page request keeps its method, other headers and address", async () => {
    const { worker, env, inner } = setup({ VAULT_PAGE_ENABLED: "true" });
    await worker.fetch(
      new Request(`https://heydovo.com/l/${TOKEN}?x=1`, {
        headers: { "accept-language": "fr-CA" },
      }),
      env,
      {},
    );
    const passed = must(inner.fetch.mock.calls[0]?.[0]);
    expect(passed.method).toBe("GET");
    expect(passed.url).toBe(`https://heydovo.com/l/${TOKEN}?x=1`);
    expect(passed.headers.get("accept-language")).toBe("fr-CA");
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
