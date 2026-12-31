import { describe, expect, it } from "vitest";

import { COOKIES } from "../src/worker/session";
import {
  API_ROUTES,
  type PortalEnv,
  gatewayRequest,
  portalWorker,
} from "../src/worker/portal-worker";

/**
 * The portal's Worker on its own: what it decides before any upstream call (the Origin check,
 * the route allow-list, the AAL check, the page redirects, the headers). Next.js is stood in by a
 * plain page; Supabase Auth and api-gateway are not reached by any case here (a call to either
 * would fail the test: SUPABASE_URL points nowhere and API_GATEWAY is absent). Everything that
 * does reach them runs against the real stack in e2e-real/.
 */

const ORIGIN = "https://vendors.heydovo.com";
let innerCalls = 0;
const inner = {
  fetch: (): Promise<Response> => {
    innerCalls += 1;
    return Promise.resolve(
      new Response("<!doctype html><title>page</title>", {
        headers: { "content-type": "text/html; charset=utf-8", "set-cookie": "leak=1" },
      }),
    );
  },
};
// Limiters that let everything through: the limits themselves are in portal-worker-auth.test.ts.
const open = { limit: () => Promise.resolve({ success: true }) };
const env: PortalEnv = {
  ENVIRONMENT: "local",
  SUPABASE_URL: "http://127.0.0.1:9",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test-made-up-key",
  VP_AUTH_IP_LIMIT: open,
  VP_AUTH_ACCOUNT_LIMIT: open,
  VP_AUTH_CODE_LIMIT: open,
};
const worker = portalWorker(inner, {
  buildEnvironment: "local",
  earningsEnabled: true,
  payoutsEnabled: true,
});

function jwt(claims: object): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "ES256" })}.${part(claims)}.c2ln`;
}

function req(
  path: string,
  init: { method?: string; origin?: string; cookie?: string; lang?: string; body?: unknown } = {},
): Request {
  const headers: Record<string, string> = {};
  if (init.origin !== undefined) headers["origin"] = init.origin;
  if (init.cookie !== undefined) headers["cookie"] = init.cookie;
  if (init.lang !== undefined) headers["accept-language"] = init.lang;
  const method = init.method ?? "GET";
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    ...(method === "POST" ? { body: JSON.stringify(init.body ?? {}) } : {}),
  });
}

const run = (r: Request) => worker.fetch(r, env, {});
const code = async (r: Response) => ((await r.json()) as { error: { code: string } }).error.code;

describe("the Origin check (CSRF) on every state-changing request", () => {
  for (const path of [
    "/auth/sign-in",
    "/auth/verify",
    "/auth/sign-out",
    "/auth/step-up",
    "/auth/refresh",
    "/api/vendor-service/getVendor",
  ]) {
    it(`refuses ${path} with no Origin or another one, before anything else`, async () => {
      for (const origin of [undefined, "https://evil.example", "null"]) {
        const res = await run(
          req(path, { method: "POST", ...(origin === undefined ? {} : { origin }) }),
        );
        expect(res.status).toBe(403);
        expect(await code(res)).toBe("FORBIDDEN");
        expect(res.headers.get("set-cookie")).toBeNull();
      }
    });
  }

  it("takes POST only", async () => {
    const res = await run(req("/auth/sign-in", { origin: ORIGIN }));
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });
});

describe("/api: the allow-list and the session", () => {
  it("routes slice 1's read, slice 2's application (D-023), Get started step 2 (D-191), Orders and the catalogue", () => {
    expect([...API_ROUTES]).toEqual([
      "/api/vendor-service/getVendor",
      "/api/vendor-service/getApplication",
      "/api/vendor-service/apply",
      "/api/vendor-service/getSetup",
      "/api/vendor-service/saveSetup",
      // Home once open (D-207): the store's pause and the week's figures.
      "/api/vendor-service/pauseLocation",
      "/api/vendor-service/resumeLocation",
      "/api/wallet-payments-service/getVendorEarnings",
      // The Earnings page: the month's statement and the payouts, the store's owner only.
      "/api/wallet-payments-service/getVendorStatement",
      "/api/wallet-payments-service/listVendorPayouts",
      // The bank account (D-255): a page of Stripe's to set it up on, the store's owner only.
      "/api/wallet-payments-service/createConnectOnboardingLink",
      // And where that set-up stands at Stripe (D-256).
      "/api/wallet-payments-service/getPayoutSetup",
      // Your licence (D-194, D-195): the file through vendor-service's binding, and back.
      "/api/vendor-service/uploadDocument",
      "/api/vendor-service/uploadApplicationDocument",
      "/api/vendor-service/getDocumentFile",
      // The Orders page: the list and the four vendor actions the contracts route (no substitution:
      // its product ids are not in the list's rows, docs/PENDING.md).
      "/api/order-booking-service/listVendorOrders",
      "/api/order-booking-service/accept",
      "/api/order-booking-service/decline",
      "/api/order-booking-service/markReady",
      "/api/order-booking-service/verifyPickupCode",
      // Products, Menu and Services (D-210): what a vendor's own pages read and write.
      "/api/catalogue-quotes-service/listVendorProducts",
      "/api/catalogue-quotes-service/listVendorServices",
      "/api/catalogue-quotes-service/getVendorProduct",
      "/api/catalogue-quotes-service/getVendorService",
      "/api/catalogue-quotes-service/upsertProduct",
      "/api/catalogue-quotes-service/upsertService",
      "/api/catalogue-quotes-service/setProductStock",
      "/api/catalogue-quotes-service/uploadProductImage",
      "/api/catalogue-quotes-service/getProductImages",
      // "Add many at once" (D-242): the file's rows as drafts, their check, and publishing them.
      "/api/catalogue-quotes-service/startImport",
      "/api/catalogue-quotes-service/addImportRows",
      "/api/catalogue-quotes-service/getImport",
      "/api/catalogue-quotes-service/listImports",
      "/api/catalogue-quotes-service/saveImportItem",
      "/api/catalogue-quotes-service/publishImport",
      "/api/catalogue-quotes-service/discardImport",
    ]);
    // Reading photos waits for the owner's decision, and no page uploads a file of items whole.
    expect(API_ROUTES.has("/api/catalogue-quotes-service/addImportPage")).toBe(false);
    expect(API_ROUTES.has("/api/catalogue-quotes-service/bulkUpload")).toBe(false);
    // The old presigned-URL methods are gone from the portal (deprecated, D-194).
    expect(API_ROUTES.has("/api/vendor-service/getUploadUrl")).toBe(false);
    expect(API_ROUTES.has("/api/vendor-service/getApplicationUploadUrl")).toBe(false);
  });

  it("answers an unknown API path 404", async () => {
    const res = await run(
      req("/api/vendor-service/updateProfile", { method: "POST", origin: ORIGIN }),
    );
    expect(res.status).toBe(404);
  });

  it("asks for a sign-in with no session", async () => {
    const res = await run(req("/api/vendor-service/getVendor", { method: "POST", origin: ORIGIN }));
    expect(res.status).toBe(401);
    expect(await code(res)).toBe("SESSION_INVALID");
  });

  it("refuses an AAL1 token in the session cookie and clears the session", async () => {
    const cookie = `${COOKIES.access}=${jwt({ aal: "aal1", exp: 9_999_999_999 })}`;
    const res = await run(
      req("/api/vendor-service/getVendor", { method: "POST", origin: ORIGIN, cookie }),
    );
    expect(res.status).toBe(401);
    expect(await code(res)).toBe("SESSION_INVALID");
    const cleared = res.headers.getSetCookie();
    expect(cleared).toContain(
      `${COOKIES.access}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
    );
    expect(cleared).toContain(
      `${COOKIES.refresh}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`,
    );
  });
});

describe("the request api-gateway gets", () => {
  it("carries the bearer, the page's origin and type, and never the browser's cookies", () => {
    const browser = new Request(`${ORIGIN}/api/vendor-service/getVendor`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        cookie: `${COOKIES.refresh}=secret`,
        "content-type": "application/json",
        authorization: "Bearer from-the-page",
        "x-forwarded-for": "1.2.3.4",
      },
      body: "{}",
    });
    const out = gatewayRequest(browser, "/api/vendor-service/getVendor", "the.access.token", "{}");
    expect(new URL(out.url).pathname).toBe("/api/vendor-service/getVendor");
    expect(out.method).toBe("POST");
    expect(out.headers.get("authorization")).toBe("Bearer the.access.token");
    expect(out.headers.get("origin")).toBe(ORIGIN);
    expect(out.headers.get("content-type")).toBe("application/json");
    expect(out.headers.get("cookie")).toBeNull();
    expect(out.headers.get("x-forwarded-for")).toBeNull();
  });

  it("passes the page's Turnstile token on, the one header apply needs at the gateway", () => {
    const browser = new Request(`${ORIGIN}/api/vendor-service/apply`, {
      method: "POST",
      headers: { origin: ORIGIN, "x-turnstile-token": "XXXX.DUMMY.TOKEN.XXXX" },
      body: "{}",
    });
    const out = gatewayRequest(browser, "/api/vendor-service/apply", "the.access.token", "{}");
    expect(out.headers.get("x-turnstile-token")).toBe("XXXX.DUMMY.TOKEN.XXXX");
  });
});

describe("/auth/verify", () => {
  it("needs the password step first", async () => {
    const res = await run(
      req("/auth/verify", { method: "POST", origin: ORIGIN, body: { code: "123456" } }),
    );
    expect(res.status).toBe(401);
    expect(await code(res)).toBe("SESSION_INVALID");
  });
});

describe("pages", () => {
  it("sends / to the browser's language", async () => {
    expect((await run(req("/", { lang: "fr-CA,fr;q=0.9" }))).headers.get("location")).toBe("/fr");
    expect((await run(req("/"))).headers.get("location")).toBe("/en");
  });

  it("sends the way back from Stripe to the bank page, in the language it was left in", async () => {
    const to = async (path: string, init: { cookie?: string; lang?: string } = {}) => {
      const res = await run(req(path, init));
      expect(res.status, path).toBe(303);
      expect(res.headers.getSetCookie()).toEqual([]);
      return res.headers.get("location");
    };
    const fr = { cookie: "__Host-vp-lang=fr", lang: "en-CA" };
    expect(await to("/settings/payouts?done=1", fr)).toBe("/fr/settings/payouts?done=1");
    expect(await to("/settings/payouts/?refresh=1", fr)).toBe("/fr/settings/payouts?refresh=1");
    expect(await to("/settings/payouts", fr)).toBe("/fr/settings/payouts");
    // No language kept, or none of ours: the browser's.
    expect(await to("/settings/payouts?done=1", { lang: "fr-CA" })).toBe(
      "/fr/settings/payouts?done=1",
    );
    const other = { cookie: "__Host-vp-lang=//evil.example" };
    expect(await to("/settings/payouts?done=1", other)).toBe("/en/settings/payouts?done=1");
    // Only the two answers the wallet asks Stripe for go on.
    for (const query of ["?done=2", "?done=1%26x", "?next=//evil.example", "?done="]) {
      expect(await to(`/settings/payouts${query}`, fr), query).toBe("/fr/settings/payouts");
    }
    expect(await to("/settings/payouts?x=1&done=1&refresh=1", fr)).toBe(
      "/fr/settings/payouts?done=1",
    );
  });

  it("sends a signed-out visit to sign-in, saying why when a session lapsed here", async () => {
    const out = await run(req("/en"));
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/en/sign-in");
    const lapsed = await run(req("/fr", { cookie: `${COOKIES.seen}=1` }));
    expect(lapsed.headers.get("location")).toBe("/fr/sign-in?r=idle");
  });

  it("opens the code step only after the password step", async () => {
    const res = await run(req("/en/sign-in/2fa"));
    expect(res.headers.get("location")).toBe("/en/sign-in");
  });

  it("skips sign-in when already signed in", async () => {
    const res = await run(
      req("/en/sign-in", {
        cookie: `${COOKIES.refresh}=${String(Math.floor(Date.now() / 1000) + 60)}.r`,
      }),
    );
    expect(res.headers.get("location")).toBe("/en");
  });

  it("serves sign-in with the security headers and without any upstream cookie", async () => {
    innerCalls = 0;
    const res = await run(req("/en/sign-in"));
    expect(innerCalls).toBe(1);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("content-security-policy")).toContain("script-src 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
  });

  it("refuses to serve when the build was made for another environment", async () => {
    const res = await worker.fetch(req("/en/sign-in"), { ...env, ENVIRONMENT: "staging" }, {});
    expect(res.status).toBe(500);
  });
});
